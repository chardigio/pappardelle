// The herdr-core runtime: a space's agent and companion as hc terminals,
// shared by the `herdr` and `herdr-app` backends, which differ only in how
// they show them.

import type {
	AgentFacts,
	AgentFactsLookup,
	AgentListing,
	CurrentSpace,
	LiveSpaces,
	TerminalRuntime,
} from '../backend-port.ts';
import type {
	BlockingKind,
	ProgramState,
	ProgramStatusInfo,
} from '../program-status.ts';
import {
	captureHerdrAgent,
	hcKeyName,
	pressInHerdrAgent,
	submitToHerdrAgent,
} from './agent-input.ts';
import {HC_SEND_TIMEOUT_MS, type CoreEvents} from './client.ts';
import {
	herdrCompanionPanes,
	removeSplits,
	type SplitLaunch,
} from './companion-panes.ts';
import {describeFailure, isAbsent} from './failure.ts';
import {watchAgentReports} from './report-watch.ts';
import {
	cleanupOrphanedHerdrTerminals,
	ensureHerdrAgentSession,
	ensureHerdrCompanionSession,
	killHerdrSpaceSessions,
	sessionNames,
} from './sessions.ts';
import {
	findTerminalsByLabels,
	KIND_LABEL,
	lookupTerminal,
	REPO_LABEL,
	SPACE_LABEL,
	terminalAt,
	type Core,
	type TerminalFacts,
	type TerminalStatus,
} from './terminals.ts';

/** Where the core is, as `hc` resolves it, for a process started later. */
export type CoreAddress = {socket: string; session: string; stateHome: string};

const PROGRAM_STATES: readonly ProgramState[] = [
	'idle',
	'working',
	'done',
	'blocked',
	'error',
];
const BLOCKING_KINDS: readonly BlockingKind[] = [
	'permission',
	'question',
	'auth',
];

function statusInfo(status: TerminalStatus | null): ProgramStatusInfo {
	const state = PROGRAM_STATES.find(each => each === status?.state);
	if (!status || !state) return {status: 'unknown'};
	const info: ProgramStatusInfo = {status: state};
	if (status.app) info.app = status.app;
	const kind = BLOCKING_KINDS.find(each => each === status.kind);
	if (kind) info.kind = kind;

	if (typeof status.progress === 'number') info.progress = status.progress;
	if (status.title) info.title = status.title;
	if (status.msg) info.message = status.msg;
	return info;
}

/** An agent terminal as the port reports it; a new run of it has a new generation. */
export function agentFactsOf(terminal: TerminalFacts): AgentFacts {
	const exited = terminal.state !== 'live';
	return {
		reported: terminal.reported
			? {
					info: statusInfo(terminal.status),
					authoritative: true,
					exited,
					atShell: false,
					generation: `${terminal.address}:${terminal.createdMs ?? ''}`,
					updatedAt: terminal.statusMs ?? terminal.createdMs ?? 0,
				}
			: null,
		cwd: terminal.foreground?.cwd ?? terminal.cwd,
		currentCommand: terminal.foreground?.name ?? null,
		exited,
		startedAtMs: terminal.createdMs,
		pid: terminal.pid,
	};
}

const ROLES = ['agent', 'companion', 'split'] as const;

/**
 * hc holds a send for up to 60 s while a person finishes a draft, and the
 * client waits `HC_SEND_TIMEOUT_MS` for it, so a send holding the lock this
 * long was left by a sender that died.
 */
export const HC_SEND_LEASE_MS = HC_SEND_TIMEOUT_MS + 10_000;

export function herdrRuntime(deps: {
	core: Core;
	address: CoreAddress;
	/** The hc terminal this process runs in, if any. */
	terminalId: string | null;
	launch: SplitLaunch;
	/** A connection of its own for each subscription to the core's events. */
	events: () => CoreEvents;
}): TerminalRuntime {
	const {core, address, terminalId} = deps;
	return {
		async ensureAgent(space, start) {
			return ensureHerdrAgentSession(space, start, core);
		},

		async ensureCompanion(space, start) {
			return ensureHerdrCompanionSession(space, start, core);
		},

		async kill(space) {
			const splits = await removeSplits(space, core);
			if (splits.kind !== 'killed') return splits;
			return killHerdrSpaceSessions(space.key, space.repo, core);
		},

		async liveSpaces(repo): Promise<LiveSpaces> {
			const listed = await findTerminalsByLabels(
				{[REPO_LABEL]: repo},
				{all: false},
				core,
			);
			if (!listed.ok) {
				return {kind: 'unavailable', reason: describeFailure(listed.failure)};
			}

			const keys = new Set<string>();
			for (const terminal of listed.value) {
				const kind = terminal.labels[KIND_LABEL];
				const key = terminal.labels[SPACE_LABEL];
				if (key && (kind === 'agent' || kind === 'companion')) keys.add(key);
			}

			return {kind: 'live', keys};
		},

		// Every hc terminal has had its current name from the start.
		async migrate() {
			return {kind: 'done', changed: 0};
		},

		async reap(repo, keep) {
			return cleanupOrphanedHerdrTerminals(repo, keep, core);
		},

		async capture(space, lines) {
			return captureHerdrAgent(
				sessionNames(space.key, space.repo).agent,
				lines,
				core,
			);
		},

		// The env `hc attach`, the rail and anything started apart from this
		// process need to reach this core.
		detachedEnv() {
			return {
				HC_SOCKET: address.socket,
				HC_SESSION: address.session,
				XDG_STATE_HOME: address.stateHome,
			};
		},

		async agentFacts(space): Promise<AgentFactsLookup> {
			const lookup = await lookupTerminal(
				sessionNames(space.key, space.repo).agent,
				core,
			);
			switch (lookup.kind) {
				case 'found':
				case 'finished': {
					return {kind: 'agent', facts: agentFactsOf(lookup.terminal)};
				}

				case 'absent': {
					return {kind: 'no-session'};
				}

				case 'unavailable': {
					return lookup;
				}
			}
		},

		async agents(repo): Promise<AgentListing> {
			const listed = await findTerminalsByLabels(
				{[REPO_LABEL]: repo, [KIND_LABEL]: 'agent'},
				{all: false},
				core,
			);
			if (!listed.ok) {
				return {kind: 'unavailable', reason: describeFailure(listed.failure)};
			}

			const facts = new Map<string, AgentFacts>();
			for (const terminal of listed.value) {
				const key = terminal.labels[SPACE_LABEL];
				if (key) facts.set(key, agentFactsOf(terminal));
			}

			return {kind: 'agents', facts};
		},

		watchReports(repo, listener) {
			return watchAgentReports(deps.events, repo, listener);
		},

		async currentSpace(repo): Promise<CurrentSpace> {
			if (!terminalId) return {kind: 'none'};
			const got = await terminalAt(terminalId, core);
			if (!got.ok) {
				// A terminal that is gone holds no space; a gone core says nothing.
				return isAbsent(got.failure)
					? {kind: 'none'}
					: {kind: 'unavailable', reason: describeFailure(got.failure)};
			}

			const {labels} = got.value;
			const key = labels[SPACE_LABEL];
			const role = ROLES.find(each => each === labels[KIND_LABEL]);
			return key && role && labels[REPO_LABEL] === repo
				? {kind: 'space', key, role}
				: {kind: 'none'};
		},

		textEntry: {mode: 'submit-only'},

		async submitText(space, text) {
			return submitToHerdrAgent(
				sessionNames(space.key, space.repo).agent,
				text,
				core,
			);
		},

		async press(space, keys) {
			return pressInHerdrAgent(
				sessionNames(space.key, space.repo).agent,
				keys,
				core,
			);
		},

		canPress: key => hcKeyName(key) !== null,

		sendLeaseMs: HC_SEND_LEASE_MS,

		companionPanes: herdrCompanionPanes({core, launch: deps.launch}),
	};
}
