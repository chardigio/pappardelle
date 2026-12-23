// The Rex runtime: a space's agent, companion, and splits as Rex terminal
// blocks inside the repo's Rex session.
//
// Rex supports paste-without-Enter (`block.event` paste), styled captures
// (`com.superlogical.terminal.format` with `format: "vt"`), native OSC 7501
// program status (`com.superlogical.terminal.program_status`), and live event
// streaming (`rex events`).

import {named} from '../agent-keys.ts';
import {agentRuns} from '../agent-state.ts';
import type {ProgramStatusDao} from '../program-status-monitor.ts';
import {idsInTurn} from '../program-status.ts';
import type {ResumePanes} from '../resume-panes.ts';
import type {
	AgentFacts,
	AgentFactsLookup,
	AgentListing,
	Capture,
	CurrentSpace,
	LiveSpaces,
	PasteOutcome,
	PressOutcome,
	SpaceRef,
	SubmitOutcome,
	TerminalRuntime,
} from '../backend-port.ts';
import {
	readBlockMetaMap,
	resolveBlockMeta,
	takeRestoredSpaces,
} from './block-meta.ts';
import {
	blockCreatedAtMs,
	blockOwnsRepo,
	pasteIntoBlock,
	pickProgramStatus,
	placeSessionId,
	pressKeysInBlock,
	readBlockProcess,
	readBlockProgramStatus,
	readBlockScreen,
	type RexBlockSummary,
	type RexPlace,
	type RexProcessResult,
	type RexProgramStatusRecord,
} from './blocks.ts';
import type {RexClient} from './client.ts';
import {rexCompanionPanes, type RexSplitLaunch} from './companion-panes.ts';
import {describeFailure, isAbsent, outcomeOf} from './failure.ts';
import {rexKeyStep} from './keys.ts';
import {foregroundListing, parseChildForeground} from '../process-tree.ts';
import {watchRexReports} from './report-watch.ts';
import {mirrorRexResumeRecords} from './resume-mirror.ts';
import {rexStatusPane} from './status-filter-stream.ts';
import {
	cleanupOrphanedRexBlocks,
	ensureRexAgentSession,
	ensureRexCompanionSession,
	killRexSpaceSessions,
	listRepoBlocks,
	lookupSpaceBlock,
} from './sessions.ts';

export {withBlankCells} from './blocks.ts';

/** Upper bound on how long a Rex send may hold the send lock before takeover. */
export const REX_SEND_LEASE_MS = 30_000;

export function agentFactsOf(
	block: RexBlockSummary,
	proc: RexProcessResult,
	records: readonly RexProgramStatusRecord[],
	daemonReported?: AgentFacts['reported'],
): AgentFacts {
	const exited = proc.last_exit !== null;
	const picked = pickProgramStatus(records);
	const reported: AgentFacts['reported'] =
		daemonReported ??
		(picked
			? {
					info: picked.info,
					authoritative: true,
					exited,
					atShell: false,
					generation: block.block_id,
					updatedAt: picked.updatedAt,
					sessionsInTurn: idsInTurn(records),
				}
			: null);
	return {
		reported,
		cwd: proc.foreground?.cwd ?? proc.child?.cwd ?? null,
		currentCommand: proc.foreground?.name ?? proc.child?.name ?? null,
		exited,
		startedAtMs: blockCreatedAtMs(block.block_id),
		pid: proc.child?.pid ?? null,
	};
}

export type RexProgramStatusSource = Pick<ProgramStatusDao, 'read' | 'watch'> &
	Partial<Pick<ProgramStatusDao, 'remove'>>;

/** `mirror`: this process keeps the blocks' resume records (the rail). */
export type RexResume = {panes: ResumePanes; mirror: boolean};

export function rexRuntime(deps: {
	client: RexClient;
	place: RexPlace;
	launch: RexSplitLaunch;
	programStatus?: RexProgramStatusSource;
	statusFilter?: boolean;
	resume?: RexResume;
}): TerminalRuntime {
	const {client, place, programStatus, statusFilter} = deps;
	const resume = deps.resume?.panes;

	// The status filter holds the block's terminal, so the agent or its launch
	// shell is in front on the filter's own terminal instead.
	const programListing = async (procs: readonly RexProcessResult[]) =>
		statusFilter && procs.some(proc => proc.foreground)
			? foregroundListing()
			: undefined;
	const withProgramForeground = (
		proc: RexProcessResult,
		listing: string | undefined,
	): RexProcessResult => {
		const filter = proc.foreground;
		if (listing === undefined || !filter) return proc;
		const name = parseChildForeground(listing, filter.pid);
		return name ? {...proc, foreground: {...filter, name}} : proc;
	};

	const readDaemonReport = async (
		key: string,
		blockId: string,
		proc: RexProcessResult,
	): Promise<AgentFacts['reported']> => {
		if (!programStatus || !proc.child?.pid) return null;
		const snapshot = await programStatus.read(
			key,
			rexStatusPane(blockId, String(proc.child.pid)),
		);
		if (!snapshot) return null;
		return {
			info: snapshot.info,
			authoritative: snapshot.authoritative,
			exited: snapshot.exited,
			atShell: snapshot.atShell,
			generation: snapshot.pane.generation,
			updatedAt: snapshot.updatedAt,
			sessionsInTurn: idsInTurn(snapshot.records),
		};
	};

	const liveAgent = async (space: SpaceRef) => {
		const lookup = await lookupSpaceBlock(space, 'agent', place, client);
		switch (lookup.kind) {
			case 'found':
			case 'unavailable': {
				return lookup;
			}

			case 'finished':
			case 'absent': {
				return {kind: 'no-session'} as const;
			}
		}
	};

	return {
		async ensureAgent(space, start, signal) {
			return ensureRexAgentSession(space, start, place, client, {
				signal,
				statusFilter,
				resume,
				// Only the daemon's report carries the launch wrapper's exit mark.
				backAtShell: async ({block, process}) =>
					!agentRuns(
						agentFactsOf(
							block,
							withProgramForeground(process, await programListing([process])),
							[],
							await readDaemonReport(space.key, block.block_id, process),
						),
					),
			});
		},

		async ensureCompanion(space, start, signal) {
			return ensureRexCompanionSession(space, start, place, client, {
				resume,
				signal,
			});
		},

		async kill(space) {
			const result = await killRexSpaceSessions(space, place, client);
			if (programStatus?.remove) {
				await programStatus.remove(space.key);
			}

			return result;
		},

		async liveSpaces(repo): Promise<LiveSpaces> {
			const listed = await listRepoBlocks(repo, place, client);
			if (!listed.ok) {
				return {kind: 'unavailable', reason: describeFailure(listed.failure)};
			}

			if (listed.value.kind === 'none') {
				return {kind: 'live', keys: new Set()};
			}

			const {sessionId, entries} = listed.value;
			const keys = new Set<string>();
			for (const entry of entries) {
				if (
					entry.parsed.kind !== 'agent' &&
					entry.parsed.kind !== 'companion'
				) {
					continue;
				}

				if (keys.has(entry.parsed.key)) continue;
				const proc = await readBlockProcess(
					sessionId,
					entry.block.block_id,
					client,
				);
				if (!proc.ok) {
					if (isAbsent(proc.failure)) continue;
					return {kind: 'unavailable', reason: describeFailure(proc.failure)};
				}

				if (proc.value.last_exit === null) keys.add(entry.parsed.key);
			}

			return {kind: 'live', keys};
		},

		async migrate() {
			return {kind: 'done', changed: 0};
		},

		async reap(repo, keep) {
			return cleanupOrphanedRexBlocks(repo, keep, place, client);
		},

		async takeRestoredSpaces(repo) {
			return takeRestoredSpaces(place, client, repo);
		},

		async capture(space, lines): Promise<Capture> {
			const agent = await liveAgent(space);
			if (agent.kind !== 'found') return agent;
			const screen = await readBlockScreen(
				agent.sessionId,
				agent.block.block_id,
				{format: 'vt', lines},
				client,
			);
			if (screen.ok) {
				return {
					kind: 'screen',
					text: screen.value,
					styled: true,
				};
			}

			if (isAbsent(screen.failure)) return {kind: 'no-session'};
			return {kind: 'unavailable', reason: describeFailure(screen.failure)};
		},

		detachedEnv() {
			const env: Record<string, string> = {};
			if (place.server) env['REX_SERVER'] = place.server;
			return env;
		},

		async agentFacts(space): Promise<AgentFactsLookup> {
			const lookup = await lookupSpaceBlock(space, 'agent', place, client);
			switch (lookup.kind) {
				case 'found':
				case 'finished': {
					const [status, daemonReport] = await Promise.all([
						readBlockProgramStatus(
							lookup.sessionId,
							lookup.block.block_id,
							client,
						),
						readDaemonReport(space.key, lookup.block.block_id, lookup.process),
					]);
					if (!status.ok) {
						if (isAbsent(status.failure)) return {kind: 'no-session'};
						return {
							kind: 'unavailable',
							reason: describeFailure(status.failure),
						};
					}

					return {
						kind: 'agent',
						facts: agentFactsOf(
							lookup.block,
							withProgramForeground(
								lookup.process,
								await programListing([lookup.process]),
							),
							status.value,
							daemonReport,
						),
					};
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
			const listed = await listRepoBlocks(repo, place, client);
			if (!listed.ok) {
				return {kind: 'unavailable', reason: describeFailure(listed.failure)};
			}

			if (listed.value.kind === 'none') {
				return {kind: 'agents', facts: new Map()};
			}

			const {sessionId, entries} = listed.value;
			const facts = new Map<string, AgentFacts>();
			const agentEntries = entries.filter(
				entry => entry.parsed.kind === 'agent',
			);
			const results = await Promise.all(
				agentEntries.map(async entry => {
					const [proc, status] = await Promise.all([
						readBlockProcess(sessionId, entry.block.block_id, client),
						readBlockProgramStatus(sessionId, entry.block.block_id, client),
					]);
					const daemonReport = proc.ok
						? await readDaemonReport(
								entry.parsed.key,
								entry.block.block_id,
								proc.value,
							)
						: null;
					return {entry, proc, status, daemonReport};
				}),
			);

			const listing = await programListing(
				results.flatMap(({proc}) => (proc.ok ? [proc.value] : [])),
			);
			for (const {entry, proc, status, daemonReport} of results) {
				if (!proc.ok) {
					if (isAbsent(proc.failure)) continue;
					return {kind: 'unavailable', reason: describeFailure(proc.failure)};
				}

				if (!status.ok) {
					if (isAbsent(status.failure)) continue;
					return {kind: 'unavailable', reason: describeFailure(status.failure)};
				}

				if (proc.value.last_exit !== null) continue;
				facts.set(
					entry.parsed.key,
					agentFactsOf(
						entry.block,
						withProgramForeground(proc.value, listing),
						status.value,
						daemonReport,
					),
				);
			}

			return {kind: 'agents', facts};
		},

		watchReports(repo, listener) {
			const stopRex = watchRexReports(repo, place, client, listener);
			const stopDaemon = programStatus?.watch(listener);
			const stopMirror =
				resume && deps.resume?.mirror
					? mirrorRexResumeRecords(repo, place, client, resume)
					: undefined;
			return () => {
				stopRex();
				stopDaemon?.();
				stopMirror?.();
			};
		},

		async currentSpace(repo): Promise<CurrentSpace> {
			if (!place.blockId) return {kind: 'none'};

			const own = await placeSessionId(place, client);
			if (!own.ok) {
				return isAbsent(own.failure)
					? {kind: 'none'}
					: {kind: 'unavailable', reason: describeFailure(own.failure)};
			}

			const sessionId = own.value;
			if (!sessionId) return {kind: 'none'};

			const described = await client.call<{block?: RexBlockSummary}>(
				'session.describe_block',
				{block_id: place.blockId},
				{sessionId},
			);
			if (!described.ok) {
				return isAbsent(described.failure)
					? {kind: 'none'}
					: {
							kind: 'unavailable',
							reason: describeFailure(described.failure),
						};
			}

			const {block} = described.value;
			if (!block) return {kind: 'none'};
			const parsed = resolveBlockMeta(
				block,
				await readBlockMetaMap(place, client),
			);
			return blockOwnsRepo(parsed, repo)
				? {kind: 'space', key: parsed.key, role: parsed.kind}
				: {kind: 'none'};
		},

		textEntry: {
			mode: 'paste',
			async paste(space, text): Promise<PasteOutcome> {
				const agent = await liveAgent(space);
				if (agent.kind !== 'found') return agent;
				const pasted = await pasteIntoBlock(
					agent.sessionId,
					agent.block.block_id,
					text,
					client,
				);
				if (pasted.ok) return {kind: 'pasted'};
				if (isAbsent(pasted.failure)) return {kind: 'no-session'};
				return outcomeOf(pasted.failure);
			},
		},

		async submitText(space, text): Promise<SubmitOutcome> {
			const agent = await liveAgent(space);
			if (agent.kind !== 'found') return agent;
			const daemonReport = await readDaemonReport(
				space.key,
				agent.block.block_id,
				agent.process,
			);
			if (daemonReport?.info.status === 'blocked') return {kind: 'prompt'};
			const status = await readBlockProgramStatus(
				agent.sessionId,
				agent.block.block_id,
				client,
			);
			if (status.ok) {
				const picked = pickProgramStatus(status.value);
				if (picked?.info.status === 'blocked') return {kind: 'prompt'};
			}

			const pasted = await pasteIntoBlock(
				agent.sessionId,
				agent.block.block_id,
				text,
				client,
			);
			if (!pasted.ok) {
				return isAbsent(pasted.failure)
					? {kind: 'no-session'}
					: outcomeOf(pasted.failure);
			}

			const entered = await pressKeysInBlock(
				agent.sessionId,
				agent.block.block_id,
				[named('Enter')],
				client,
			);
			if (entered.kind === 'sent') return {kind: 'sent'};
			if (entered.kind === 'error') {
				return isAbsent(entered.result.failure)
					? {kind: 'no-session'}
					: outcomeOf(entered.result.failure);
			}

			return {kind: 'failed', reason: 'Enter key unsupported'};
		},

		async press(space, keys): Promise<PressOutcome> {
			for (const key of keys) {
				if (rexKeyStep(key) === null) return {kind: 'unsupported', key};
			}

			const agent = await liveAgent(space);
			if (agent.kind !== 'found') return agent;
			const pressed = await pressKeysInBlock(
				agent.sessionId,
				agent.block.block_id,
				keys,
				client,
			);
			if (pressed.kind === 'sent') return {kind: 'sent'};
			if (pressed.kind === 'unsupported') return pressed;
			if (isAbsent(pressed.result.failure)) return {kind: 'no-session'};
			return outcomeOf(pressed.result.failure);
		},

		canPress: key => rexKeyStep(key) !== null,

		sendLeaseMs: REX_SEND_LEASE_MS,

		companionPanes: rexCompanionPanes({
			client,
			place,
			launch: deps.launch,
			resume,
		}),
	};
}
