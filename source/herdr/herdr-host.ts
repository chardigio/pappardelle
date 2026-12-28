// The `herdr` layout host: the rail in a herdr tab, with viewer panes beside
// it, and the shown space's companion splits under the companion viewer. A
// herdr pane is a herdr terminal; a viewer is one running `hc attach` on a
// space's hc terminal (see layout.ts for why one is replaced, never typed
// into).

import type {
	CompanionListing,
	CompanionPane,
	HostOutcome,
	LayoutHost,
	LayoutSession,
	ShowOutcome,
	ShowRequest,
	SpaceRef,
	SyncOutcome,
	TerminalRuntime,
} from '../backend-port.ts';
import {BACKEND_ENV_VAR} from '../backend.ts';
import {DEFAULT_SPLIT, splitSessionName} from '../companion-splits.ts';
import {
	planLayout,
	type LayoutInputs,
	type PlannedLayout,
} from '../layout-plan.ts';
import {createLogger} from '../logger.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {startupTrace} from '../startup-trace.ts';
import type {TuiMarkerDao} from '../tui-marker.ts';
import {ensureSpace} from './attach.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import {
	herdrSessionDefaults,
	noCompanionMessage,
	relaunchByClosing,
	railDimensions,
	watchRailResize,
	windowCompanionWidth,
} from './host-common.ts';
import {
	attachHerdrWorkspace,
	type ClientExit,
	type ServerStart,
} from './launch.ts';
import {
	closePane,
	exportTab,
	focusPane,
	movePane,
	paneIdsIn,
	paneInNewTab,
	glanceAtTab,
	ratioChanges,
	setSplitRatio,
	viewersIn,
	type SplitDirection,
	type ViewerRole,
} from './layout.ts';
import {
	foldInto,
	panesLabelled,
	planWeights,
	sameTarget,
	splitAbove,
	splitDirection,
	splitRatios,
	viewerNode,
	type ViewerContext,
	type ViewerLabel,
	type ViewerTarget,
} from './layout-setup.ts';
import type {HerdrRpc} from './rpc.ts';
import {sessionTerminal, type Core} from './terminals.ts';

const log = createLogger('herdr-host');

/** The herdr server this process reaches, and the pane it runs in, if any. */
export type HerdrPlace = {
	/** `HERDR_SOCKET_PATH`, else `$HERDR_SESSION`'s socket, else the default session's. */
	socket: string;
	/** `HERDR_SESSION`: the session `herdr server` is started as when none answers. */
	session: string | null;
	paneId: string | null;
	tabId: string | null;
	workspaceId: string | null;
};

export type HerdrHostDeps = {
	place: HerdrPlace;
	runtime: TerminalRuntime;
	rpc: HerdrRpc;
	/** The core the space's terminals run in, asked which run of each a viewer shows. */
	core: Core;
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	startServer: () => Promise<ServerStart>;
	attachClient: () => ClientExit;
	/** Where viewers start. */
	cwd: string;
	/** How often the rail's tab is looked at for changes herdr sends no event for. */
	glanceIntervalMs: number;
};

/**
 * herdr tells a pane nothing when its tab narrows without its own width
 * changing, or when a viewer beside it closes, so the tab is looked at this
 * often.
 */
export const HERDR_GLANCE_INTERVAL_MS = 500;

export function herdrLayoutHost(deps: HerdrHostDeps): LayoutHost {
	const {paneId, tabId, workspaceId} = deps.place;
	return {
		// Outside a herdr pane (inside tmux included), the rail belongs in the
		// repo's workspace, and this process only hands the terminal to it.
		async enter(launch) {
			if ((paneId && tabId && workspaceId) || !launch.laidOut)
				return {kind: 'inside'};
			const outerDone = startupTrace.current?.begin('outer-bootstrap');
			const attached = await attachHerdrWorkspace(
				{
					repo: launch.repo,
					cwd: launch.cwd,
					command: launch.command,
					env: {...deps.runtime.detachedEnv(), [BACKEND_ENV_VAR]: 'herdr'},
				},
				deps,
			);
			outerDone?.(attached.kind === 'attached' ? 'delegated' : 'failed');
			startupTrace.current?.finish('delegated');
			switch (attached.kind) {
				case 'attached': {
					return {kind: 'delegated', exitCode: attached.exitCode};
				}

				case 'not-installed': {
					return {
						kind: 'refused',
						message: [
							'Error: backend is herdr but the `herdr` command is not installed.',
							'Install it from https://herdr.dev, or set PAPPARDELLE_BACKEND=tmux.',
						].join('\n'),
					};
				}

				case 'failed': {
					return {
						kind: 'refused',
						message: `Error: could not open a herdr workspace for this repo: ${attached.reason}`,
					};
				}
			}
		},

		async setup(inputs) {
			if (!paneId || !tabId || !workspaceId) {
				return {
					kind: 'standalone',
					reason: 'Not in a herdr pane (HERDR_PANE_ID is not set)',
				};
			}

			const done = startupTrace.current?.begin('layout-setup');
			const session = herdrLayoutSession(
				{rail: paneId, tabId, workspaceId},
				deps,
			);
			const laidOut = await session.layOut(inputs);
			if (!laidOut.ok) {
				const reason = describeFailure(laidOut.failure);
				log.error(`Failed to set up the herdr pane layout: ${reason}`);
				done?.('failed');
				return outcomeOf(laidOut.failure).kind === 'unavailable'
					? {kind: 'unavailable', reason}
					: {kind: 'standalone', reason};
			}

			done?.();
			return {kind: 'ready', layout: session};
		},

		popupAvailable() {
			return false;
		},

		// No tmux sits between the rail and the terminal.
		statusReportDepth() {
			return 0;
		},

		// Its panes are sized by the terminal's own drags, which it does not override.
		dropDraggedWidths() {},

		companionWidth: windowCompanionWidth('herdr'),
	};
}

type Viewer = {pane: string; target: ViewerTarget | null};

const glanceSignature = (
	area: {cols: number; rows: number} | null,
	lost: readonly ViewerRole[],
) => JSON.stringify([area?.cols, area?.rows, lost]);
type SplitViewer = {name: string; pane: string; target: ViewerTarget};
type Placement = {target: string; split: SplitDirection; ratio: number};

export type HerdrRailTab = {rail: string; tabId: string; workspaceId: string};

export function herdrLayoutSession(
	tab: HerdrRailTab,
	deps: HerdrHostDeps,
): LayoutSession & {
	/** Finds or makes the viewers the plan has room for, and sizes the tab. */
	layOut(inputs: LayoutInputs): Promise<HerdrResult<void>>;
} {
	const {rpc, core} = deps;
	const context: ViewerContext = {
		cwd: deps.cwd,
		coreEnv: deps.runtime.detachedEnv(),
	};
	const viewers: Record<ViewerRole, Viewer | null> = {
		agent: null,
		companion: null,
	};
	// The companion's splits on screen, in the order they came off main, and
	// the names, directions and sizes they were laid out for.
	const splits: SplitViewer[] = [];
	let splitShape: string | null = null;
	let plan: PlannedLayout | null = null;
	let area: {cols: number; rows: number} | null = null;

	const present = async (): Promise<HerdrResult<Set<string>>> => {
		const exported = await exportTab(tab.tabId, rpc);
		return exported.ok ? succeeded(paneIdsIn(exported.value)) : exported;
	};

	/** The run of `session` a viewer would show now, or null when none is live. */
	const current = async (
		session: string,
	): Promise<HerdrResult<ViewerTarget | null>> => {
		const got = await sessionTerminal(session, core);
		if (!got.ok) return got;
		return succeeded(
			got.value?.state === 'live'
				? {kind: 'terminal', session, address: got.value.address}
				: null,
		);
	};

	/** The companion column's cells: the plan's share of the tab. */
	const companionColumn = () => {
		if (!plan || plan.companionWidth === null || !area) return null;
		const total = plan.listWidth + plan.agentWidth + plan.companionWidth;
		return {
			width: Math.round((area.cols * plan.companionWidth) / total),
			height: area.rows,
		};
	};

	/** The share main keeps as each shown split comes off it. */
	const splitShares = (
		shown: ReadonlyArray<Pick<CompanionPane, 'split' | 'size'>>,
	): number[] => {
		const column = companionColumn();
		return column
			? splitRatios(
					shown.map(pane => ({
						split: pane.split ?? DEFAULT_SPLIT,
						size: pane.size,
					})),
					column,
				)
			: [];
	};

	let shownSplits: CompanionPane[] = [];

	/**
	 * Puts every split back to the plan's sizes: the rail, agent and companion
	 * column by the plan's cells, and each companion split by its own size.
	 * `force` sets the splits' ratios even where they look right: a pane moved
	 * into a split keeps its old size until a ratio is set.
	 */
	const resize = async (force = false): Promise<HerdrResult<void>> => {
		if (!plan) return succeeded(undefined);
		const exported = await exportTab(tab.tabId, rpc);
		if (!exported.ok) return exported;
		const companion = viewers.companion?.pane ?? null;
		const weights = planWeights(plan, {
			rail: tab.rail,
			agent: viewers.agent?.pane ?? null,
			companion,
		});
		const top = companion
			? foldInto(
					exported.value,
					companion,
					new Set(splits.map(split => split.pane)),
				)
			: exported.value;
		const changes = ratioChanges(top, weights);
		const shares = splitShares(shownSplits);
		for (const [index, split] of splits.entries()) {
			const above = splitAbove(exported.value, split.pane);
			const ratio = shares[index];
			if (
				above &&
				ratio !== undefined &&
				(force || Math.abs(above.ratio - ratio) > 0.001)
			)
				changes.push({path: above.path, ratio});
		}

		for (const {path, ratio} of changes) {
			const set = await setSplitRatio(tab.tabId, path, ratio, rpc);
			if (!set.ok) return set;
		}

		return succeeded(undefined);
	};

	/**
	 * Make a viewer of `target` in a tab of its own and move it to `place`; a
	 * viewer that cannot be moved is closed again.
	 */
	const makeViewer = async (
		label: ViewerLabel,
		target: ViewerTarget,
		place: Placement,
	): Promise<HerdrResult<string>> => {
		const made = await paneInNewTab(
			tab.workspaceId,
			viewerNode(label, target, context),
			rpc,
		);
		if (!made.ok) return made;
		const moved = await movePane(made.value, {tabId: tab.tabId, ...place}, rpc);
		if (moved.ok) return made;
		const dropped = await closePane(made.value, rpc);
		if (!dropped.ok) log.warn(describeFailure(dropped.failure));
		return moved;
	};

	/** A new viewer of `target` in `old`'s place: it joins `old`, which then closes. */
	const replaceViewer = async (
		label: ViewerLabel,
		target: ViewerTarget,
		old: string,
	): Promise<HerdrResult<string>> => {
		const made = await makeViewer(label, target, {
			target: old,
			split: 'right',
			ratio: 0.5,
		});
		if (!made.ok) return made;
		const closed = await closePane(old, rpc);
		return closed.ok ? made : closed;
	};

	/**
	 * Point the `role` viewer at `target`: a new viewer takes the old one's
	 * place, or the place beside the rail or agent viewer when the old one has
	 * gone (its `hc attach` exits when its terminal ends).
	 */
	const point = async (
		role: ViewerRole,
		target: ViewerTarget,
		panes: Set<string>,
	): Promise<HerdrResult<'unchanged' | 'replaced' | 'created'>> => {
		const old = viewers[role];
		const kept = old && panes.has(old.pane) ? old : null;
		if (kept?.target && sameTarget(kept.target, target))
			return succeeded('unchanged');

		if (kept) {
			const replaced = await replaceViewer(role, target, kept.pane);
			panes.delete(kept.pane);
			if (replaced.ok) {
				panes.add(replaced.value);
				viewers[role] = {pane: replaced.value, target};
				return succeeded('replaced');
			}

			// The old viewer closed meanwhile, as one does when its terminal
			// ends, and the new one is made where a missing one would be.
			if (!isAbsent(replaced.failure)) return replaced;
		}

		// The splits sat under the companion viewer that went, and would
		// stand in its place: they are made again under the new one.
		if (role === 'companion') {
			const closed = await closeSplitViewers();
			if (!closed.ok) return closed;
		}

		const agentViewer = viewers.agent && panes.has(viewers.agent.pane);
		const made = await makeViewer(role, target, {
			...(role === 'companion' && agentViewer
				? {target: viewers.agent!.pane, split: 'right'}
				: {
						target: tab.rail,
						split: plan ? splitDirection(plan) : 'right',
					}),
			ratio: 0.5,
		});
		if (!made.ok) return made;
		panes.add(made.value);
		viewers[role] = {pane: made.value, target};
		return succeeded('created');
	};

	/** Points each viewer in turn, and says which had to be made anew. */
	const pointAll = async (
		targets: ReadonlyArray<[ViewerRole, ViewerTarget]>,
		signal?: AbortSignal,
	): Promise<
		HerdrResult<{kind: 'done'; created: Set<ViewerRole>} | {kind: 'cancelled'}>
	> => {
		const panes = await present();
		if (!panes.ok) return panes;
		const created = new Set<ViewerRole>();
		for (const [role, target] of targets) {
			if (signal?.aborted) return succeeded({kind: 'cancelled'});
			const pointed = await point(role, target, panes.value);
			if (!pointed.ok) return pointed;
			if (pointed.value === 'created') created.add(role);
		}

		return succeeded({kind: 'done', created});
	};

	/** Points the viewers, then gives a new viewer's split the plan's sizes. */
	const pointAndSize = async (
		targets: ReadonlyArray<[ViewerRole, ViewerTarget]>,
		signal?: AbortSignal,
	): Promise<HerdrResult<'done' | 'cancelled'>> => {
		const pointed = await pointAll(targets, signal);
		if (!pointed.ok) return pointed;
		if (pointed.value.kind === 'cancelled') return succeeded('cancelled');
		// A replaced viewer keeps its slot's size; a new one split a pane in
		// two.
		if (pointed.value.created.size > 0) {
			const resized = await resize();
			if (!resized.ok) log.warn(describeFailure(resized.failure));
		}

		return succeeded('done');
	};

	async function closeSplitViewers(): Promise<HerdrResult<void>> {
		splitShape = null;
		shownSplits = [];
		while (splits.length > 0) {
			const closed = await closePane(splits[0]!.pane, rpc);
			if (!closed.ok) return closed;
			splits.shift();
		}

		return succeeded(undefined);
	}

	/**
	 * Point each split viewer on screen at its split's run now, in place.
	 * False when one has gone, and the splits must be made again.
	 */
	const retargetSplits = async (
		targets: readonly ViewerTarget[],
	): Promise<HerdrResult<boolean>> => {
		for (const [index, target] of targets.entries()) {
			const shown = splits[index]!;
			if (sameTarget(shown.target, target)) continue;
			const replaced = await replaceViewer('split', target, shown.pane);
			if (!replaced.ok) {
				return isAbsent(replaced.failure) ? succeeded(false) : replaced;
			}

			splits[index] = {...shown, pane: replaced.value, target};
		}

		return succeeded(true);
	};

	/**
	 * Show the splits in `listing` under the companion viewer, when it shows
	 * `space`'s main. Splits laid out as those on screen keep their panes,
	 * and only a pane whose split runs anew gets a new viewer; any other change
	 * makes them all again, each coming off main in the order it was made.
	 */
	const placeSplits = async (
		space: SpaceRef,
		listing: CompanionListing,
	): Promise<HerdrResult<'applied' | 'no-pane'>> => {
		const {companion} = viewers;
		const main = sessionNamesFor(space.key, space.repo).companion;
		if (
			listing.kind !== 'panes' ||
			companion?.target?.kind !== 'terminal' ||
			companion.target.session !== main
		) {
			const closed = await closeSplitViewers();
			return closed.ok ? succeeded('no-pane') : closed;
		}

		const wanted: Array<{pane: CompanionPane; target: ViewerTarget}> = [];
		for (const pane of listing.panes) {
			if (pane.split === null) continue;
			const target = await current(splitSessionName(main, pane.name));
			if (!target.ok) return target;
			if (target.value) wanted.push({pane, target: target.value});
		}

		const shape = JSON.stringify(
			wanted.map(({pane}) => [pane.name, pane.split, pane.size]),
		);
		const panes = await present();
		if (!panes.ok) return panes;
		if (
			shape === splitShape &&
			splits.every(split => panes.value.has(split.pane))
		) {
			const retargeted = await retargetSplits(wanted.map(({target}) => target));
			if (!retargeted.ok) return retargeted;
			if (retargeted.value) return succeeded('applied');
		}

		const closed = await closeSplitViewers();
		if (!closed.ok) return closed;
		const shares = splitShares(wanted.map(({pane}) => pane));
		for (const [index, {pane, target}] of wanted.entries()) {
			const made = await makeViewer('split', target, {
				target: companion.pane,
				split: pane.split ?? DEFAULT_SPLIT,
				ratio: shares[index] ?? 0.5,
			});
			if (!made.ok) return made;
			splits.push({name: pane.name, pane: made.value, target});
		}

		splitShape = shape;
		shownSplits = wanted.map(({pane}) => pane);
		const resized = await resize(true);
		return resized.ok ? succeeded('applied') : resized;
	};

	/**
	 * Show `space`'s main in the companion viewer as it runs now, which a
	 * restart changes, then its splits.
	 */
	const syncSpace = async (
		space: SpaceRef,
		listing: CompanionListing,
	): Promise<HerdrResult<'applied' | 'no-pane'>> => {
		if (viewers.companion && listing.kind === 'panes') {
			const main = await current(
				sessionNamesFor(space.key, space.repo).companion,
			);
			if (!main.ok) return main;
			if (main.value) {
				const pointed = await pointAndSize([['companion', main.value]]);
				if (!pointed.ok) return pointed;
			}
		}

		return placeSplits(space, listing);
	};

	/** Makes the viewers anew for `next`, which runs the other way. */
	const rebuild = async (next: PlannedLayout): Promise<HerdrResult<void>> => {
		const closed = await closeSplitViewers();
		if (!closed.ok) return closed;
		for (const role of ['agent', 'companion'] as const) {
			const viewer = viewers[role];
			viewers[role] = null;
			if (!viewer) continue;
			const dropped = await closePane(viewer.pane, rpc);
			if (!dropped.ok) return dropped;
		}

		plan = next;
		const made = await pointAll(blankViewers());
		if (!made.ok) return made;
		const resized = await resize();
		if (!resized.ok) return resized;
		const focused = await focusPane(tab.rail, rpc);
		if (!focused.ok) log.warn(describeFailure(focused.failure));
		return succeeded(undefined);
	};

	/**
	 * Makes empty viewers in place of any that closed, as one does when the
	 * terminal it showed ends. True when one was made, so the space is shown
	 * again.
	 */
	const restoreViewers = async (
		panes: Set<string>,
	): Promise<HerdrResult<boolean>> => {
		const lost = (['agent', 'companion'] as const).filter(role => {
			const viewer = viewers[role];
			return viewer && !panes.has(viewer.pane);
		});
		if (lost.length === 0) return succeeded(false);
		for (const role of lost) viewers[role] = null;
		if (lost.includes('companion')) {
			const closed = await closeSplitViewers();
			if (!closed.ok) return closed;
		}

		const made = await pointAll(blankViewers());
		if (!made.ok) return made;
		const focused = await focusPane(tab.rail, rpc);
		if (!focused.ok) log.warn(describeFailure(focused.failure));
		return succeeded(true);
	};

	/** Empty viewers for the roles that have none and the plan has room for. */
	const blankViewers = (): Array<[ViewerRole, ViewerTarget]> => {
		const blank: ViewerTarget = {kind: 'message', text: ''};
		const missing: Array<[ViewerRole, ViewerTarget]> = [];
		if (!viewers.agent) missing.push(['agent', blank]);
		if (!viewers.companion && plan?.hasCompanion)
			missing.push(['companion', blank]);
		return missing;
	};

	const hostOutcome = (result: HerdrResult<unknown>): HostOutcome =>
		result.ok ? {kind: 'done'} : outcomeOf(result.failure);

	const close = async (): Promise<HostOutcome> => {
		const closed = await closeSplitViewers();
		let first: HostOutcome = hostOutcome(closed);
		for (const viewer of Object.values(viewers)) {
			if (!viewer) continue;
			const dropped = await closePane(viewer.pane, rpc);
			if (!dropped.ok && first.kind === 'done')
				first = outcomeOf(dropped.failure);
		}

		return first;
	};

	return {
		...herdrSessionDefaults('herdr'),
		railRef: tab.rail,

		async layOut(inputs) {
			const measured = await glanceAtTab(tab.rail, rpc);
			if (!measured.ok) return measured;
			area = measured.value.area;
			plan = planLayout(area, inputs);
			const exported = await exportTab(tab.tabId, rpc);
			if (!exported.ok) return exported;
			// An earlier rail's split viewers showed whatever space it had on
			// screen; the first show makes the shown space's again.
			for (const pane of panesLabelled(exported.value, 'split')) {
				const closed = await closePane(pane, rpc);
				if (!closed.ok) return closed;
			}

			const found = viewersIn(exported.value, tab.rail);
			for (const role of ['agent', 'companion'] as const) {
				if (found[role]) viewers[role] = {pane: found[role], target: null};
			}

			const pointed = await pointAll(blankViewers());
			if (!pointed.ok) return pointed;
			const resized = await resize();
			if (!resized.ok) return resized;
			const focused = await focusPane(tab.rail, rpc);
			if (!focused.ok) log.warn(describeFailure(focused.failure));
			log.info(
				`Herdr tab ${tab.tabId}: rail ${tab.rail}, agent ${viewers.agent?.pane}, companion ${viewers.companion?.pane ?? '(none)'}`,
			);
			return succeeded(undefined);
		},

		async show(space, request): Promise<ShowOutcome> {
			const traceDone = startupTrace.current?.begin('attachment');
			const ensured = await ensureSpace(space, request, deps.runtime);
			if (ensured.kind === 'not-ready') {
				traceDone?.(
					ensured.outcome.kind === 'cancelled' ? 'cancelled' : 'failed',
				);
				return ensured.outcome;
			}

			const pointed = await showSpace(space, ensured.companion, request);
			if (!pointed.ok) {
				const reason = describeFailure(pointed.failure);
				log.error(`Failed to show ${space.key}: ${reason}`);
				traceDone?.('failed');
				return outcomeOf(pointed.failure);
			}

			if (pointed.value !== 'done') {
				traceDone?.(pointed.value === 'cancelled' ? 'cancelled' : 'failed');
				return pointed.value === 'cancelled'
					? {kind: 'cancelled'}
					: {kind: 'failed', reason: `${space.key} has no agent running`};
			}

			// A split that fails to show leaves the agent and companion shown;
			// splits that cannot be listed are closed, since those on screen
			// may be the space shown before.
			const listing = await deps.runtime.companionPanes.list(space);
			if (listing.kind === 'unavailable')
				log.warn(
					`Could not list the companion splits of ${space.key}: ${listing.reason}`,
				);
			const placed = await placeSplits(space, listing);
			if (!placed.ok) {
				log.warn(
					`Failed to show the companion splits of ${space.key}: ${describeFailure(placed.failure)}`,
				);
			}

			log.info(`Showing ${request.label ?? space.key}`);
			traceDone?.();
			return {kind: 'shown'};
		},

		forget(space: SpaceRef) {
			const sessions = sessionNamesFor(space.key, space.repo);
			for (const viewer of Object.values(viewers)) {
				const target = viewer?.target;
				if (
					target?.kind === 'terminal' &&
					(target.session === sessions.agent ||
						target.session === sessions.companion)
				)
					viewer!.target = null;
			}
		},

		async syncSplits(space, listing): Promise<SyncOutcome> {
			if (listing.kind === 'unavailable') return listing;
			const synced = await syncSpace(space, listing);
			if (synced.ok) return {kind: synced.value};
			log.warn(
				`Failed to show the companion splits of ${space.key}: ${describeFailure(synced.failure)}`,
			);
			return outcomeOf(synced.failure);
		},

		async closeSplits() {
			return hostOutcome(await closeSplitViewers());
		},

		async focus(role) {
			const pane = role === 'rail' ? tab.rail : viewers[role]?.pane;
			if (!pane) return {kind: 'done'};
			return hostOutcome(await focusPane(pane, rpc));
		},

		async showMessage(role, message) {
			if (role === 'companion' && !viewers.companion) return {kind: 'done'};
			if (role === 'companion') {
				const closed = await closeSplitViewers();
				if (!closed.ok) return outcomeOf(closed.failure);
			}

			return hostOutcome(
				await pointAndSize([[role, {kind: 'message', text: message}]]),
			);
		},

		async reconcile(zoomed, inputs) {
			const measured = await glanceAtTab(tab.rail, rpc);
			if (!measured.ok) return outcomeOf(measured.failure);
			const next = planLayout(measured.value.area, inputs);
			let rebuilt = false;
			if (!plan || plan.stacked === next.stacked) {
				plan = next;
				area = measured.value.area;
				if (!zoomed) {
					const restored = await restoreViewers(measured.value.panes);
					if (!restored.ok) return outcomeOf(restored.failure);
					rebuilt = restored.value;
					const resized = await resize();
					if (!resized.ok) return outcomeOf(resized.failure);
				}
			} else if (!zoomed) {
				// The viewers were split the way the old plan runs; ratios
				// cannot turn a row into a column, so they are made again.
				area = measured.value.area;
				const made = await rebuild(next);
				if (!made.ok) return outcomeOf(made.failure);
				rebuilt = true;
			}

			return {
				kind: 'reconciled',
				dimensions: railDimensions(),
				plan,
				companionColumns: null,
				rebuilt,
			};
		},

		watch(events) {
			const stopResize = watchRailResize(events);
			let seen = glanceSignature(area, []);
			let glancing = false;
			const timer = setInterval(() => {
				if (glancing) return;
				glancing = true;
				void glanceAtTab(tab.rail, rpc)
					.then(glanced => {
						if (!glanced.ok) return;
						const lost = (['agent', 'companion'] as const).filter(role => {
							const viewer = viewers[role];
							return viewer && !glanced.value.panes.has(viewer.pane);
						});
						const now = glanceSignature(glanced.value.area, lost);
						if (now === seen) return;
						seen = now;
						events.relayout?.();
					})
					.finally(() => {
						glancing = false;
					});
			}, deps.glanceIntervalMs);
			timer.unref();
			return () => {
				stopResize();
				clearInterval(timer);
			};
		},

		close,

		async relaunch() {
			return relaunchByClosing(close);
		},
	};

	/**
	 * Point the agent viewer, and the companion viewer when `companion` runs,
	 * at the space's programs as they run now. `no-agent` when the agent
	 * ended after it was ensured.
	 */
	async function showSpace(
		space: SpaceRef,
		companion: boolean,
		request: ShowRequest,
	): Promise<HerdrResult<'done' | 'cancelled' | 'no-agent'>> {
		const sessions = sessionNamesFor(space.key, space.repo);
		const agent = await current(sessions.agent);
		if (!agent.ok) return agent;
		if (!agent.value) return succeeded('no-agent');
		const targets: Array<[ViewerRole, ViewerTarget]> = [['agent', agent.value]];
		if (viewers.companion) {
			const main = companion
				? await current(sessions.companion)
				: succeeded(null);
			if (!main.ok) return main;
			targets.push([
				'companion',
				main.value ?? {kind: 'message', text: noCompanionMessage(space.key)},
			]);
		}

		return pointAndSize(targets, request.signal);
	}
}
