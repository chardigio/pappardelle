// The tmux runtime: a space's agent and companion as sessions on the inner
// tmux server, answering through the port's outcomes.

import {named} from './agent-keys.ts';
import {agentRuns} from './agent-state.ts';
import type {
	AgentFacts,
	AgentFactsLookup,
	AgentListing,
	Capture,
	CurrentSpace,
	LiveSpaces,
	MaintenanceOutcome,
	SpaceRef,
	TerminalRuntime,
	Unavailable,
} from './backend-port.ts';
import {
	parseStatusPane,
	STATUS_PANE_FORMAT,
	STATUS_PANE_OPTION,
	statusTmuxArgs,
	type LocatedStatusPane,
	type ProgramStatusDao,
	type ProgramStatusSnapshot,
	type StatusPane,
	type StatusTmuxRunner,
} from './program-status-monitor.ts';
import {idsInTurn} from './program-status.ts';
import {
	legacyAgentSession,
	type SpaceIdentity,
	type SpaceIdentityDao,
} from './space-identity.ts';
import {listKnownRepos} from './state-db.ts';
import {tmuxCompanionPanes} from './tmux-companion-panes.ts';
import {
	cleanupOrphanedInnerSessions,
	cleanupOrphanedOuterSessions,
	endAgentSession,
	ensureAgentSession,
	ensureCompanionSession,
	exactSessionTarget,
	killSpaceSessions,
	liveInnerSessions,
	migrateLegacyAgentSessions,
	sharedSessionListingRunner,
	type AsyncTmuxRunner,
	type OuterTmuxRunner,
	type SendTmuxRunner,
	type TmuxSpaces,
} from './tmux.ts';
import {answeredStdout, tmuxFailure} from './tmux-result.ts';
import {pasteIntoPane, pressInPane, failureOnTarget} from './tmux-send.ts';

export type TmuxRunners = {
	/** The inner server, where every space's sessions run. */
	inner: OuterTmuxRunner;
	/** The default server, where a pre-inner-socket Pappardelle left sessions. */
	outer: OuterTmuxRunner;
	/** The inner server without blocking; tmux.ts's own runner when absent. */
	run?: AsyncTmuxRunner;
	/** The inner server without blocking, with stdin: typing into and reading the agents. `inner` when absent. */
	send?: SendTmuxRunner;
};

/** Where this process sits among tmux servers, from `TMUX` and `TMUX_PANE`. */
export type TmuxPlace = {
	/** The server this process runs in, if any. */
	socket: string | null;
	pane: string | null;
	/** `TMUX_TMPDIR`: where tmux keeps the sockets of servers named without a path. */
	tmpdir: string | null;
	/** This process runs in a pane of the inner server: a space's own. */
	onInner: boolean;
	/** This process runs in a pane of the user's default server. */
	onDefault: boolean;
};

/** How agents' OSC reports are read under tmux, where a monitor on each agent pane collects them. */
export type TmuxStatus = {
	snapshots: Pick<ProgramStatusDao, 'read' | 'monitor' | 'monitored' | 'watch'>;
	/**
	 * The rail starts a monitor on each agent pane it reads, and keeps reading
	 * a pane while its monitor holds the lease. Any other process only reads:
	 * a second monitor would race the rail's.
	 */
	monitors: 'start' | 'read';
	/** The inner server without blocking, given whole tmux argv. */
	run: StatusTmuxRunner;
};

export type TmuxRuntimeDeps = {
	spaces: TmuxSpaces;
	runners: TmuxRunners;
	place: TmuxPlace;
	status: TmuxStatus;
	sleep?: (ms: number) => Promise<void>;
};

/** An agent session's status pane, with what runs in it. */
type AgentPane = {
	located: LocatedStatusPane;
	dead: boolean;
	command: string | null;
	cwd: string | null;
	startedAtMs: number | null;
};

const AGENT_LISTING_FORMAT = [
	'#{session_name}',
	'#{&&:#{window_active},#{pane_active}}',
	`#{${STATUS_PANE_OPTION}}`,
	STATUS_PANE_FORMAT,
	'#{pane_current_command}',
	'#{pane_current_path}',
	'#{session_created}',
].join('\t');
const STATUS_PANE_FIELDS = 5;

/** Each session's status pane: the pinned one once pinned, else its current one. */
function parseAgentPanes(
	output: string,
	socket: string,
): Map<string, AgentPane> {
	const rows = new Map<
		string,
		Array<{current: boolean; pinned: string; fields: string[]}>
	>();
	for (const line of output.split('\n')) {
		const [session, current, pinned = '', ...fields] = line.split('\t');
		if (!session) continue;
		const sessionRows = rows.get(session) ?? [];
		sessionRows.push({current: current === '1', pinned, fields});
		rows.set(session, sessionRows);
	}

	return new Map(
		[...rows].map(([session, sessionRows]) => {
			const pinned = sessionRows.find(row => row.pinned)?.pinned ?? '';
			const chosen = pinned
				? sessionRows.find(row => row.fields[0] === pinned)
				: sessionRows.find(row => row.current);
			const fields = chosen?.fields ?? [];
			const pane = chosen
				? parseStatusPane(
						fields.slice(0, STATUS_PANE_FIELDS).join('\t'),
						socket,
					)
				: null;
			const [command, cwd, created] = fields.slice(STATUS_PANE_FIELDS);
			return [
				session,
				{
					located: {pinned, pane},
					// tmux 3.8 lists no pid for an unmonitored dead pane, which
					// then parses to no status pane.
					dead: pane?.dead ?? fields[2] === '1',
					command: command || null,
					cwd: cwd || null,
					startedAtMs:
						created && /^\d+$/.test(created) ? Number(created) * 1000 : null,
				},
			];
		}),
	);
}

function factsOf(
	agent: AgentPane,
	pane: StatusPane | null,
	snapshot: ProgramStatusSnapshot | null,
): AgentFacts {
	return {
		reported:
			pane && snapshot
				? {
						info: snapshot.info,
						authoritative: snapshot.authoritative,
						exited: snapshot.exited,
						atShell: snapshot.atShell,
						generation: pane.generation,
						updatedAt: snapshot.updatedAt,
						sessionsInTurn: idsInTurn(snapshot.records),
					}
				: null,
		cwd: agent.cwd,
		currentCommand: agent.command,
		exited: agent.dead,
		startedAtMs: agent.startedAtMs,
		pid: pane ? Number(pane.pid) : null,
	};
}

function unreadableNames(error: unknown): Unavailable {
	return {
		kind: 'unavailable',
		reason: `could not read the stored session names: ${String(error)}`,
	};
}

/** A status pane as it was found and, in the rail, monitored. */
type SeenPane = {
	session: string;
	found: Promise<{agent: AgentPane; pane: StatusPane | null}>;
};

// A window nobody is viewing keeps the size of whatever last showed it: a
// phone's, or for one never shown the agent viewer's size when it was created
// (tmux's 80x24 if no rail had laid out since the inner server started). The
// agent draws a dialog only within it, on the alternate screen with no
// scrollback to read the rest from, so a question with a few described
// options loses its top. Before a read, a window no client shows grows to at
// least this, and the next client to show it sizes it to itself again.
export const READ_WINDOW = {columns: 120, rows: 60};
// Claude redraws within about 35 ms of a resize.
const REDRAW_MS = 200;

const WINDOW_FORMAT = '#{session_attached} #{window_width} #{window_height}';

function captureArgs(target: string, lines: number): string[] {
	return ['capture-pane', '-p', '-e', '-J', '-S', `-${lines}`, '-t', target];
}

/**
 * The agent's screen plus `lines` of history. A send reads it every 50 ms, so
 * the window's size and the screen come in one tmux call; only a window that
 * must grow first costs more.
 */
async function readAgentWindow(
	send: SendTmuxRunner,
	target: string,
	lines: number,
	sleep: (ms: number) => Promise<void>,
): Promise<Capture> {
	const read = await send([
		'display-message',
		'-p',
		'-t',
		target,
		WINDOW_FORMAT,
		';',
		...captureArgs(target, lines),
	]);
	if (read.status !== 0) return captureFailure(read);
	const newline = read.stdout.indexOf('\n');
	const [attached, columns, rows] = read.stdout
		.slice(0, newline)
		.split(' ')
		.map(Number);
	const screen = read.stdout.slice(newline + 1);
	if (
		attached !== 0 ||
		columns === undefined ||
		rows === undefined ||
		(columns >= READ_WINDOW.columns && rows >= READ_WINDOW.rows)
	) {
		return {kind: 'screen', text: screen, styled: true};
	}

	const resized = await send([
		'resize-window',
		'-t',
		target,
		'-x',
		String(Math.max(columns, READ_WINDOW.columns)),
		'-y',
		String(Math.max(rows, READ_WINDOW.rows)),
		';',
		// resize-window pins the window at its size; unset, it follows the
		// next client that shows it.
		'set-option',
		'-wu',
		'-t',
		target,
		'window-size',
	]);
	if (resized.status !== 0) {
		return {kind: 'screen', text: screen, styled: true};
	}

	await sleep(REDRAW_MS);
	const grown = await send(captureArgs(target, lines));
	return grown.status !== 0
		? captureFailure(grown)
		: {kind: 'screen', text: grown.stdout, styled: true};
}

function captureFailure(result: Awaited<ReturnType<SendTmuxRunner>>): Capture {
	const outcome = failureOnTarget(result);
	return outcome.kind === 'no-session'
		? outcome
		: {kind: 'unavailable', reason: outcome.reason};
}

/**
 * How long a send may hold the lock. A send waits on the agent's screen for
 * under 25 s, so one held past this was left by a sender that died.
 */
export const TMUX_SEND_LEASE_MS = 30_000;

/** The spaces with an agent or companion session among the `live` session names. */
export function liveSpaceKeys(
	identities: readonly SpaceIdentity[],
	live: ReadonlySet<string>,
): Set<string> {
	return new Set(
		identities
			.filter(
				identity =>
					live.has(identity.tmux.agentSession) ||
					live.has(identity.tmux.companionSession),
			)
			.map(identity => identity.key),
	);
}

async function listAgentPanes(
	run: StatusTmuxRunner,
	innerSocket: string,
	session?: string,
): Promise<Map<string, AgentPane> | Unavailable> {
	const listed = await run(
		statusTmuxArgs(
			[
				'list-panes',
				...(session ? ['-s', '-t', exactSessionTarget(session)] : ['-a']),
				'-F',
				AGENT_LISTING_FORMAT,
			],
			innerSocket,
		),
	);
	if (listed.status === null)
		return {kind: 'unavailable', reason: tmuxFailure(listed)};
	// tmux exits with a code when the session or the server is not there.
	return listed.status === 0
		? parseAgentPanes(listed.stdout, innerSocket)
		: new Map();
}

/** The agents of the spaces `identities` names, each with what `factsFrom` reads of its pane. */
async function listAgents(
	place: {
		identities: Pick<SpaceIdentityDao, 'list'>;
		run: StatusTmuxRunner;
		innerSocket: string;
	},
	factsFrom: (
		key: string,
		session: string,
		agent: AgentPane,
	) => Promise<AgentFacts>,
): Promise<AgentListing> {
	const listed = place.identities.list();
	if (listed.kind === 'unreadable') return unreadableNames(listed.error);

	const panes = await listAgentPanes(place.run, place.innerSocket);
	if (!(panes instanceof Map)) return panes;
	const facts = new Map<string, AgentFacts>();
	await Promise.all(
		listed.identities.map(async identity => {
			const session = identity.tmux.agentSession;
			const agent = panes.get(session);
			if (agent)
				facts.set(identity.key, await factsFrom(identity.key, session, agent));
		}),
	);
	return {kind: 'agents', facts};
}

/** A repo's agents as their monitors last reported them, for a process that is not of that repo. */
export async function reportedAgents(deps: {
	identities: Pick<SpaceIdentityDao, 'list'>;
	snapshots: Pick<ProgramStatusDao, 'read'>;
	run: StatusTmuxRunner;
	innerSocket: string;
}): Promise<AgentListing> {
	return listAgents(deps, async (key, _session, agent) => {
		const {pane} = agent.located;
		return factsOf(
			agent,
			pane,
			pane ? await deps.snapshots.read(key, pane) : null,
		);
	});
}

export function tmuxRuntime(deps: TmuxRuntimeDeps): TerminalRuntime {
	const {spaces, runners, place, status} = deps;
	const identities = spaces.daos.spaceIdentities;
	const sleep = deps.sleep ?? Bun.sleep;
	const send: SendTmuxRunner = runners.send ?? runners.inner;
	// The rail's last look at each space's status pane, by space key.
	const seen = new Map<string, SeenPane>();
	let migration: Promise<unknown> | undefined;
	// Startup migrates, then reaps; a listing the migration left unchanged
	// serves the reap too.
	let startupListing: OuterTmuxRunner | undefined;

	// A legacy `claude-` session is renamed before anything addresses the
	// agent by its `agent-` name, so a send from a CLI verb run before the TUI
	// restarted still finds it.
	const migrateOnce = async (repo: string) => {
		migration ??= listKnownRepos(spaces.daos.dbPath).then(known =>
			migrateLegacyAgentSessions(repo, runners.inner, known),
		);
		await migration;
	};

	const agentSession = async (space: SpaceRef): Promise<string | null> => {
		await migrateOnce(space.repo);
		const lookup = identities.get(space.key);
		return lookup.kind === 'identity'
			? lookup.identity.tmux.agentSession
			: null;
	};

	/** The agent's exact target, which tmux fails to find once the session is gone. */
	const typingTarget = async (space: SpaceRef): Promise<string | null> => {
		const session = await agentSession(space);
		return session && exactSessionTarget(session);
	};

	const statusPane = async (
		key: string,
		session: string,
		agent: AgentPane,
	): Promise<StatusPane | null> =>
		status.monitors === 'start'
			? status.snapshots.monitor(
					key,
					session,
					agent.located,
					spaces.innerSocket,
					status.run,
				)
			: agent.located.pane;

	const look = (key: string, session: string, agent: AgentPane): SeenPane => {
		const entry: SeenPane = {
			session,
			found: statusPane(key, session, agent).then(pane => ({agent, pane})),
		};
		if (status.monitors === 'start') seen.set(key, entry);
		return entry;
	};

	const factsFrom = async (
		key: string,
		entry: SeenPane,
	): Promise<AgentFacts> => {
		const found = await entry.found;
		const snapshot = found.pane
			? await status.snapshots.read(key, found.pane)
			: null;
		return factsOf(found.agent, found.pane, snapshot);
	};

	/** The facts of the pane the rail already monitors, while its monitor still may publish and its agent has not ended. */
	const knownFacts = async (
		key: string,
		session: string,
	): Promise<AgentFacts | 'stale' | 'overtaken'> => {
		const entry = seen.get(key);
		if (!entry || entry.session !== session) return 'stale';
		const found = await entry.found;
		if (seen.get(key) !== entry) return 'overtaken';
		if (!found.pane) return 'stale';
		const snapshot = await status.snapshots.read(key, found.pane);
		if (seen.get(key) !== entry) return 'overtaken';
		if (
			!snapshot ||
			snapshot.exited ||
			// The listing may predate the agent's exit.
			snapshot.atShell ||
			!(await status.snapshots.monitored(key, found.pane.generation))
		)
			return 'stale';
		if (seen.get(key) !== entry) return 'overtaken';
		return factsOf(found.agent, found.pane, snapshot);
	};

	const agentFacts = async (space: SpaceRef): Promise<AgentFactsLookup> => {
		const lookup = identities.get(space.key);
		if (lookup.kind === 'unknown') return {kind: 'no-session'};
		if (lookup.kind === 'unreadable') return unreadableNames(lookup.error);
		const session = lookup.identity.tmux.agentSession;
		if (status.monitors === 'start') {
			const known = await knownFacts(space.key, session);
			if (known === 'overtaken') return agentFacts(space);
			if (known !== 'stale') return {kind: 'agent', facts: known};
		}

		const listed = await listAgentPanes(
			status.run,
			spaces.innerSocket,
			session,
		);
		if (!(listed instanceof Map)) return listed;
		const agent = listed.get(session);
		if (!agent) return {kind: 'no-session'};
		const entry = look(space.key, session, agent);
		const facts = await factsFrom(space.key, entry);
		if (status.monitors === 'start' && seen.get(space.key) !== entry) {
			return agentFacts(space);
		}

		return {kind: 'agent', facts};
	};

	return {
		async ensureAgent(space, start) {
			if (start.kind === 'start' && start.relaunch) {
				const lookup = await agentFacts(space);
				if (lookup.kind === 'agent' && !agentRuns(lookup.facts)) {
					const ended = await endAgentSession(spaces, space.key, runners.run);
					if (ended.kind !== 'killed') return ended;
				}
			}

			return ensureAgentSession(spaces, space.key, start, runners.run);
		},

		async ensureCompanion(space, start) {
			return ensureCompanionSession(spaces, space.key, start, runners.run);
		},

		async kill(space) {
			return killSpaceSessions(spaces, space.key, {run: runners.run});
		},

		async liveSpaces(): Promise<LiveSpaces> {
			const live = await liveInnerSessions(send);
			if (!live) {
				return {kind: 'unavailable', reason: 'tmux did not list its sessions'};
			}

			const listed = identities.list();
			if (listed.kind === 'unreadable') {
				return unreadableNames(listed.error);
			}

			return {kind: 'live', keys: liveSpaceKeys(listed.identities, live)};
		},

		async migrate(repo): Promise<MaintenanceOutcome> {
			// tmux cannot move a session between servers, so what a
			// pre-inner-socket run left on the default server is dropped and
			// started again on the inner one.
			const cleared = cleanupOrphanedOuterSessions(repo, runners.outer);
			const listing = sharedSessionListingRunner(runners.inner);
			startupListing = listing;
			const renaming = listKnownRepos(spaces.daos.dbPath).then(known =>
				migrateLegacyAgentSessions(repo, listing, known),
			);
			migration = renaming;
			return {kind: 'done', changed: cleared + (await renaming)};
		},

		async reap(repo, keep): Promise<MaintenanceOutcome> {
			const runner = startupListing ?? runners.inner;
			startupListing = undefined;
			const listed = identities.list();
			if (listed.kind === 'unreadable') {
				return unreadableNames(listed.error);
			}

			const kept = listed.identities.filter(identity => keep.has(identity.key));
			// A kept space whose names are unknown would lose its sessions.
			const unnamed = [...keep].filter(
				key => !kept.some(identity => identity.key === key),
			);
			if (unnamed.length > 0) {
				return {
					kind: 'unavailable',
					reason: `no stored session names for ${unnamed.join(', ')}`,
				};
			}

			const names = new Set(
				kept.flatMap(identity => [
					identity.tmux.agentSession,
					identity.tmux.companionSession,
				]),
			);
			return {
				kind: 'done',
				changed: cleanupOrphanedInnerSessions(
					spaces,
					{names, keys: keep},
					repo,
					runner,
					await listKnownRepos(spaces.daos.dbPath),
				),
			};
		},

		async capture(space, lines): Promise<Capture> {
			const target = await typingTarget(space);
			if (!target) return {kind: 'no-session'};
			return readAgentWindow(send, target, lines, sleep);
		},

		detachedEnv() {
			return {
				PAPPARDELLE_TMUX_SOCKET: spaces.innerSocket,
				...(place.tmpdir ? {TMUX_TMPDIR: place.tmpdir} : {}),
			};
		},

		agentFacts,

		async agents(): Promise<AgentListing> {
			return listAgents(
				{identities, run: status.run, innerSocket: spaces.innerSocket},
				async (key, session, agent) =>
					factsFrom(key, look(key, session, agent)),
			);
		},

		// The identities and session names are the runtime's own repo's.
		// The monitors publish every pane's reports to the status store.
		watchReports(_repo, listener) {
			return deps.status.snapshots.watch(listener);
		},

		async currentSpace(_repo): Promise<CurrentSpace> {
			if (!place.onInner || !place.pane) return {kind: 'none'};
			const shown = runners.inner([
				'display-message',
				'-p',
				'-t',
				place.pane,
				'#{session_name}',
			]);
			if (shown.status === null) {
				return {kind: 'unavailable', reason: tmuxFailure(shown)};
			}

			const session = answeredStdout(shown).trim();
			if (!session) return {kind: 'none'};
			const listed = identities.list();
			if (listed.kind === 'unreadable') {
				return unreadableNames(listed.error);
			}

			for (const {key, tmux} of listed.identities) {
				if (
					session === tmux.agentSession ||
					session === legacyAgentSession(tmux.agentSession)
				) {
					return {kind: 'space', key, role: 'agent'};
				}

				if (session === tmux.companionSession) {
					return {kind: 'space', key, role: 'companion'};
				}
			}

			return {kind: 'none'};
		},

		textEntry: {
			mode: 'paste',
			async paste(space, text) {
				const target = await typingTarget(space);
				return target
					? pasteIntoPane(send, target, text)
					: {kind: 'no-session'};
			},
		},

		async submitText(space, text) {
			const target = await typingTarget(space);
			if (!target) return {kind: 'no-session'};
			const pasted = await pasteIntoPane(send, target, text);
			if (pasted.kind !== 'pasted') return pasted;
			return pressInPane(send, target, [named('Enter')]);
		},

		async press(space, keys) {
			const target = await typingTarget(space);
			return target ? pressInPane(send, target, keys) : {kind: 'no-session'};
		},

		canPress: () => true,

		sendLeaseMs: TMUX_SEND_LEASE_MS,

		companionPanes: tmuxCompanionPanes({spaces, run: send}),
	};
}
