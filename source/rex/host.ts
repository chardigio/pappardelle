// The `rex` layout host and session.
//
// Keeps every repo in its own dedicated Rex session labeled `pappardelle-<repo>`.
// Shows spaces by swapping detached space blocks in place beside the rail
// (`session.move_block` + `session.detach_block`) so the rail never resizes or
// loses focus on space switches. Dialogs open in native Rex floating layers
// (`session.new_layer`), and the rail skips its own box borders because Rex
// draws borders natively.
//
// Supports adjustable `companion width` (`session.resize_pane`), window resize
// reconciliation (including stacked <-> side-by-side rebuilds), user border
// drag detection, and the full companion grid + side-split layout.
//
// The rail border is the user's once the rail is laid out: Pappardelle sets it
// only when it splits the rail off a lone rail, and never moves it after that
// (STA-3379).

import {ensuredRunning} from '../agent-launch.ts';
import type {
	CompanionListing,
	HostOutcome,
	LayoutHost,
	LayoutSession,
	ReconcileOutcome,
	RelaunchOutcome,
	ShowOutcome,
	ShowRequest,
	SpaceRef,
	SyncOutcome,
	TerminalRuntime,
	TuiLaunch,
	ViewerOutcome,
} from '../backend-port.ts';
import {DEFAULT_SPLIT} from '../companion-splits.ts';
import {
	DEFAULT_GEOMETRY,
	type Geometry,
	type LayoutInputs,
	type PlannedLayout,
} from '../layout-plan.ts';
import {createLogger} from '../logger.ts';
import {startupTrace} from '../startup-trace.ts';
import {isTuiDead, type TuiMarkerDao} from '../tui-marker.ts';
import {
	deleteBlockMeta,
	readBlockMetaMap,
	resolveBlockMeta,
	setBlockMeta,
} from './block-meta.ts';
import {
	blockOwnsRepo,
	closeBlock,
	listBlocks,
	listSessionClients,
	readBlockProcess,
	placeSessionId,
	readBlockSize,
	resolveRepoSession,
	REX_TERMINAL_FLAVOR,
	type RexPlace,
} from './blocks.ts';
import {
	isRealRexClient,
	rexArray,
	type RexClient,
	type RexEvent,
	type RexEventStream,
} from './client.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	succeeded,
	type RexFailure,
	type RexResult,
} from './failure.ts';
import {
	blocksInWindow,
	boundingCells,
	clampRatio,
	companionSplitOperations,
	findSeparatingSplit,
	findSeparatingSplitAnyOrder,
	findWindowOfBlock,
	isUnownedPlaceholderSize,
	layoutLeaves,
	measureDraggedCompanionCols,
	measureWindowGeometryFromBlocks,
	planRatios,
	planRexLayout,
	tiledLayer,
	type RexLayoutNode,
	type RexRect,
	type RexSessionView,
	type RexViewBlock,
	type RexViewLayer,
	type RexViewWindow,
	type WantedCompanionSplit,
} from './layout-tree.ts';
import {rexPopupHost, type RexLayerEventSubscriber} from './popup.ts';
import {railBlock, rexWindowTitle} from './rail-block.ts';
import {serverStartedAtMs} from './resume.ts';
import {
	closeRestoredShell,
	closeRestoredShells,
	lookupSpaceBlock,
	type SpaceBlockEntry,
} from './sessions.ts';
import {REX_RESUBSCRIBE_MS} from './report-watch.ts';
import {bindRexSessionKeys, bindRexSousChefKey} from './sous-chef-key.ts';

const log = createLogger('rex-host');

/** What the phone app calls itself in Rex's client list. It shows one pane at a time. */
const SINGLE_PANE_APP = 'rexling';
const RATIO_EPSILON = 0.015;
const DEDICATED_SESSION_PREFIX = 'pappardelle-';
const FLOATING_SPACE_BOUNDS: RexRect = [0.2, 0.11, 0.6, 0.78];
const FLOATING_HIDE_HINT = ' · ⇧⌥S to hide';

function layerBlockIds(layer: RexViewLayer | null | undefined): string[] {
	if (!layer) return [];
	const ids = new Set<string>();
	for (const block of rexArray<RexViewBlock>(layer.blocks)) {
		ids.add(block.block_id);
	}

	for (const leaf of layoutLeaves(layer.layout)) {
		ids.add(leaf.blockId);
	}

	return [...ids];
}

function floatingLayerBlockIds(window: RexViewWindow): Set<string> {
	const ids = new Set<string>();
	for (const layer of rexArray<RexViewLayer>(window.layers)) {
		if (layer.kind !== 'floating') continue;
		for (const id of layerBlockIds(layer)) ids.add(id);
	}

	return ids;
}

function tiledLayerBlockIds(window: RexViewWindow): Set<string> {
	return new Set(layerBlockIds(tiledLayer(window)));
}

function repoFromSessionLabel(label: string | undefined): string {
	if (!label) return 'pappardelle';
	return label.startsWith(DEDICATED_SESSION_PREFIX)
		? label.slice(DEDICATED_SESSION_PREFIX.length) || 'pappardelle'
		: label;
}

function noCompanionMessage(key: string): string {
	return `${key} has no companion running\n\ne in the rail shows why`;
}

function railDimensions(): {rows: number; cols: number} {
	return {
		rows: process.stdout.rows ?? DEFAULT_GEOMETRY.rows,
		cols: process.stdout.columns ?? DEFAULT_GEOMETRY.cols,
	};
}

export type RexHostDeps = {
	place: RexPlace;
	runtime: TerminalRuntime;
	client: RexClient;
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	/** The state database, for the commands the session's keys run. */
	stateDb: string;
	/** Called when entering a dedicated session without Remote Control focus. */
	print?: (line: string) => void;
	/** Writes to the terminal this process runs in. */
	write?: (sequence: string) => void;
	/** How long the rail waits to follow its session again after the event stream ends. */
	resubscribeMs?: number;
};

type EnsuredSpace =
	| {kind: 'ready'; companion: boolean; title: string}
	| {kind: 'not-ready'; outcome: Exclude<ShowOutcome, {kind: 'shown'}>};

async function ensureRexSpace(
	space: SpaceRef,
	request: ShowRequest,
	runtime: TerminalRuntime,
): Promise<EnsuredSpace> {
	const {signal} = request;
	if (signal?.aborted) return {kind: 'not-ready', outcome: {kind: 'cancelled'}};
	const start = await request.start();
	if (signal?.aborted) return {kind: 'not-ready', outcome: {kind: 'cancelled'}};
	const [agent, companion] = await Promise.all([
		runtime.ensureAgent(space, start.agent, signal),
		start.companion
			? runtime.ensureCompanion(space, start.companion, signal)
			: Promise.resolve(null),
	]);
	if (signal?.aborted) return {kind: 'not-ready', outcome: {kind: 'cancelled'}};
	if (agent.kind === 'failed' || agent.kind === 'unavailable') {
		return {kind: 'not-ready', outcome: agent};
	}

	if (!ensuredRunning(agent)) {
		return {
			kind: 'not-ready',
			outcome: {kind: 'failed', reason: `${space.key} has no agent running`},
		};
	}

	await request.started?.();
	return {
		kind: 'ready',
		companion: companion !== null && ensuredRunning(companion),
		title: start.title(),
	};
}

/** Try to focus `sessionId` in the single connected Rex app client, if Remote Control allows it. */
async function trySelectSessionInApp(
	sessionId: string,
	client: RexClient,
): Promise<boolean> {
	const listed = await client.call<{
		clients?: Array<{
			client_id: string;
			info?: {kind?: string};
		}>;
	}>('client.list');
	if (!listed.ok) return false;
	const apps = rexArray<{client_id: string; info?: {kind?: string}}>(
		listed.value.clients,
	).filter(c => c.info?.kind === 'app');
	if (apps.length !== 1) return false;
	const performed = await client.call('client.perform', {
		client_id: apps[0]!.client_id,
		action: 'session.select',
		args: {session_id: sessionId},
	});
	return performed.ok;
}

/**
 * A Rex server that restarts brings the rail's block back running a shell,
 * which would stay beside the rail this launch opens.
 */
async function closeRestoredRails(
	sessionId: string,
	railLabel: string,
	client: RexClient,
): Promise<void> {
	const [started, blocks] = await Promise.all([
		serverStartedAtMs(client),
		listBlocks(sessionId, client),
	]);
	if (!started.ok || !blocks.ok) return;
	for (const block of blocks.value)
		if (block.label === railLabel)
			await closeRestoredShell(
				sessionId,
				block.block_id,
				started.value,
				client,
			);
}

async function enterDedicatedSession(
	launch: TuiLaunch,
	deps: RexHostDeps,
): Promise<
	| {kind: 'inside'}
	| {kind: 'delegated'; exitCode: number}
	| {kind: 'refused'; message: string}
> {
	const {place, client, tuiMarker} = deps;
	const resolved = await resolveRepoSession(launch.repo, place, client, {
		create: true,
	});
	if (!resolved.ok) {
		return {
			kind: 'refused',
			message: `Error: could not reach Rex to open ${launch.repo}: ${describeFailure(resolved.failure)}`,
		};
	}

	if (resolved.value.kind !== 'session') {
		const why =
			resolved.value.kind === 'locked-out' ? `: ${resolved.value.reason}` : '';
		return {
			kind: 'refused',
			message: `Error: could not create a Rex session for ${launch.repo}${why}.`,
		};
	}

	const {sessionId, label} = resolved.value;
	const own = await placeSessionId(place, client);
	if (own.ok && own.value === sessionId) {
		return {kind: 'inside'};
	}

	// Check whether a live rail already runs in this dedicated session.
	let hasLiveRail = false;
	if (!isTuiDead(tuiMarker)) {
		const marker = tuiMarker.read();
		if (marker?.paneId) {
			const view = await client.call<RexSessionView>(
				'session.view',
				undefined,
				{
					sessionId,
				},
			);
			if (view.ok && findWindowOfBlock(view.value, marker.paneId)) {
				hasLiveRail = true;
			}
		}
	}

	if (!hasLiveRail) {
		await closeRestoredRails(sessionId, rexWindowTitle(launch.repo), client);
		const windowTitle = rexWindowTitle(launch.repo);
		const created = await client.call(
			'session.new_window',
			{
				window_label: windowTitle,
				layout: {
					block: railBlock({
						title: windowTitle,
						cwd: launch.cwd,
						command: launch.command,
						server: place.server,
					}),
				},
			},
			{sessionId},
		);
		if (!created.ok) {
			return {
				kind: 'refused',
				message: `Error: could not start Pappardelle in Rex session ${label}: ${describeFailure(created.failure)}`,
			};
		}
	}

	const selected = await trySelectSessionInApp(sessionId, client);
	if (!selected) {
		const print = deps.print ?? (line => process.stdout.write(`${line}\n`));
		print(
			`Pappardelle is running in Rex session "${label}" — switch to it in Rex.`,
		);
	}

	return {kind: 'delegated', exitCode: 0};
}

export function rexLayoutHost(deps: RexHostDeps): LayoutHost {
	const {place, client} = deps;

	return {
		async enter(launch) {
			const entered = launch.laidOut
				? await enterDedicatedSession(launch, deps)
				: ({kind: 'inside'} as const);
			// This process is the rail, so Rex starts it again after a restart.
			if (entered.kind === 'inside' && launch.resumeReport) {
				const write =
					deps.write ?? (sequence => process.stdout.write(sequence));
				write(launch.resumeReport);
			}

			return entered;
		},

		async setup(inputs) {
			const done = startupTrace.current?.begin('layout-setup');
			const own = await placeSessionId(place, client);
			if (!own.ok || !own.value || !place.blockId) {
				done?.('failed');
				return {
					kind: 'standalone',
					reason: own.ok
						? 'Not in a Rex block (REX_BLOCK not set)'
						: `Could not find this Rex block's session: ${describeFailure(own.failure)}`,
				};
			}

			const sessionId = own.value;
			const railBlockId = place.blockId;

			const view = await client.call<RexSessionView>(
				'session.view',
				undefined,
				{
					sessionId,
				},
			);
			if (!view.ok) {
				const reason = `Failed to inspect Rex session: ${describeFailure(view.failure)}`;
				done?.('failed');
				return outcomeOf(view.failure).kind === 'unavailable'
					? {kind: 'unavailable', reason}
					: {kind: 'standalone', reason};
			}

			const window = findWindowOfBlock(view.value, railBlockId);
			if (!window) {
				done?.('failed');
				return {
					kind: 'standalone',
					reason: `Rex block ${railBlockId} is not in a window`,
				};
			}

			// Clean up any Pappardelle blocks left in the rail's window from an
			// earlier run: detach space blocks (keeping their programs alive) and
			// close stale message blocks.
			const metaMap = await readBlockMetaMap(place, client);
			// Measure the window from existing settled leaves before detaching
			// them: right after detach, the restarted rail block still reports
			// its narrow pre-detach PTY width until the Rex GUI resizes it.
			const preDetachLayout = tiledLayer(window)?.layout;
			const preDetachLeaves = layoutLeaves(preDetachLayout);
			let preDetachGeometry: Geometry | undefined;
			if (preDetachLeaves.length > 1) {
				const preSizes = new Map<string, MeasuredBlockSize>();
				const measured = await Promise.all(
					preDetachLeaves.map(async leaf => ({
						id: leaf.blockId,
						res: await readBlockSize(sessionId, leaf.blockId, client),
					})),
				);
				for (const {id, res} of measured) {
					if (res.ok && res.value.columns > 0 && res.value.rows > 0) {
						preSizes.set(id, {
							columns: res.value.columns,
							rows: res.value.rows,
							owner: res.value.owner,
						});
					}
				}

				if (preSizes.size > 0) {
					const preMeasured = measureWindowGeometryFromBlocks(
						preDetachLayout,
						preSizes,
						railBlockId,
					);
					if (preMeasured.hasMeasuredLeaf) {
						preDetachGeometry = preMeasured.geometry;
					}
				}
			}

			for (const block of blocksInWindow(window)) {
				if (block.block_id === railBlockId) continue;
				const parsed = resolveBlockMeta(
					{block_id: block.block_id, label: block.label ?? ''},
					metaMap,
				);
				if (!parsed) continue;
				if (parsed.kind === 'message') {
					await closeBlock(sessionId, block.block_id, client);
					await deleteBlockMeta(place, client, block.block_id);
				} else {
					const detached = await client.call(
						'session.detach_block',
						{block_id: block.block_id},
						{sessionId},
					);
					if (!detached.ok && !isAbsent(detached.failure)) {
						log.warn(
							`Could not detach stale Rex block ${block.block_id}: ${describeFailure(detached.failure)}`,
						);
					}
				}
			}

			const windowTitle = rexWindowTitle(
				repoFromSessionLabel(view.value.label),
			);
			const [renamedWindow, renamedRail] = await Promise.all([
				client.call(
					'session.set_window_label',
					{window_id: window.window_id, label: windowTitle},
					{sessionId},
				),
				client.call(
					'session.set_block_label',
					{block_id: railBlockId, label: windowTitle},
					{sessionId},
				),
			]);
			if (!renamedWindow.ok) {
				log.warn(
					`Could not label Rex window: ${describeFailure(renamedWindow.failure)}`,
				);
			}

			if (!renamedRail.ok) {
				log.warn(
					`Could not label Rex rail block: ${describeFailure(renamedRail.failure)}`,
				);
			}

			const [freshView, initialRailSize] = await Promise.all([
				client.call<RexSessionView>('session.view', undefined, {sessionId}),
				readBlockSize(sessionId, railBlockId, client),
			]);
			// A rail block Pappardelle just made, for a new session or a restart,
			// starts at Rex's 80x24 default with `owner: null` until the Rex GUI
			// selects and sizes it. Wait briefly for the real window size so we
			// don't start stacked at 80x24.
			let railSize = initialRailSize;
			if (
				isRealRexClient(client) &&
				railSize.ok &&
				railSize.value.owner === null
			) {
				const deadline = Date.now() + 600;
				while (Date.now() < deadline) {
					await Bun.sleep(25);
					const polled = await readBlockSize(sessionId, railBlockId, client);
					if (!polled.ok) break;
					railSize = polled;
					if (polled.value.owner !== null) break;
				}
			}

			const activeWindow = freshView.ok
				? findWindowOfBlock(freshView.value, railBlockId)
				: window;
			const activeLayout = activeWindow
				? tiledLayer(activeWindow)?.layout
				: null;
			const otherLeafIds = layoutLeaves(activeLayout)
				.map(leaf => leaf.blockId)
				.filter(id => id !== railBlockId);
			const initialSizes = new Map<string, MeasuredBlockSize>();
			if (
				railSize.ok &&
				railSize.value.columns > 0 &&
				railSize.value.rows > 0
			) {
				initialSizes.set(railBlockId, {
					columns: railSize.value.columns,
					rows: railSize.value.rows,
					owner: railSize.value.owner,
				});
			}

			if (otherLeafIds.length > 0) {
				const otherSizes = await Promise.all(
					otherLeafIds.map(async id => ({
						id,
						res: await readBlockSize(sessionId, id, client),
					})),
				);
				for (const {id, res} of otherSizes) {
					if (res.ok && res.value.columns > 0 && res.value.rows > 0) {
						initialSizes.set(id, {
							columns: res.value.columns,
							rows: res.value.rows,
							owner: res.value.owner,
						});
					}
				}
			}

			const measuredPostDetach = measureWindowGeometryFromBlocks(
				activeLayout,
				initialSizes,
				railBlockId,
				preDetachGeometry,
			);
			// If the rail is now alone in the window but still reports its narrow
			// pre-detach PTY size, keep the pre-detach window geometry.
			const geometry =
				preDetachGeometry &&
				otherLeafIds.length === 0 &&
				measuredPostDetach.geometry.cols < preDetachGeometry.cols * 0.75
					? preDetachGeometry
					: measuredPostDetach.geometry;
			const initialGeometryMeasured =
				Boolean(preDetachGeometry) || measuredPostDetach.hasMeasuredLeaf;
			const initialPlan = planRexLayout(geometry, inputs);
			const initialRevision = freshView.ok
				? freshView.value.revision
				: view.value.revision;

			const session = rexLayoutSession({
				sessionId,
				windowId: window.window_id,
				railBlockId,
				railTitle: windowTitle,
				initialPlan,
				initialGeometry: geometry,
				initialGeometryMeasured,
				initialRevision,
				place: {...place, sessionId},
				runtime: deps.runtime,
				client,
				stateDb: deps.stateDb,
				resubscribeMs: deps.resubscribeMs ?? REX_RESUBSCRIBE_MS,
			});

			done?.();
			log.info(
				`Rex window ${window.window_id}: ${initialPlan.stacked ? 'stacked' : 'side by side'}, rail ${railBlockId}`,
			);
			return {kind: 'ready', layout: session};
		},

		popupAvailable() {
			return true;
		},

		promptInPopup: true,
		nativeBorders: true,

		// No tmux sits between the rail and Rex.
		statusReportDepth() {
			return 0;
		},

		// Its panes are sized by the terminal's own drags, which it does not override.
		dropDraggedWidths() {},

		companionWidth: {kind: 'adjustable'},
	};
}

type PlacedSplit = {name: string; blockId: string};

type LayerWatcher = {
	layerId: string;
	blockId: string | null;
	onClose: () => void;
	onViewChanged?: () => void;
};

/** List all Pappardelle-owned blocks for `repo` in the known `sessionId`. */
async function listSessionRepoBlocks(
	sessionId: string,
	repo: string,
	place: RexPlace,
	client: RexClient,
): Promise<RexResult<SpaceBlockEntry[]>> {
	const blocks = await listBlocks(sessionId, client);
	if (!blocks.ok) return blocks;
	const metaMap = await readBlockMetaMap(place, client);
	const entries: SpaceBlockEntry[] = [];
	for (const block of blocks.value) {
		const parsed = resolveBlockMeta(block, metaMap);
		if (blockOwnsRepo(parsed, repo)) entries.push({block, parsed});
	}

	return succeeded(
		await closeRestoredShells(entries, sessionId, place, client),
	);
}

type MeasuredBlockSize = {
	columns: number;
	rows: number;
	owner?: string | null;
};

function railCellsMatchPlan(
	railSize: MeasuredBlockSize | null | undefined,
	plan: PlannedLayout,
): boolean {
	if (!railSize || isUnownedPlaceholderSize(railSize)) return false;
	return plan.stacked
		? railSize.rows === plan.listHeight
		: Math.abs(railSize.columns - plan.listWidth) <= 1;
}

/**
 * Whether `railSize` reflects the split's current ratio (within Rex pane
 * chrome tolerance) rather than a stale pre-split PTY size from before the
 * Rex GUI finished resizing the rail pane.
 */
function railSizeMatchesSplit(
	railSize: MeasuredBlockSize | null | undefined,
	currentRailRatio: number,
	geometry: Geometry,
	plan: PlannedLayout,
): boolean {
	if (!railSize || isUnownedPlaceholderSize(railSize)) return false;
	if (plan.stacked) {
		const expected = currentRailRatio * geometry.rows;
		return (
			Math.abs(railSize.rows - expected) <=
			Math.max(6, Math.round(geometry.rows * 0.15))
		);
	}

	const expected = currentRailRatio * geometry.cols;
	return (
		Math.abs(railSize.columns - expected) <=
		Math.max(10, Math.round(geometry.cols * 0.1))
	);
}

/** Whether the agent/companion border already sits where `plan` puts it. */
function companionRatioMatches(args: {
	layout: RexLayoutNode | null | undefined;
	agentSlot: string | null;
	companionSlot: string | null;
	plan: PlannedLayout;
}): boolean {
	const {layout, agentSlot, companionSlot, plan} = args;
	if (!agentSlot || !layout) return true;
	const ratios = planRatios(plan);
	if (
		!plan.stacked &&
		plan.hasCompanion &&
		companionSlot &&
		ratios.agentCompanionRatio !== null
	) {
		const compSplit = findSeparatingSplitAnyOrder(
			layout,
			'horizontal',
			agentSlot,
			companionSlot,
		);
		if (compSplit) {
			const expectedComp = compSplit.reversed
				? 1 - ratios.agentCompanionRatio
				: ratios.agentCompanionRatio;
			if (Math.abs(compSplit.split.ratio - expectedComp) > RATIO_EPSILON) {
				return false;
			}
		}
	}

	return true;
}

/**
 * The rail's share of the rail/agent split, or null when no split separates
 * the rail from `agentSlot`.
 */
function railShareOf(
	layout: RexLayoutNode | null | undefined,
	agentSlot: string | null,
	railBlockId: string,
	direction: 'horizontal' | 'vertical',
): number | null {
	if (!agentSlot) return null;
	const found = findSeparatingSplitAnyOrder(
		layout,
		direction,
		railBlockId,
		agentSlot,
	);
	if (!found) return null;
	return found.reversed ? 1 - found.split.ratio : found.split.ratio;
}

/**
 * `inputs` with the rail at `share` of the window, so the agent and companion
 * split what the user left them, and a stored companion width keeps its
 * columns beside a dragged rail.
 */
function withRailShare(
	inputs: LayoutInputs,
	share: number | null,
	geometry: Geometry,
): LayoutInputs {
	if (share === null) return inputs;
	return {
		...inputs,
		paneWidths: {
			...inputs.paneWidths,
			rail: Math.max(1, Math.round(share * geometry.cols)),
		},
	};
}

function rexLayoutSession(init: {
	sessionId: string;
	windowId: string;
	railBlockId: string;
	railTitle: string;
	initialPlan: PlannedLayout;
	initialGeometry: Geometry;
	initialGeometryMeasured: boolean;
	initialRevision: number;
	place: RexPlace;
	runtime: TerminalRuntime;
	client: RexClient;
	stateDb: string;
	resubscribeMs: number;
}): LayoutSession {
	const {
		sessionId,
		windowId,
		railBlockId,
		railTitle,
		place,
		runtime,
		client,
		stateDb,
	} = init;

	let plan = init.initialPlan;
	let geometry = init.initialGeometry;
	let geometryMeasured = init.initialGeometryMeasured;
	let lastRevision = init.initialRevision;
	// Suppresses external view-change inspections while Pappardelle itself is
	// mid-mutation so our own swap/detach/resize never triggers a relayout loop
	// or a false drag report across async awaits.
	let mutationDepth = 0;
	let mutationEpoch = 0;
	let sessionKeysTouched = false;
	let latestShowSeq = 0;

	let shownSpace: SpaceRef | null = null;
	let shownAgent: string | null = null;
	let shownCompanion: string | null = null;
	let shownSplits: PlacedSplit[] = [];
	let shownSplitShape: string | null = null;
	let shownGridColumns: number | undefined;
	let lastWantedSplits: WantedCompanionSplit[] = [];
	let lastAgentCompanionRatio: number | null = null;
	let lastAppliedLayoutKey: string | null = null;
	/**
	 * The rail's share of the rail/agent split as the window last showed it, or
	 * null before Pappardelle has seen the rail beside an agent. A rail split
	 * again (after a rebuild) opens at this share, and the plan sizes the agent
	 * and companion around it, so a dragged rail keeps its width for the
	 * session.
	 */
	let heldRailShare: number | null = null;
	/**
	 * The share Pappardelle wrote when it split the rail at the planned width,
	 * while it waits for Rex to report the rail's real cells. Rex pane chrome can
	 * leave the rail a few columns off the plan, and one correction fixes that.
	 * Null once the rail is settled, or once its border left this share, which
	 * only the user does.
	 */
	let settlingRailShare: number | null = null;

	const messages = new Map<'agent' | 'companion', string>();
	let messageSeq = 0;
	const layerWatchers = new Set<LayerWatcher>();
	const floatingPreviousFocus = new Map<string, string | null>();
	const floatingOriginalLabels = new Map<string, string>();

	const setBlockLabel = async (
		blockId: string,
		label: string,
	): Promise<void> => {
		const res = await client.call<{revision?: number}>(
			'session.set_block_label',
			{block_id: blockId, label},
			{sessionId},
		);
		recordRevision(res);
	};

	const restoreFloatingLabel = async (blockId: string): Promise<void> => {
		const original = floatingOriginalLabels.get(blockId);
		if (original === undefined) return;
		floatingOriginalLabels.delete(blockId);
		await setBlockLabel(blockId, original);
	};

	const recordRevision = (result: RexResult<{revision?: number}>) => {
		if (result.ok && typeof result.value.revision === 'number') {
			lastRevision = Math.max(lastRevision, result.value.revision);
		}
	};

	// Serializes top-level window layout operations (show placement, reconcile,
	// syncSplits, closeSplits, showMessage, close) so rapid space switches and
	// resize reconciles can never interleave `move_block` / `detach_block` calls.
	let layoutOpChain: Promise<void> = Promise.resolve();
	const enqueueLayoutOp = async <T>(fn: () => Promise<T>): Promise<T> => {
		const prev = layoutOpChain;
		let release!: () => void;
		layoutOpChain = new Promise<void>(resolve => {
			release = resolve;
		});
		await prev;
		try {
			return await fn();
		} finally {
			release();
		}
	};

	const withMutation = async <T>(fn: () => Promise<T>): Promise<T> => {
		mutationDepth++;
		mutationEpoch++;
		try {
			return await fn();
		} finally {
			mutationEpoch++;
			mutationDepth--;
		}
	};

	const fetchView = async (): Promise<
		RexResult<{view: RexSessionView; window: RexViewWindow | null}>
	> => {
		const view = await client.call<RexSessionView>('session.view', undefined, {
			sessionId,
		});
		if (!view.ok) return view;
		return succeeded({
			view: view.value,
			window: findWindowOfBlock(view.value, railBlockId),
		});
	};

	const detachBlock = async (blockId: string): Promise<RexResult<void>> => {
		const res = await client.call<{revision?: number}>(
			'session.detach_block',
			{block_id: blockId},
			{sessionId},
		);
		recordRevision(res);
		if (res.ok || isAbsent(res.failure)) return succeeded(undefined);
		return res;
	};

	const moveBlock = async (args: {
		blockId: string;
		anchorBlockId: string;
		direction: 'horizontal' | 'vertical';
		ratio: number;
	}): Promise<RexResult<void>> => {
		const res = await client.call<{revision?: number}>(
			'session.move_block',
			{
				block_id: args.blockId,
				anchor_block_id: args.anchorBlockId,
				direction: args.direction,
				side: 'after',
				ratio: args.ratio,
			},
			{sessionId},
		);
		recordRevision(res);
		return res.ok ? succeeded(undefined) : res;
	};

	const resizeBorder = async (args: {
		beforeBlockId: string;
		afterBlockId: string;
		direction: 'horizontal' | 'vertical';
		ratio: number;
	}): Promise<RexResult<void>> => {
		const res = await client.call<{revision?: number}>(
			'session.resize_pane',
			{
				direction: args.direction,
				before_block_id: args.beforeBlockId,
				after_block_id: args.afterBlockId,
				ratio: args.ratio,
			},
			{sessionId},
		);
		recordRevision(res);
		return res.ok ? succeeded(undefined) : res;
	};

	const dropMessages = async (
		roles: ReadonlyArray<'agent' | 'companion'>,
	): Promise<void> => {
		for (const role of roles) {
			const id = messages.get(role);
			if (!id) continue;
			messages.delete(role);
			// Detach before closing so Rex never flashes an exiting process pane
			// inside the visible window.
			await detachBlock(id);
			const closed = await closeBlock(sessionId, id, client);
			await deleteBlockMeta(place, client, id);
			if (closed.kind !== 'killed') {
				log.warn(`Could not close Rex message block ${id}: ${closed.reason}`);
			}
		}
	};

	const detachSplits = async (): Promise<RexResult<void>> => {
		const toDetach = [...shownSplits];
		shownSplits = [];
		shownSplitShape = null;
		shownGridColumns = undefined;
		lastWantedSplits = [];
		for (const split of toDetach) {
			const detached = await detachBlock(split.blockId);
			if (!detached.ok) return detached;
		}

		return succeeded(undefined);
	};

	const focusBlock = async (blockId: string): Promise<RexResult<void>> => {
		const res = await client.call<{revision?: number}>(
			'session.focus_block',
			{block_id: blockId},
			{sessionId},
		);
		recordRevision(res);
		return res.ok ? succeeded(undefined) : res;
	};

	const ensureRailFocus = async (): Promise<void> => {
		await focusBlock(railBlockId);
	};

	const detachFloatingSpaces = async (): Promise<HostOutcome> => {
		if (floatingPreviousFocus.size === 0) return {kind: 'done'};
		let firstError: HostOutcome = {kind: 'done'};
		for (const blockId of floatingPreviousFocus.keys()) {
			const d = await detachBlock(blockId);
			if (d.ok) {
				await restoreFloatingLabel(blockId);
				floatingPreviousFocus.delete(blockId);
			} else if (firstError.kind === 'done') {
				firstError = outcomeOf(d.failure);
			}
		}

		return firstError;
	};

	const createMessageBlock = async (
		role: 'agent' | 'companion',
		text: string,
	): Promise<RexResult<string>> => {
		const seq = ++messageSeq;
		const created = await client.call<{block_id?: string | null}>(
			'session.new_block',
			{
				flavor: REX_TERMINAL_FLAVOR,
				label: role,
				options: {
					shell: 'none',
					login: false,
					cwd: '/tmp',
					command: [
						'/bin/sh',
						'-c',
						'printf "%s\\n" "$1"; exec sleep 2147483647',
						'sh',
						text,
					],
				},
			},
			{sessionId},
		);
		const notCreated = (message: string): RexResult<string> => ({
			ok: false,
			failure: {
				kind: 'other',
				transport: null,
				call: 'session.new_block',
				message,
				hint: null,
			},
		});
		if (!created.ok) return created;
		if (!created.value.block_id)
			return notCreated('message block returned no block_id');

		const recorded = await setBlockMeta(place, client, created.value.block_id, {
			kind: 'message',
			railBlockId,
			role,
			seq,
		});
		if (recorded.kind === 'not-written') {
			// Unrecorded, a rail started later would leave it in its window.
			await closeBlock(sessionId, created.value.block_id, client);
			return notCreated(`message block not recorded: ${recorded.reason}`);
		}

		return succeeded(created.value.block_id);
	};

	/** Query sizes for all leaves in `layout` to measure total window geometry accurately. */
	const measureWindowGeometry = async (
		layout: RexLayoutNode | null | undefined,
	): Promise<{
		geometry: Geometry;
		railSize: MeasuredBlockSize | null;
		hasMeasuredLeaf: boolean;
	}> => {
		const leafIds = new Set(layoutLeaves(layout).map(leaf => leaf.blockId));
		leafIds.add(railBlockId);
		const ids = [...leafIds];
		const results = await Promise.all(
			ids.map(async id => ({
				id,
				res: await readBlockSize(sessionId, id, client),
			})),
		);
		const sizes = new Map<string, MeasuredBlockSize>();
		for (const {id, res} of results) {
			if (res.ok && res.value.columns > 0 && res.value.rows > 0) {
				sizes.set(id, {
					columns: res.value.columns,
					rows: res.value.rows,
					owner: res.value.owner,
				});
			}
		}

		const measured = measureWindowGeometryFromBlocks(
			layout,
			sizes,
			railBlockId,
			geometryMeasured ? geometry : undefined,
		);
		return {
			geometry: measured.geometry,
			railSize: sizes.get(railBlockId) ?? null,
			hasMeasuredLeaf: measured.hasMeasuredLeaf,
		};
	};

	const fetchLayout = async (): Promise<RexLayoutNode | null | undefined> => {
		const viewRes = await fetchView();
		return viewRes.ok && viewRes.value.window
			? tiledLayer(viewRes.value.window)?.layout
			: null;
	};

	/** Move the rail/agent border so the rail takes `share` of the split. */
	const resizeRail = async (
		layout: RexLayoutNode | null | undefined,
		agentSlot: string,
		share: number,
	): Promise<RexResult<void>> => {
		const {direction} = planRatios(plan);
		const railSplit = findSeparatingSplitAnyOrder(
			layout,
			direction,
			railBlockId,
			agentSlot,
		);
		if (!railSplit) return succeeded(undefined);
		const resized = await resizeBorder({
			beforeBlockId: railSplit.reversed ? agentSlot : railBlockId,
			afterBlockId: railSplit.reversed ? railBlockId : agentSlot,
			direction,
			ratio: railSplit.reversed ? 1 - share : share,
		});
		return !resized.ok && !isAbsent(resized.failure)
			? resized
			: succeeded(undefined);
	};

	/**
	 * Size the rail Pappardelle just split off a lone rail: at the share the
	 * user last left it, or at the planned share, which then waits for one
	 * chrome correction in `reconcile`.
	 */
	const sizeNewRail = async (agentSlot: string): Promise<RexResult<void>> => {
		const share = heldRailShare ?? planRatios(plan).railRatio;
		const resized = await resizeRail(await fetchLayout(), agentSlot, share);
		if (resized.ok && heldRailShare === null) settlingRailShare = share;
		return resized;
	};

	/**
	 * Apply the agent/companion border ratio for `plan`. The rail border is not
	 * touched here: see `sizeNewRail`.
	 */
	const applyCompanionRatio = async (
		knownLayout?: RexLayoutNode | null,
	): Promise<RexResult<void>> => {
		const ratios = planRatios(plan);
		const agentSlot = shownAgent ?? messages.get('agent') ?? null;
		const companionSlot = shownCompanion ?? messages.get('companion') ?? null;
		if (!agentSlot) {
			lastAgentCompanionRatio = null;
			return succeeded(undefined);
		}

		if (
			!plan.stacked &&
			plan.hasCompanion &&
			companionSlot &&
			ratios.agentCompanionRatio !== null
		) {
			const activeLayout =
				knownLayout === undefined ? await fetchLayout() : knownLayout;
			const compSplit = findSeparatingSplitAnyOrder(
				activeLayout,
				'horizontal',
				agentSlot,
				companionSlot,
			);
			if (compSplit) {
				const targetRatio = compSplit.reversed
					? 1 - ratios.agentCompanionRatio
					: ratios.agentCompanionRatio;
				const resizedComp = await resizeBorder({
					beforeBlockId: compSplit.reversed ? companionSlot : agentSlot,
					afterBlockId: compSplit.reversed ? agentSlot : companionSlot,
					direction: 'horizontal',
					ratio: targetRatio,
				});
				if (!resizedComp.ok && !isAbsent(resizedComp.failure)) {
					return resizedComp;
				}

				lastAgentCompanionRatio = resizedComp.ok
					? ratios.agentCompanionRatio
					: null;
			} else {
				lastAgentCompanionRatio = null;
			}
		} else {
			lastAgentCompanionRatio = null;
		}

		return succeeded(undefined);
	};

	/**
	 * Correct the rail Pappardelle split at the planned width once Rex reports
	 * its real cells, and stop: after this the rail border is the user's.
	 * Resolves true when it moved the border. A rail size that does not fit the
	 * split is a stale PTY size from before the split, so it waits for the next
	 * reconcile.
	 */
	const settleRail = async (
		layout: RexLayoutNode | null | undefined,
		agentSlot: string,
		railSize: MeasuredBlockSize,
		next: PlannedLayout,
	): Promise<RexResult<boolean>> => {
		const share = settlingRailShare;
		if (share === null) return succeeded(false);
		if (railCellsMatchPlan(railSize, next)) {
			settlingRailShare = null;
			heldRailShare = share;
			return succeeded(false);
		}

		if (!railSizeMatchesSplit(railSize, share, geometry, next)) {
			return succeeded(false);
		}

		const delta = next.stacked
			? (next.listHeight - railSize.rows) / Math.max(1, geometry.rows)
			: (next.listWidth - railSize.columns) / Math.max(1, geometry.cols);
		const corrected = clampRatio(share + delta);
		const resized = await resizeRail(layout, agentSlot, corrected);
		if (!resized.ok) return resized;
		settlingRailShare = null;
		heldRailShare = corrected;
		return succeeded(true);
	};

	/** Measure the companion column's cell area from `session.view`, falling back to `plan`. */
	const measureCompanionArea = async (): Promise<{
		width: number;
		height: number;
	}> => {
		const viewRes = await fetchView();
		if (viewRes.ok && viewRes.value.window) {
			const layout = tiledLayer(viewRes.value.window)?.layout;
			const measured = await measureWindowGeometry(layout);
			geometry = measured.geometry;
			if (measured.hasMeasuredLeaf) geometryMeasured = true;
			const groupIds = [
				...(shownCompanion ? [shownCompanion] : []),
				...shownSplits.map(split => split.blockId),
			];
			const area = boundingCells(layout, groupIds, geometry);
			if (area) return area;
		}

		return {
			width:
				!plan.stacked && plan.companionWidth !== null
					? plan.companionWidth
					: Math.max(10, Math.floor(geometry.cols / 3)),
			height: geometry.rows,
		};
	};

	const replaceSplits = async (
		ops: ReturnType<typeof companionSplitOperations>,
		wanted: WantedCompanionSplit[],
		shape: string | null,
	): Promise<RexResult<void>> => {
		const detached = await detachSplits();
		if (!detached.ok) return detached;
		for (const move of ops.moves) {
			const moved = await moveBlock(move);
			if (!moved.ok) return moved;
		}

		const movedIds = new Set(ops.moves.map(move => move.blockId));
		shownSplits = wanted
			.filter(item => movedIds.has(item.blockId))
			.map(item => ({name: item.name, blockId: item.blockId}));
		shownSplitShape = shape;
		shownGridColumns = ops.plan.grid[0]?.widths.length;
		lastWantedSplits = wanted;
		return succeeded(undefined);
	};

	/** Place or resize `space`'s companion splits beside `shownCompanion`. */
	const placeSplits = async (
		space: SpaceRef,
		listing: CompanionListing,
		knownEntries?: SpaceBlockEntry[],
	): Promise<RexResult<'applied' | 'no-pane'>> =>
		withMutation(async () => {
			if (
				listing.kind !== 'panes' ||
				!plan.hasCompanion ||
				!shownCompanion ||
				shownSpace?.key !== space.key ||
				shownSpace.repo !== space.repo
			) {
				const detached = await detachSplits();
				return detached.ok ? succeeded('no-pane') : detached;
			}

			let entries = knownEntries;
			if (!entries) {
				const repoBlocks = await listSessionRepoBlocks(
					sessionId,
					space.repo,
					place,
					client,
				);
				if (!repoBlocks.ok) return repoBlocks;
				entries = repoBlocks.value;
			}

			const blocksBySplitName = new Map<string, string>();
			for (const entry of entries) {
				if (entry.parsed.kind === 'split' && entry.parsed.key === space.key) {
					blocksBySplitName.set(entry.parsed.name, entry.block.block_id);
				}
			}

			const wanted: WantedCompanionSplit[] = [];
			for (const pane of listing.panes) {
				if (pane.split === null) continue;
				const blockId = blocksBySplitName.get(pane.name);
				if (!blockId) continue;
				wanted.push({
					name: pane.name,
					blockId,
					split: pane.split ?? DEFAULT_SPLIT,
					size: pane.size,
				});
			}

			const shape = JSON.stringify(
				wanted.map(item => [item.name, item.split, item.size, item.blockId]),
			);
			if (wanted.length === 0 && shownSplits.length === 0) {
				shownSplitShape = shape;
				return succeeded('applied');
			}

			const viewRes = await fetchView();
			const layout =
				viewRes.ok && viewRes.value.window
					? tiledLayer(viewRes.value.window)?.layout
					: null;
			const windowBlockIds = new Set(
				viewRes.ok && viewRes.value.window
					? blocksInWindow(viewRes.value.window).map(b => b.block_id)
					: [],
			);
			const samePlaced =
				shape === shownSplitShape &&
				shownSplits.every(split => windowBlockIds.has(split.blockId));

			if (samePlaced) {
				if (wanted.length === 0) return succeeded('applied');
				const area = await measureCompanionArea();
				const ops = companionSplitOperations(shownCompanion, wanted, area);
				const gridCols = ops.plan.grid[0]?.widths.length;
				const canResizeInPlace =
					gridCols === shownGridColumns &&
					ops.moves.length === shownSplits.length &&
					ops.resizes.every(
						resize =>
							findSeparatingSplit(
								layout,
								resize.direction,
								resize.beforeBlockId,
								resize.afterBlockId,
							) !== null,
					);
				if (canResizeInPlace) {
					for (const resize of ops.resizes) {
						const resized = await resizeBorder(resize);
						if (!resized.ok && !isAbsent(resized.failure)) return resized;
					}

					return succeeded('applied');
				}

				const replaced = await replaceSplits(ops, wanted, shape);
				return replaced.ok ? succeeded('applied') : replaced;
			}

			const detached = await detachSplits();
			if (!detached.ok) return detached;
			if (wanted.length === 0) {
				shownSplitShape = shape;
				return succeeded('applied');
			}

			const area = await measureCompanionArea();
			const ops = companionSplitOperations(shownCompanion, wanted, area);
			const replaced = await replaceSplits(ops, wanted, shape);
			if (!replaced.ok) return replaced;

			// Companion splits divide leaves inside the companion subtree only, so
			// top-level rail/agent/companion ratios stay untouched.
			return succeeded('applied');
		});

	const showMessageIn = async (
		role: 'agent' | 'companion',
		message: string,
	): Promise<HostOutcome> =>
		withMutation(async () => {
			if (role === 'companion' && !plan.hasCompanion) return {kind: 'done'};
			const ratios = planRatios(plan);

			if (role === 'companion') {
				const detached = await detachSplits();
				if (!detached.ok) return outcomeOf(detached.failure);
				const prevCompanion = shownCompanion;
				const prevMsg = messages.get('companion') ?? null;
				const created = await createMessageBlock('companion', message);
				if (!created.ok) return outcomeOf(created.failure);

				if (prevCompanion) {
					const moved = await moveBlock({
						blockId: created.value,
						anchorBlockId: prevCompanion,
						direction: 'horizontal',
						ratio: 0.5,
					});
					if (!moved.ok) {
						await closeBlock(sessionId, created.value, client);
						return outcomeOf(moved.failure);
					}

					const d = await detachBlock(prevCompanion);
					if (!d.ok) return outcomeOf(d.failure);
					shownCompanion = null;
					if (prevMsg) await dropMessages(['companion']);
					messages.set('companion', created.value);
					return {kind: 'done'};
				}

				await dropMessages(['companion']);
				const anchor = shownAgent ?? messages.get('agent') ?? railBlockId;
				const moved = await moveBlock({
					blockId: created.value,
					anchorBlockId: anchor,
					direction: 'horizontal',
					ratio: ratios.agentCompanionRatio ?? 0.5,
				});
				if (!moved.ok) {
					await closeBlock(sessionId, created.value, client);
					return outcomeOf(moved.failure);
				}

				messages.set('companion', created.value);
				await applyCompanionRatio();
				return {kind: 'done'};
			}

			// role === 'agent'
			const prevAgent = shownAgent;
			const created = await createMessageBlock('agent', message);
			if (!created.ok) return outcomeOf(created.failure);

			if (prevAgent) {
				const moved = await moveBlock({
					blockId: created.value,
					anchorBlockId: prevAgent,
					direction: 'horizontal',
					ratio: 0.5,
				});
				if (!moved.ok) {
					await closeBlock(sessionId, created.value, client);
					return outcomeOf(moved.failure);
				}

				const d = await detachBlock(prevAgent);
				if (!d.ok) return outcomeOf(d.failure);
				shownAgent = null;
				shownSpace = null;
				await dropMessages(['agent']);
				messages.set('agent', created.value);
				return {kind: 'done'};
			}

			await dropMessages(['agent']);
			const moved = await moveBlock({
				blockId: created.value,
				anchorBlockId: railBlockId,
				direction: ratios.direction,
				ratio: heldRailShare ?? ratios.railRatio,
			});
			if (!moved.ok) {
				await closeBlock(sessionId, created.value, client);
				return outcomeOf(moved.failure);
			}

			messages.set('agent', created.value);
			await sizeNewRail(created.value);
			await applyCompanionRatio();
			return {kind: 'done'};
		});

	/**
	 * Place `agentId` and optional `companionId` beside `railBlockId`.
	 *
	 * When an existing space's blocks are already placed in the window, swaps
	 * each slot in place (`move_block` beside the old block, then `detach_block`
	 * the old block) so the rail pane never collapses to 100% width or triggers
	 * SIGWINCH/relayout storms, and top-level ratios stay intact automatically.
	 */
	const placePrimaryPanes = async (
		agentId: string,
		companionId: string | null,
		space: SpaceRef,
		placedIds?: Set<string>,
	): Promise<RexResult<void>> =>
		withMutation(async () => {
			if (shownSplits.length > 0) {
				const detachedSplits = await detachSplits();
				if (!detachedSplits.ok) return detachedSplits;
			}

			let placed = placedIds;
			if (!placed) {
				const viewRes = await fetchView();
				if (!viewRes.ok) return viewRes;
				placed = new Set(
					viewRes.value.window
						? blocksInWindow(viewRes.value.window).map(b => b.block_id)
						: [],
				);
			}

			const ratios = planRatios(plan);
			// Adopting panes already in the window on startup/restart still needs
			// the companion ratio applied so a stored companion width set before
			// show() takes effect. The rail keeps the width it has.
			let needsCompanionRatio = shownAgent === null;
			let splitRail = false;
			let focusAfter = false;

			// 1. Place or swap the agent slot.
			const prevAgent =
				shownAgent && shownAgent !== agentId && placed.has(shownAgent)
					? shownAgent
					: null;
			const prevAgentMsg = messages.get('agent') ?? null;
			const agentAnchor =
				prevAgent ??
				(prevAgentMsg && placed.has(prevAgentMsg) ? prevAgentMsg : null);

			if (!placed.has(agentId)) {
				if (agentAnchor) {
					// In-place swap: rail keeps its exact width and ratio.
					const movedAgent = await moveBlock({
						blockId: agentId,
						anchorBlockId: agentAnchor,
						direction: 'horizontal',
						ratio: 0.5,
					});
					if (!movedAgent.ok) return movedAgent;
					if (prevAgent) {
						const d = await detachBlock(prevAgent);
						if (!d.ok) return d;
					}

					if (prevAgentMsg) await dropMessages(['agent']);
				} else {
					await dropMessages(['agent']);
					const movedAgent = await moveBlock({
						blockId: agentId,
						anchorBlockId: railBlockId,
						direction: ratios.direction,
						ratio: heldRailShare ?? ratios.railRatio,
					});
					if (!movedAgent.ok) return movedAgent;
					needsCompanionRatio = true;
					splitRail = true;
					focusAfter = true;
				}
			} else if (prevAgent) {
				const d = await detachBlock(prevAgent);
				if (!d.ok) return d;
				if (prevAgentMsg) await dropMessages(['agent']);
			}

			shownAgent = agentId;
			shownSpace = space;

			// 2. Place or swap the companion slot.
			const prevCompanion =
				shownCompanion &&
				shownCompanion !== companionId &&
				placed.has(shownCompanion)
					? shownCompanion
					: null;
			const prevCompMsg = messages.get('companion') ?? null;
			const compAnchor =
				prevCompanion ??
				(prevCompMsg && placed.has(prevCompMsg) ? prevCompMsg : null);

			if (plan.hasCompanion) {
				if (companionId) {
					if (!placed.has(companionId)) {
						if (compAnchor) {
							const movedComp = await moveBlock({
								blockId: companionId,
								anchorBlockId: compAnchor,
								direction: 'horizontal',
								ratio: 0.5,
							});
							if (!movedComp.ok) return movedComp;
							if (prevCompanion) {
								const d = await detachBlock(prevCompanion);
								if (!d.ok) return d;
							}

							if (prevCompMsg) await dropMessages(['companion']);
						} else {
							await dropMessages(['companion']);
							const movedComp = await moveBlock({
								blockId: companionId,
								anchorBlockId: agentId,
								direction: 'horizontal',
								ratio: ratios.agentCompanionRatio ?? 0.5,
							});
							if (!movedComp.ok) return movedComp;
							needsCompanionRatio = true;
						}
					} else if (prevCompanion) {
						const d = await detachBlock(prevCompanion);
						if (!d.ok) return d;
						if (prevCompMsg) await dropMessages(['companion']);
					}

					shownCompanion = companionId;
				} else {
					const messaged = await showMessageIn(
						'companion',
						noCompanionMessage(space.key),
					);
					if (messaged.kind !== 'done') {
						log.warn(
							`Could not show missing-companion message for ${space.key}: ${messaged.reason}`,
						);
					}
				}
			} else {
				if (prevCompanion) {
					const d = await detachBlock(prevCompanion);
					if (!d.ok) return d;
				}

				if (prevCompMsg) await dropMessages(['companion']);
				shownCompanion = null;
			}

			if (splitRail) {
				const sized = await sizeNewRail(agentId);
				if (!sized.ok) return sized;
			}

			if (needsCompanionRatio) {
				const top = await applyCompanionRatio();
				if (!top.ok) return top;
			}

			// Sweep any stray Pappardelle space blocks left in the window so a
			// weird extra-pane layout can never linger after a swap or race.
			const keepIds = new Set<string>([
				railBlockId,
				agentId,
				...(companionId ? [companionId] : []),
				...messages.values(),
				...floatingPreviousFocus.keys(),
			]);
			const metaMap = await readBlockMetaMap(place, client);
			for (const blockId of placed) {
				if (keepIds.has(blockId)) continue;
				if (blockId === prevAgent || blockId === prevCompanion) continue;
				const parsed = resolveBlockMeta(
					{block_id: blockId, label: ''},
					metaMap,
				);
				if (parsed && blockOwnsRepo(parsed, space.repo)) {
					await detachBlock(blockId);
				}
			}

			if (focusAfter) {
				await ensureRailFocus();
			}

			return succeeded(undefined);
		});

	const detachAllPanes = async (): Promise<HostOutcome> =>
		withMutation(async () => {
			let firstError: HostOutcome = {kind: 'done'};
			const detachedSplits = await detachSplits();
			if (!detachedSplits.ok) firstError = outcomeOf(detachedSplits.failure);

			if (shownCompanion) {
				const d = await detachBlock(shownCompanion);
				if (!d.ok && firstError.kind === 'done')
					firstError = outcomeOf(d.failure);
				shownCompanion = null;
			}

			if (shownAgent) {
				const d = await detachBlock(shownAgent);
				if (!d.ok && firstError.kind === 'done')
					firstError = outcomeOf(d.failure);
				shownAgent = null;
			}

			shownSpace = null;
			lastAgentCompanionRatio = null;
			lastAppliedLayoutKey = null;
			await dropMessages(['agent', 'companion']);
			return firstError;
		});

	const close = async (): Promise<HostOutcome> =>
		withMutation(async () => {
			const floatingError = await detachFloatingSpaces();
			const firstError = await detachAllPanes();
			if (sessionKeysTouched) {
				sessionKeysTouched = false;
				await bindRexSessionKeys(sessionId, [], client);
			}

			return floatingError.kind !== 'done' ? floatingError : firstError;
		});

	const subscribeLayer: RexLayerEventSubscriber = (
		layerId,
		blockId,
		handlers,
	) => {
		const watcher: LayerWatcher = {
			layerId,
			blockId,
			onClose: handlers.onClose,
			onViewChanged: handlers.onViewChanged,
		};
		layerWatchers.add(watcher);
		return () => {
			layerWatchers.delete(watcher);
		};
	};

	const notifyLayerWatchers = (
		eventType: string,
		payload: Record<string, unknown> | undefined,
		window?: RexViewWindow | null,
	) => {
		if (layerWatchers.size === 0) return;
		const snapshot = [...layerWatchers];
		if (eventType === 'layer_closed') {
			const closedLayerId = payload?.['layer_id'];
			for (const watcher of snapshot) {
				if (watcher.layerId === closedLayerId) watcher.onClose();
			}

			return;
		}

		if (eventType === 'block_closed') {
			const closedBlockId = payload?.['block_id'];
			for (const watcher of snapshot) {
				if (watcher.blockId && watcher.blockId === closedBlockId) {
					watcher.onClose();
				}
			}

			return;
		}

		if (window) {
			const liveLayerIds = new Set(
				rexArray<RexViewLayer>(window.layers).map(layer => layer.layer_id),
			);
			for (const watcher of snapshot) {
				if (!liveLayerIds.has(watcher.layerId)) watcher.onClose();
				else watcher.onViewChanged?.();
			}
		} else if (eventType === 'session_view_changed') {
			for (const watcher of snapshot) watcher.onViewChanged?.();
		}
	};

	const getWindowSize = async (): Promise<{cols: number; rows: number}> => {
		const viewRes = await fetchView();
		if (viewRes.ok && viewRes.value.window) {
			const layout = tiledLayer(viewRes.value.window)?.layout;
			const measured = await measureWindowGeometry(layout);
			geometry = measured.geometry;
			if (measured.hasMeasuredLeaf) geometryMeasured = true;
		}

		return {cols: geometry.cols, rows: geometry.rows};
	};

	const popup = rexPopupHost({
		sessionId,
		windowId,
		client,
		getWindowSize,
		onMutationStart() {
			mutationDepth++;
			mutationEpoch++;
		},
		onMutationEnd(revision) {
			if (typeof revision === 'number') {
				lastRevision = Math.max(lastRevision, revision);
			}

			mutationEpoch++;
			mutationDepth = Math.max(0, mutationDepth - 1);
		},
		subscribeLayer,
	});

	return {
		railRef: railBlockId,
		popup,
		companionWidth: {kind: 'adjustable'},

		async show(space, request): Promise<ShowOutcome> {
			const traceDone = startupTrace.current?.begin('attachment');
			const myShowSeq = ++latestShowSeq;
			const isSuperseded = () =>
				Boolean(request.signal?.aborted) || myShowSeq !== latestShowSeq;
			if (isSuperseded()) {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			// Fast path: check existing blocks in this session with a single RPC
			// before reading config or invoking `request.start()`.
			const initialBlocks = await listSessionRepoBlocks(
				sessionId,
				space.repo,
				place,
				client,
			);
			if (!initialBlocks.ok) {
				traceDone?.('failed');
				return outcomeOf(initialBlocks.failure);
			}

			if (isSuperseded()) {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			let entries = initialBlocks.value;
			const findRole = (list: SpaceBlockEntry[], role: 'agent' | 'companion') =>
				list.find(
					entry => entry.parsed.kind === role && entry.parsed.key === space.key,
				);

			let agentEntry = findRole(entries, 'agent');
			let companionEntry = findRole(entries, 'companion');

			let agentAlive = false;
			let companionAlive = false;
			if (agentEntry || (plan.hasCompanion && companionEntry)) {
				const [agentProc, compProc] = await Promise.all([
					agentEntry
						? readBlockProcess(sessionId, agentEntry.block.block_id, client)
						: Promise.resolve(null),
					plan.hasCompanion && companionEntry
						? readBlockProcess(sessionId, companionEntry.block.block_id, client)
						: Promise.resolve(null),
				]);
				agentAlive =
					agentProc !== null &&
					agentProc.ok &&
					agentProc.value.last_exit === null;
				companionAlive =
					compProc !== null && compProc.ok && compProc.value.last_exit === null;
			}

			if (isSuperseded()) {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			let hasCompanion = companionAlive;
			let title = request.label;
			if (!agentAlive || (plan.hasCompanion && !companionAlive)) {
				const ensured = await ensureRexSpace(space, request, runtime);
				if (ensured.kind === 'not-ready') {
					traceDone?.(
						ensured.outcome.kind === 'cancelled' ? 'cancelled' : 'failed',
					);
					return ensured.outcome;
				}

				hasCompanion = ensured.companion;
				title = ensured.title;
				const refreshed = await listSessionRepoBlocks(
					sessionId,
					space.repo,
					place,
					client,
				);
				if (!refreshed.ok) {
					traceDone?.('failed');
					return outcomeOf(refreshed.failure);
				}

				entries = refreshed.value;
				agentEntry = findRole(entries, 'agent');
				companionEntry = findRole(entries, 'companion');
			}

			if (!agentEntry) {
				traceDone?.('failed');
				return {kind: 'failed', reason: `${space.key} has no agent running`};
			}

			if (isSuperseded()) {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			const agentId = agentEntry.block.block_id;
			const companionId =
				plan.hasCompanion && hasCompanion && companionEntry
					? companionEntry.block.block_id
					: null;

			if (title && agentEntry.block.label !== title) {
				await withMutation(async () => {
					const relabeled = await client.call<{revision?: number}>(
						'session.set_block_label',
						{block_id: agentId, label: title},
						{sessionId},
					);
					recordRevision(relabeled);
					if (!relabeled.ok) {
						log.warn(
							`Could not title Rex agent pane ${agentId}: ${describeFailure(relabeled.failure)}`,
						);
					}
				});
			}

			const outcome = await enqueueLayoutOp<ShowOutcome>(async () => {
				if (isSuperseded()) {
					return {kind: 'cancelled'};
				}

				let viewRes = await fetchView();
				if (
					viewRes.ok &&
					viewRes.value.window &&
					floatingLayerBlockIds(viewRes.value.window).has(agentId)
				) {
					const detachedFloating = await withMutation(async () =>
						detachBlock(agentId),
					);
					if (!detachedFloating.ok) {
						return outcomeOf(detachedFloating.failure);
					}

					await restoreFloatingLabel(agentId);
					floatingPreviousFocus.delete(agentId);
					viewRes = await fetchView();
				}

				const placed = new Set(
					viewRes.ok && viewRes.value.window
						? blocksInWindow(viewRes.value.window).map(b => b.block_id)
						: [],
				);
				const alreadyShown =
					shownSpace?.repo === space.repo &&
					shownSpace.key === space.key &&
					shownAgent === agentId &&
					placed.has(agentId) &&
					(!plan.hasCompanion ||
						(companionId !== null
							? shownCompanion === companionId && placed.has(companionId)
							: shownCompanion === null && messages.has('companion')));

				if (!alreadyShown) {
					const placedRes = await placePrimaryPanes(
						agentId,
						companionId,
						space,
						placed,
					);
					if (!placedRes.ok) {
						return outcomeOf(placedRes.failure);
					}
				}

				if (isSuperseded()) {
					return {kind: 'cancelled'};
				}

				const hasSpaceSplits = entries.some(
					entry =>
						entry.parsed.kind === 'split' && entry.parsed.key === space.key,
				);
				if (hasSpaceSplits || shownSplits.length > 0) {
					const listing = await runtime.companionPanes.list(space);
					if (isSuperseded()) {
						return {kind: 'cancelled'};
					}

					if (listing.kind === 'unavailable') {
						log.warn(
							`Could not list companion splits of ${space.key}: ${listing.reason}`,
						);
					} else {
						const synced = await placeSplits(space, listing, entries);
						if (!synced.ok) {
							log.warn(
								`Could not place companion splits of ${space.key}: ${describeFailure(synced.failure)}`,
							);
						}
					}
				}

				return {kind: 'shown'};
			});

			if (outcome.kind !== 'shown') {
				traceDone?.(outcome.kind === 'cancelled' ? 'cancelled' : 'failed');
				return outcome;
			}

			log.info(`Showing ${title ?? space.key} in Rex`);
			traceDone?.();
			return {kind: 'shown'};
		},

		forget(space) {
			if (shownSpace?.repo === space.repo && shownSpace.key === space.key) {
				shownSpace = null;
				shownAgent = null;
				shownCompanion = null;
				shownSplits = [];
				shownSplitShape = null;
				shownGridColumns = undefined;
				lastWantedSplits = [];
				lastAgentCompanionRatio = null;
				lastAppliedLayoutKey = null;
				mutationEpoch++;
			}
		},

		async syncSplits(space, listing): Promise<SyncOutcome> {
			if (listing.kind === 'unavailable') return listing;
			if (!plan.hasCompanion) return {kind: 'no-pane'};

			return enqueueLayoutOp(async () => {
				// If `main` was restarted (new block ID), swap the new main block into
				// the companion slot before placing splits beside it.
				if (
					listing.kind === 'panes' &&
					shownSpace?.repo === space.repo &&
					shownSpace.key === space.key &&
					shownAgent
				) {
					const compLookup = await lookupSpaceBlock(
						space,
						'companion',
						place,
						client,
					);
					if (
						compLookup.kind === 'found' &&
						compLookup.block.block_id !== shownCompanion
					) {
						const placedRes = await placePrimaryPanes(
							shownAgent,
							compLookup.block.block_id,
							space,
						);
						if (!placedRes.ok) return outcomeOf(placedRes.failure);
					}
				}

				const synced = await placeSplits(space, listing);
				if (synced.ok) return {kind: synced.value};
				log.warn(
					`Failed to sync companion splits of ${space.key}: ${describeFailure(synced.failure)}`,
				);
				return outcomeOf(synced.failure);
			});
		},

		async closeSplits(): Promise<HostOutcome> {
			return enqueueLayoutOp(async () => {
				const detached = await withMutation(detachSplits);
				return detached.ok ? {kind: 'done'} : outcomeOf(detached.failure);
			});
		},

		async focus(role): Promise<HostOutcome> {
			const target =
				role === 'rail'
					? railBlockId
					: role === 'agent'
						? (shownAgent ?? messages.get('agent') ?? null)
						: (shownCompanion ?? messages.get('companion') ?? null);
			if (!target) return {kind: 'done'};
			return withMutation(async () => {
				const res = await client.call<{revision?: number}>(
					'session.focus_block',
					{block_id: target},
					{sessionId},
				);
				recordRevision(res);
				return res.ok ? {kind: 'done'} : outcomeOf(res.failure);
			});
		},

		async singlePaneViewer(): Promise<ViewerOutcome> {
			// An app takes a pane before it sends a click there, so after a tap the
			// rail's owner is the app it came from.
			const [size, clients] = await Promise.all([
				readBlockSize(sessionId, railBlockId, client),
				listSessionClients(sessionId, client),
			]);
			const unavailable = (failure: RexFailure): ViewerOutcome => {
				const reason = describeFailure(failure);
				log.warn(`Could not tell which app the rail is open in: ${reason}`);
				return {kind: 'unavailable', reason};
			};

			if (!size.ok) return unavailable(size.failure);
			if (!clients.ok) return unavailable(clients.failure);
			const {owner} = size.value;
			return clients.value.some(
				c => c.client_id === owner && c.info?.name === SINGLE_PANE_APP,
			)
				? {kind: 'viewing'}
				: {kind: 'absent'};
		},

		async showMessage(role, message) {
			return enqueueLayoutOp(async () => showMessageIn(role, message));
		},

		async reconcile(zoomed, inputs): Promise<ReconcileOutcome> {
			return enqueueLayoutOp(async () => {
				const viewRes = await fetchView();
				if (!viewRes.ok) return outcomeOf(viewRes.failure);
				const {window} = viewRes.value;
				if (!window) {
					return {
						kind: 'failed',
						reason: `Rex rail block ${railBlockId} is no longer in a window`,
					};
				}

				const layout = tiledLayer(window)?.layout;
				const measuredWindow = await measureWindowGeometry(layout);
				geometry = measuredWindow.geometry;
				if (measuredWindow.hasMeasuredLeaf) geometryMeasured = true;
				const {railSize} = measuredWindow;
				const isZoomed = zoomed || Boolean(window.zoomed_block_id);
				const railShare = isZoomed
					? null
					: railShareOf(
							layout,
							shownAgent ?? messages.get('agent') ?? null,
							railBlockId,
							planRatios(plan).direction,
						);
				// A border that left the share Pappardelle wrote was moved by the user.
				if (
					settlingRailShare !== null &&
					railShare !== null &&
					Math.abs(railShare - settlingRailShare) > RATIO_EPSILON
				) {
					settlingRailShare = null;
				}

				if (railShare !== null && settlingRailShare === null) {
					heldRailShare = railShare;
				}

				const next = planRexLayout(
					geometry,
					withRailShare(inputs, heldRailShare, geometry),
				);
				const placedIds = new Set(blocksInWindow(window).map(b => b.block_id));

				let rebuilt = false;
				let mutated = false;
				const orientationChanged = plan.stacked !== next.stacked;
				const companionToggled = plan.hasCompanion !== next.hasCompanion;
				const agentVanished = shownAgent !== null && !placedIds.has(shownAgent);
				const companionVanished =
					plan.hasCompanion &&
					shownCompanion !== null &&
					!placedIds.has(shownCompanion);

				plan = next;

				if (!isZoomed) {
					if (agentVanished) shownAgent = null;
					if (companionVanished) {
						shownCompanion = null;
						await withMutation(detachSplits);
						mutated = true;
					}

					if (orientationChanged || companionToggled || agentVanished) {
						rebuilt = true;
						mutated = true;
						const keepAgent = shownAgent;
						let keepCompanion = next.hasCompanion ? shownCompanion : null;
						const keepSpace = shownSpace;
						const detachAll = await detachAllPanes();
						if (detachAll.kind !== 'done') return detachAll;
						if (keepAgent && keepSpace) {
							if (next.hasCompanion && !keepCompanion) {
								const compLookup = await lookupSpaceBlock(
									keepSpace,
									'companion',
									place,
									client,
								);
								if (compLookup.kind === 'found') {
									keepCompanion = compLookup.block.block_id;
								}
							}

							const placedRes = await placePrimaryPanes(
								keepAgent,
								keepCompanion,
								keepSpace,
							);
							if (!placedRes.ok) return outcomeOf(placedRes.failure);
						}
					} else {
						const agentSlot = shownAgent ?? messages.get('agent') ?? null;
						const compSlot =
							shownCompanion ?? messages.get('companion') ?? null;
						const compReversed =
							agentSlot && compSlot
								? (findSeparatingSplitAnyOrder(
										layout,
										'horizontal',
										agentSlot,
										compSlot,
									)?.reversed ?? false)
								: false;
						const layoutKey = JSON.stringify({
							cols: geometry.cols,
							rows: geometry.rows,
							stacked: next.stacked,
							hasCompanion: next.hasCompanion,
							listWidth: next.listWidth,
							companionWidth: next.companionWidth,
							agentSlot,
							compSlot,
							compReversed,
						});
						const alreadyApplied = layoutKey === lastAppliedLayoutKey;
						if (
							settlingRailShare !== null &&
							agentSlot !== null &&
							railSize !== null &&
							!isUnownedPlaceholderSize(railSize)
						) {
							const settled = await withMutation(async () =>
								settleRail(layout, agentSlot, railSize, next),
							);
							if (!settled.ok) return outcomeOf(settled.failure);
							mutated ||= settled.value;
						}

						if (
							!alreadyApplied &&
							!companionRatioMatches({
								layout,
								agentSlot,
								companionSlot: compSlot,
								plan: next,
							})
						) {
							const resized = await withMutation(async () =>
								applyCompanionRatio(layout),
							);
							if (!resized.ok) return outcomeOf(resized.failure);
							mutated = true;
						} else if (
							lastAgentCompanionRatio === null &&
							!next.stacked &&
							next.hasCompanion &&
							agentSlot &&
							compSlot
						) {
							const compSplit = findSeparatingSplitAnyOrder(
								layout,
								'horizontal',
								agentSlot,
								compSlot,
							);
							if (compSplit) {
								lastAgentCompanionRatio = compSplit.reversed
									? 1 - compSplit.split.ratio
									: compSplit.split.ratio;
							}
						}

						if (
							!alreadyApplied &&
							next.hasCompanion &&
							shownCompanion &&
							lastWantedSplits.length > 0
						) {
							const area = await measureCompanionArea();
							const ops = companionSplitOperations(
								shownCompanion,
								lastWantedSplits,
								area,
							);
							const gridCols = ops.plan.grid[0]?.widths.length;
							const allSplitsPlaced = shownSplits.every(split =>
								placedIds.has(split.blockId),
							);
							if (
								allSplitsPlaced &&
								(gridCols !== shownGridColumns ||
									ops.moves.length !== shownSplits.length)
							) {
								mutated = true;
								const wanted = lastWantedSplits;
								const shape = shownSplitShape;
								const replaced = await withMutation(async () =>
									replaceSplits(ops, wanted, shape),
								);
								if (!replaced.ok) return outcomeOf(replaced.failure);
							} else {
								const neededResizes = ops.resizes.filter(resize => {
									const split = findSeparatingSplit(
										layout,
										resize.direction,
										resize.beforeBlockId,
										resize.afterBlockId,
									);
									return (
										split !== null &&
										Math.abs(split.ratio - resize.ratio) > RATIO_EPSILON
									);
								});
								if (neededResizes.length > 0) {
									mutated = true;
									const splitRes = await withMutation(async () => {
										for (const resize of neededResizes) {
											const res = await resizeBorder(resize);
											if (!res.ok && !isAbsent(res.failure)) return res;
										}

										return succeeded(undefined);
									});
									if (!splitRes.ok) return outcomeOf(splitRes.failure);
								}
							}
						}

						lastAppliedLayoutKey = layoutKey;
					}
				}

				let companionColumns: number | null = null;
				if (next.hasCompanion) {
					const compSlot = shownCompanion ?? messages.get('companion') ?? null;
					if (compSlot) {
						let activeLayout = layout;
						if (mutated) {
							const fresh = await fetchView();
							if (fresh.ok && fresh.value.window) {
								activeLayout = tiledLayer(fresh.value.window)?.layout;
							}
						}

						const groupIds = [
							compSlot,
							...shownSplits.map(split => split.blockId),
						];
						companionColumns =
							boundingCells(activeLayout, groupIds, geometry)?.width ??
							next.companionWidth;
					} else {
						companionColumns = next.companionWidth;
					}
				}

				const dimensions =
					!mutated && railSize && railSize.columns > 0 && railSize.rows > 0
						? {cols: railSize.columns, rows: railSize.rows}
						: railDimensions();

				return {
					kind: 'reconciled',
					dimensions,
					plan: next,
					companionColumns,
					rebuilt,
				};
			});
		},

		watch(events) {
			let stopped = false;
			let stream: RexEventStream | undefined;
			let lastFocused: boolean | null = null;

			const reportFocus = (win: RexViewWindow | null | undefined) => {
				if (stopped || !win) return;
				const focused = win.focused_block_id === railBlockId;
				if (focused !== lastFocused) {
					lastFocused = focused;
					events.focus(focused);
				}
			};

			void fetchView().then(res => {
				if (res.ok) reportFocus(res.value.window);
			});

			const inspectExternalViewChange = async () => {
				if (stopped || mutationDepth > 0) return;
				const startEpoch = mutationEpoch;
				const viewRes = await fetchView();
				if (
					stopped ||
					mutationDepth > 0 ||
					mutationEpoch !== startEpoch ||
					!viewRes.ok ||
					!viewRes.value.window
				)
					return;
				const {view, window} = viewRes.value;
				reportFocus(window);
				notifyLayerWatchers('session_view_changed', undefined, window);
				if (view.revision <= lastRevision) return;
				lastRevision = view.revision;

				const layout = tiledLayer(window)?.layout;
				const placedIds = new Set(blocksInWindow(window).map(b => b.block_id));

				// Detect user drag on the agent/companion border.
				if (
					events.drag &&
					shownSpace &&
					shownAgent &&
					shownCompanion &&
					lastAgentCompanionRatio !== null &&
					placedIds.has(shownAgent) &&
					placedIds.has(shownCompanion)
				) {
					const spaceKey = shownSpace.key;
					const agentId = shownAgent;
					const companionId = shownCompanion;
					const expectedRatio = lastAgentCompanionRatio;
					const groupIds = [
						companionId,
						...shownSplits.map(split => split.blockId),
					];
					const measured = await measureWindowGeometry(layout);
					if (
						stopped ||
						mutationDepth > 0 ||
						mutationEpoch !== startEpoch ||
						(!geometryMeasured && !measured.hasMeasuredLeaf)
					)
						return;
					const dragged = measureDraggedCompanionCols(
						layout,
						agentId,
						companionId,
						groupIds,
						measured.geometry,
						expectedRatio,
					);
					if (dragged !== null) {
						const found = findSeparatingSplitAnyOrder(
							layout,
							'horizontal',
							agentId,
							companionId,
						);
						if (found) {
							lastAgentCompanionRatio = found.reversed
								? 1 - found.split.ratio
								: found.split.ratio;
						}

						lastAppliedLayoutKey = null;
						events.drag(spaceKey, dragged);
					}
				}

				if (
					(shownAgent && !placedIds.has(shownAgent)) ||
					(shownCompanion && !placedIds.has(shownCompanion))
				) {
					events.relayout?.();
				}
			};

			const onEvent = (event: RexEvent) => {
				if (stopped || event.type !== 'session_event') return;
				const inner = event.payload['event'] as
					| {type?: string; payload?: Record<string, unknown>}
					| undefined;
				if (!inner?.type) return;
				// A client that connects reads the OSC 7501 records the Rex server keeps
				// for each block. Every `rex capture` and `rex events` connects one, so a
				// resync here would clear and re-add the records and ring the terminal
				// again.
				if (inner.type === 'client_connected') {
					void fetchView().then(res => {
						if (res.ok) reportFocus(res.value.window);
					});
					events.relayout?.();
					return;
				}

				if (inner.type === 'block_closed' || inner.type === 'layer_closed') {
					notifyLayerWatchers(inner.type, inner.payload);
				}

				if (inner.type === 'session_view_changed') {
					notifyLayerWatchers(inner.type, inner.payload);
					if (mutationDepth > 0) return;
					const rev = inner.payload?.['revision'];
					if (typeof rev === 'number' && rev > lastRevision) {
						void inspectExternalViewChange();
					}
				}
			};

			let retryTimer: ReturnType<typeof setTimeout> | undefined;
			let hasWarned = false;
			const follow = (resumed: boolean) => {
				// A resumed stream reads the view again on its first event, the
				// server's notice of this subscriber's connect, so a change made while
				// the stream was starting isn't missed.
				let awaitingFirstEvent = resumed;
				stream = client.streamEvents(
					{sessionId},
					{
						onEvent(event) {
							hasWarned = false;
							if (awaitingFirstEvent) {
								awaitingFirstEvent = false;
								void inspectExternalViewChange();
							}

							onEvent(event);
						},
						onEnd(reason) {
							stream = undefined;
							if (stopped) return;
							if (!hasWarned) {
								hasWarned = true;
								log.warn(
									`The Rex event stream for the rail ended (${reason}); following the session again`,
								);
							}

							retryTimer = setTimeout(() => {
								retryTimer = undefined;
								if (stopped) return;
								// The stream may have ended with the Rex server. A restarted one
								// may hold none of the rail's records and may number view
								// revisions from the start.
								lastRevision = -1;
								events.resync();
								follow(true);
							}, init.resubscribeMs);
							retryTimer.unref();
						},
					},
				);
			};

			follow(false);

			return () => {
				stopped = true;
				clearTimeout(retryTimer);
				stream?.close();
				stream = undefined;
			};
		},

		async toggleFloatingSpace(space): Promise<HostOutcome> {
			return enqueueLayoutOp(async () =>
				withMutation(async () => {
					const lookup = await lookupSpaceBlock(space, 'agent', place, client);
					if (lookup.kind === 'unavailable') return lookup;
					if (lookup.kind !== 'found') {
						return {
							kind: 'failed',
							reason:
								lookup.kind === 'finished'
									? `${space.key} agent has exited`
									: `${space.key} has no live agent`,
						};
					}

					const blockId = lookup.block.block_id;
					const viewRes = await fetchView();
					if (!viewRes.ok) return outcomeOf(viewRes.failure);
					const {window} = viewRes.value;
					if (!window) {
						return {
							kind: 'failed',
							reason: `Rex rail block ${railBlockId} is no longer in a window`,
						};
					}

					const floatingIds = floatingLayerBlockIds(window);
					if (floatingIds.has(blockId)) {
						const detached = await detachBlock(blockId);
						if (!detached.ok) return outcomeOf(detached.failure);
						await restoreFloatingLabel(blockId);
						const previousFocus = floatingPreviousFocus.get(blockId) ?? null;
						let restored = false;
						if (previousFocus) {
							const focused = await focusBlock(previousFocus);
							restored = focused.ok;
						}

						if (!restored && previousFocus !== railBlockId) {
							await focusBlock(railBlockId);
						}

						floatingPreviousFocus.delete(blockId);
						return {kind: 'done'};
					}

					const tiledIds = tiledLayerBlockIds(window);
					if (tiledIds.has(blockId)) {
						const focused = await focusBlock(blockId);
						return focused.ok ? {kind: 'done'} : outcomeOf(focused.failure);
					}

					let previousFocusedBlockId = window.focused_block_id ?? null;
					for (const otherId of floatingPreviousFocus.keys()) {
						if (otherId === blockId) continue;
						if (!floatingIds.has(otherId)) {
							floatingPreviousFocus.delete(otherId);
							continue;
						}

						const detachedOther = await detachBlock(otherId);
						if (!detachedOther.ok) return outcomeOf(detachedOther.failure);
						await restoreFloatingLabel(otherId);
						if (previousFocusedBlockId === otherId) {
							previousFocusedBlockId =
								floatingPreviousFocus.get(otherId) ?? railBlockId;
						}

						floatingPreviousFocus.delete(otherId);
					}

					const moved = await moveBlock({
						blockId,
						anchorBlockId: railBlockId,
						direction: 'horizontal',
						ratio: 0.5,
					});
					if (!moved.ok) return outcomeOf(moved.failure);

					const floated = await client.call<{
						revision?: number;
						layer_id?: string;
					}>(
						'session.float_block',
						{block_id: blockId, bounds: FLOATING_SPACE_BOUNDS},
						{sessionId},
					);
					recordRevision(floated);
					if (!floated.ok) {
						await detachBlock(blockId);
						return outcomeOf(floated.failure);
					}

					const focused = await focusBlock(blockId);
					if (!focused.ok) {
						const rolledBack = await detachBlock(blockId);
						if (!rolledBack.ok) {
							floatingPreviousFocus.set(blockId, previousFocusedBlockId);
						}

						return outcomeOf(focused.failure);
					}

					const baseLabel = (lookup.block.label ?? '').replace(
						FLOATING_HIDE_HINT,
						'',
					);
					floatingOriginalLabels.set(blockId, baseLabel);
					await setBlockLabel(
						blockId,
						baseLabel ? `${baseLabel}${FLOATING_HIDE_HINT}` : '⇧⌥S to hide',
					);
					floatingPreviousFocus.set(blockId, previousFocusedBlockId);
					return {kind: 'done'};
				}),
			);
		},

		async close() {
			latestShowSeq++;
			return enqueueLayoutOp(close);
		},

		async relaunch(command): Promise<RelaunchOutcome> {
			latestShowSeq++;
			return enqueueLayoutOp(async () => {
				const detachedFloating = await withMutation(detachFloatingSpaces);
				if (detachedFloating.kind !== 'done') return detachedFloating;
				const detached = await detachAllPanes();
				if (detached.kind !== 'done') return detached;

				const proc = await readBlockProcess(sessionId, railBlockId, client);
				const cwd =
					(proc.ok
						? (proc.value.foreground?.cwd ?? proc.value.child?.cwd)
						: null) ?? process.cwd();

				const created = await client.call<{block_id?: string}>(
					'session.new_block',
					railBlock({title: railTitle, cwd, command, server: place.server}),
					{sessionId},
				);
				if (!created.ok || !created.value.block_id) {
					const closed = await close();
					return closed.kind === 'done' ? {kind: 'closed'} : closed;
				}

				const newBlockId = created.value.block_id;
				const moved = await client.call<{revision?: number}>(
					'session.move_block',
					{
						block_id: newBlockId,
						window_id: windowId,
						direction: 'horizontal',
						anchor_block_id: railBlockId,
						focus: true,
					},
					{sessionId},
				);
				if (!moved.ok) {
					await closeBlock(sessionId, newBlockId, client);
					const closed = await close();
					return closed.kind === 'done' ? {kind: 'closed'} : closed;
				}

				return {kind: 'rerun'};
			});
		},

		async bindSousChefKey(key, command) {
			if (key !== null) sessionKeysTouched = true;
			const outcome = await bindRexSousChefKey(
				sessionId,
				key,
				command,
				client,
				{
					repo: railTitle,
					cwd: process.cwd(),
					dbPath: stateDb,
					railBlockId,
				},
			);
			if (outcome.kind === 'cleared') sessionKeysTouched = false;
			return outcome;
		},

		async bindGlobalKeys(bindings, labels) {
			if (bindings.some(b => b.key !== null)) sessionKeysTouched = true;
			const outcome = await bindRexSessionKeys(
				sessionId,
				bindings,
				client,
				undefined,
				{
					repo: railTitle,
					cwd: process.cwd(),
					dbPath: stateDb,
					railBlockId,
					...(labels?.sousChefEmoji === undefined
						? {}
						: {sousChefEmoji: labels.sousChefEmoji}),
				},
			);
			if (outcome.kind === 'cleared') sessionKeysTouched = false;
			return outcome;
		},

		routeDrops() {},
	};
}
