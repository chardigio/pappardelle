// The Rex rail seen from outside the TUI: rerunning it in place, hard
// restarting across all `pappardelle-*` Rex sessions, listing rail panes, and
// logging focus changes.

import type {
	AgentListing,
	Failed,
	HostOutcome,
	RailTools,
	RestartOutcome,
} from '../backend-port.ts';
import {plural} from '../tui-sessions.ts';
import type {TuiMarkerDao} from '../tui-marker.ts';
import {keysToBringBack, type RestoredSpacesDao} from '../restored-spaces.ts';
import type {SpaceIdentityDao} from '../space-identity.ts';
import {
	deleteBlockMeta,
	readBlockMetaMap,
	resolveBlockMeta,
} from './block-meta.ts';
import {
	closeBlock,
	dedicatedSessionLabel,
	listBlocks,
	listSessions,
	readBlockProcess,
	resolveRepoSession,
	type RexPlace,
} from './blocks.ts';
import {
	rexArray,
	type RexClient,
	type RexEvent,
	type RexEventStream,
} from './client.ts';
import {describeFailure} from './failure.ts';
import {
	blocksInWindow,
	findWindowOfBlock,
	type RexSessionView,
	type RexViewWindow,
} from './layout-tree.ts';
import {railBlock, rexWindowTitle} from './rail-block.ts';

const DEDICATED_PREFIX = 'pappardelle-';
const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 100;

const TOP_LEVEL_REFRESH_EVENTS = new Set([
	'session_created',
	'session_destroyed',
	'client_joined',
	'client_left',
	'client_changed',
]);

const SESSION_REFRESH_EVENTS = new Set([
	'session_view_changed',
	'client_connected',
	'client_disconnected',
]);

type RexSessionClient = {
	client_id?: string;
	connection_state?: string;
};

type RexSessionClientsResponse = {
	clients?: RexSessionClient[];
};

function shouldRefreshOnEvent(event: RexEvent): boolean {
	if (TOP_LEVEL_REFRESH_EVENTS.has(event.type)) {
		return true;
	}

	if (event.type !== 'session_event') {
		return false;
	}

	const inner = event.payload['event'] as {type?: unknown} | undefined;
	return (
		typeof inner?.type === 'string' && SESSION_REFRESH_EVENTS.has(inner.type)
	);
}

export type RexRailToolsDeps = {
	client: RexClient;
	place: RexPlace;
	repo: () => string;
	tuiMarker: (repo: string) => Pick<TuiMarkerDao, 'read'>;
	restoredSpaces: (repo: string) => Pick<RestoredSpacesDao, 'mark'>;
	identities: (repo: string) => Pick<SpaceIdentityDao, 'list'>;
	/** The repo's agents, listed before their blocks close. */
	agents: (repo: string) => Promise<AgentListing>;
	launchCommand: () => Promise<string>;
	isTTY: boolean;
	confirm: (question: string) => Promise<boolean>;
	print: (line: string) => void;
	now: () => Date;
	sleep: (ms: number) => Promise<void>;
};

function findRailInView(
	view: RexSessionView,
	repo: string,
	markerPaneId: string | undefined,
): {window: RexViewWindow; railBlockId: string} | null {
	if (markerPaneId) {
		const win = findWindowOfBlock(view, markerPaneId);
		if (win) return {window: win, railBlockId: markerPaneId};
	}

	const expectedTitle = rexWindowTitle(repo);
	for (const win of rexArray<RexViewWindow>(view.windows)) {
		const placed = blocksInWindow(win);
		const byLabel = placed.find(
			b => b.label === expectedTitle || b.label === 'rail',
		);
		if (byLabel) return {window: win, railBlockId: byLabel.block_id};
	}

	return null;
}

async function restartOneRepoRail(
	repo: string,
	sessionId: string,
	deps: RexRailToolsDeps,
	options: {waitForReady: boolean},
): Promise<RestartOutcome> {
	const {client} = deps;
	const prevMarker = deps.tuiMarker(repo).read();
	const viewRes = await client.call<RexSessionView>('session.view', undefined, {
		sessionId,
	});
	if (!viewRes.ok) {
		return {
			kind: 'failed',
			reason: `session.view failed for ${repo}: ${describeFailure(viewRes.failure)}`,
		};
	}

	const found = findRailInView(viewRes.value, repo, prevMarker?.paneId);
	if (!found) {
		deps.print(
			`No running Pappardelle TUI for ${repo}. Start one with pappardelle.`,
		);
		return {kind: 'restarted'};
	}

	const {window, railBlockId: oldRailBlockId} = found;
	const procRes = await readBlockProcess(sessionId, oldRailBlockId, client);
	const cwd =
		(procRes.ok
			? (procRes.value.foreground?.cwd ?? procRes.value.child?.cwd)
			: null) ?? process.cwd();

	const created = await client.call<{block_id?: string}>(
		'session.new_block',
		railBlock({
			title: rexWindowTitle(repo),
			cwd,
			command: await deps.launchCommand(),
			server: deps.place.server,
		}),
		{sessionId},
	);
	if (!created.ok || !created.value.block_id) {
		return {
			kind: 'failed',
			reason: created.ok
				? `Rex returned no block_id when restarting ${repo}`
				: describeFailure(created.failure),
		};
	}

	const newBlockId = created.value.block_id;
	const moved = await client.call(
		'session.move_block',
		{
			block_id: newBlockId,
			window_id: window.window_id,
			direction: 'horizontal',
			anchor_block_id: oldRailBlockId,
			focus: true,
		},
		{sessionId},
	);
	if (!moved.ok) {
		await closeBlock(sessionId, newBlockId, client);
		return {
			kind: 'failed',
			reason: `Could not place restarted rail for ${repo}: ${describeFailure(moved.failure)}`,
		};
	}

	await closeBlock(sessionId, oldRailBlockId, client);

	if (!options.waitForReady) {
		return {kind: 'restarted'};
	}

	const deadline = deps.now().getTime() + READY_TIMEOUT_MS;
	while (deps.now().getTime() < deadline) {
		const nextMarker = deps.tuiMarker(repo).read();
		if (
			nextMarker &&
			(nextMarker.paneId === newBlockId ||
				(nextMarker.pid !== prevMarker?.pid &&
					nextMarker.startedAt !== prevMarker?.startedAt))
		) {
			return {kind: 'restarted'};
		}

		await deps.sleep(READY_POLL_MS);
	}

	return {
		kind: 'failed',
		reason: `Restarted rail for ${repo} did not report ready within ${READY_TIMEOUT_MS / 1000}s`,
	};
}

export function rexRailTools(deps: RexRailToolsDeps): RailTools {
	const {client, place} = deps;

	return {
		async restart() {
			const repo = deps.repo();
			const resolved = await resolveRepoSession(repo, place, client, {
				create: false,
			});
			if (!resolved.ok) {
				return {kind: 'failed', reason: describeFailure(resolved.failure)};
			}

			if (resolved.value.kind !== 'session') {
				deps.print(
					`No running Pappardelle TUI for ${repo}. Start one with pappardelle.`,
				);
				return {kind: 'restarted'};
			}

			return restartOneRepoRail(repo, resolved.value.sessionId, deps, {
				waitForReady: true,
			});
		},

		async hardRestart(yes) {
			const server = place.server
				? `the Rex server at ${place.server}`
				: 'the default Rex server';
			const sessionsRes = await listSessions(client);
			if (!sessionsRes.ok) {
				return {
					kind: 'failed',
					reason: `Couldn't ask ${server}: ${describeFailure(sessionsRes.failure)}`,
				};
			}

			const pappaSessions = sessionsRes.value.filter(s =>
				s.label.startsWith(DEDICATED_PREFIX),
			);
			if (pappaSessions.length === 0) {
				deps.print(`No Pappardelle sessions on ${server}`);
				return {kind: 'restarted'};
			}

			type SessionTarget = {
				sessionId: string;
				label: string;
				repo: string;
				railBlockId: string | null;
				spaceBlockIds: string[];
				/** The spaces whose blocks close, for the repo's next TUI to start. */
				spaceKeys: string[];
			};

			const metaMap = await readBlockMetaMap(place, client);

			const targets: SessionTarget[] = [];
			for (const session of pappaSessions) {
				const repo = session.label.slice(DEDICATED_PREFIX.length);
				if (!repo) continue;
				const [viewRes, blocksRes] = await Promise.all([
					client.call<RexSessionView>('session.view', undefined, {
						sessionId: session.session_id,
					}),
					listBlocks(session.session_id, client),
				]);
				const railFound = viewRes.ok
					? findRailInView(
							viewRes.value,
							repo,
							deps.tuiMarker(repo).read()?.paneId,
						)
					: null;
				const railBlockId = railFound?.railBlockId ?? null;
				const spaceBlocks = blocksRes.ok
					? blocksRes.value.filter(b => b.block_id !== railBlockId)
					: [];
				const spaceKeys = new Set<string>();
				for (const block of spaceBlocks) {
					const meta = resolveBlockMeta(block, metaMap);
					if (meta && meta.kind !== 'message' && meta.repo === repo)
						spaceKeys.add(meta.key);
				}

				targets.push({
					sessionId: session.session_id,
					label: session.label,
					repo,
					railBlockId,
					spaceBlockIds: spaceBlocks.map(b => b.block_id),
					spaceKeys: [...spaceKeys],
				});
			}

			const totalSpaceBlocks = targets.reduce(
				(sum, t) => sum + t.spaceBlockIds.length,
				0,
			);
			const runningTuis = targets.filter(t => t.railBlockId !== null);

			if (!yes) {
				if (!deps.isTTY) {
					deps.print(
						'restart --hard needs --yes when not run from a terminal; it ends every agent session.',
					);
					return {
						kind: 'failed',
						reason: 'restart --hard requires --yes in non-interactive mode',
					};
				}

				const restartPart =
					runningTuis.length === 0
						? ''
						: ` and restart ${runningTuis.length} ${plural(runningTuis.length, 'TUI')} (${runningTuis.map(t => t.label).join(', ')})`;
				const ok = await deps.confirm(
					`On ${server}, end ${totalSpaceBlocks} agent/companion ${plural(totalSpaceBlocks, 'block')} (agents resume their conversations)${restartPart}? [y/N] `,
				);
				if (!ok) return {kind: 'restarted'};
			} else {
				deps.print(
					`On ${server}, ending ${totalSpaceBlocks} agent/companion ${plural(totalSpaceBlocks, 'block')} and restarting ${runningTuis.length} ${plural(runningTuis.length, 'TUI')}`,
				);
			}

			for (const {repo, spaceKeys} of targets) {
				const listed = deps.identities(repo).list();
				await deps
					.restoredSpaces(repo)
					.mark(
						keysToBringBack(
							spaceKeys,
							listed.kind === 'identities' ? listed.identities : [],
							await deps.agents(repo),
						),
					);
			}

			let selfBlock: {sessionId: string; blockId: string} | null = null;
			for (const target of targets) {
				for (const blockId of target.spaceBlockIds) {
					// The old rail's resume mirror is still running: a block that
					// closes with its metadata left reads as a shell that exited,
					// and its records and stored split would go with it. The block
					// this runs in closes last, and with its metadata left the next
					// TUI would take its space as running.
					await deleteBlockMeta(place, client, blockId);
					if (place.blockId === blockId) {
						selfBlock = {sessionId: target.sessionId, blockId};
						continue;
					}

					await closeBlock(target.sessionId, blockId, client);
				}
			}

			const failures: string[] = [];
			for (const target of runningTuis) {
				const res = await restartOneRepoRail(
					target.repo,
					target.sessionId,
					deps,
					{waitForReady: selfBlock === null},
				);
				if (res.kind === 'failed') {
					failures.push(`${target.label}: ${res.reason}`);
				}
			}

			if (selfBlock)
				await closeBlock(selfBlock.sessionId, selfBlock.blockId, client);

			return failures.length > 0
				? {kind: 'failed', reason: failures.join('; ')}
				: {kind: 'restarted'};
		},

		async panes() {
			const sessionsRes = await listSessions(client);
			if (!sessionsRes.ok) {
				return {kind: 'failed', reason: describeFailure(sessionsRes.failure)};
			}

			const pappaSessions = sessionsRes.value.filter(s =>
				s.label.startsWith(DEDICATED_PREFIX),
			);
			const rows: string[][] = [];

			for (const session of pappaSessions) {
				const viewRes = await client.call<RexSessionView>(
					'session.view',
					undefined,
					{sessionId: session.session_id},
				);
				if (!viewRes.ok) continue;

				const placed = rexArray<RexViewWindow>(viewRes.value.windows).flatMap(
					win => blocksInWindow(win),
				);
				const procs = await Promise.all(
					placed.map(async block => ({
						block,
						proc: await readBlockProcess(
							session.session_id,
							block.block_id,
							client,
						),
					})),
				);

				for (const {block, proc} of procs) {
					const running = proc.ok
						? (proc.value.foreground?.name ?? proc.value.child?.name ?? '')
						: '';
					const startedAs = proc.ok ? (proc.value.child?.argv0 ?? '') : '';
					rows.push([
						session.label || dedicatedSessionLabel('unknown'),
						block.block_id,
						block.label ?? '',
						running,
						startedAs,
					]);
				}
			}

			return {
				kind: 'rows',
				text: [['SESSION', 'PANE', 'TITLE', 'RUNNING', 'STARTED AS'], ...rows]
					.map(row => row.join('\t'))
					.join('\n'),
			};
		},

		async focusLog(seconds, out): Promise<HostOutcome> {
			const durationMs = Math.max(0, seconds * 1000);
			const state: {
				failure: Failed | null;
				inFlight: Promise<void> | null;
				finished: boolean;
			} = {
				failure: null,
				inFlight: null,
				finished: false,
			};
			let previous: string | null = null;
			let stream: RexEventStream | undefined;
			let currentStreamId = 0;
			let reconnects = 0;
			let closing = false;
			let dirty = false;
			let resolveEarly: ((outcome: Failed) => void) | undefined;

			const earlyOutcome = new Promise<Failed>(resolve => {
				resolveEarly = resolve;
			});

			const fail = (reason: string) => {
				if (state.finished) return;
				state.finished = true;
				const failure: Failed = {kind: 'failed', reason};
				state.failure = failure;
				resolveEarly?.(failure);
			};

			const takeSnapshot = async (): Promise<void> => {
				const sessionsRes = await listSessions(client);
				if (!sessionsRes.ok) {
					fail(describeFailure(sessionsRes.failure));
					return;
				}

				const pappaSessions = sessionsRes.value.filter(s =>
					s.label.startsWith(DEDICATED_PREFIX),
				);
				const activeParts: string[] = [];
				const clientParts: string[] = [];

				for (const session of pappaSessions) {
					const [viewRes, clientsRes] = await Promise.all([
						client.call<RexSessionView>('session.view', undefined, {
							sessionId: session.session_id,
						}),
						client.call<RexSessionClientsResponse>(
							'session.list_clients',
							undefined,
							{sessionId: session.session_id},
						),
					]);
					if (!viewRes.ok) continue;

					for (const win of rexArray<RexViewWindow>(viewRes.value.windows)) {
						if (win.focused_block_id) {
							activeParts.push(`${session.label}:${win.focused_block_id}`);
						}
					}

					const clientCount = clientsRes.ok
						? rexArray<RexSessionClient>(clientsRes.value.clients).filter(
								c => c.connection_state !== 'lost',
							).length
						: rexArray<unknown>(
								(viewRes.value as {clients?: unknown[]}).clients,
							).length;
					if (clientCount > 0) {
						clientParts.push(`${session.label}:${clientCount}`);
					}
				}

				if (state.finished) return;
				const line = `${activeParts.join(' ')} | ${clientParts.join(' ')}`;
				if (line !== previous) {
					out(`${deps.now().toISOString().slice(11, 23)} ${line}`);
					previous = line;
				}
			};

			const scheduleRefresh = () => {
				if (closing || state.finished) return;
				if (state.inFlight) {
					dirty = true;
					return;
				}

				state.inFlight = (async () => {
					try {
						for (;;) {
							dirty = false;
							await takeSnapshot();
							if (!dirty || state.finished) break;
						}
					} finally {
						state.inFlight = null;
					}
				})();
			};

			const openStream = () => {
				const streamId = ++currentStreamId;
				const opened = client.streamEvents(
					{},
					{
						onEvent(event) {
							if (closing || state.finished || streamId !== currentStreamId) {
								return;
							}

							if (shouldRefreshOnEvent(event)) {
								scheduleRefresh();
							}
						},
						onEnd(reason) {
							if (closing || state.finished || streamId !== currentStreamId) {
								return;
							}

							stream = undefined;
							if (reconnects < 1) {
								reconnects++;
								openStream();
								scheduleRefresh();
								return;
							}

							fail(`Rex event stream ended: ${reason}`);
						},
					},
				);
				if (streamId === currentStreamId) {
					stream = opened;
				} else {
					opened.close();
				}
			};

			const deadlineMs = deps.now().getTime() + durationMs;

			try {
				openStream();
				scheduleRefresh();
				if (state.inFlight) {
					await state.inFlight;
				}

				if (state.failure) {
					return state.failure;
				}

				const remainingMs = Math.max(0, deadlineMs - deps.now().getTime());
				const outcome = await Promise.race<HostOutcome>([
					earlyOutcome,
					deps.sleep(remainingMs).then((): HostOutcome => ({kind: 'done'})),
				]);
				if (outcome.kind === 'failed') {
					return outcome;
				}

				return state.failure ?? {kind: 'done'};
			} finally {
				closing = true;
				state.finished = true;
				stream?.close();
				stream = undefined;
			}
		},
	};
}
