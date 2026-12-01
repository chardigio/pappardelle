// Setting up the rail's pane layout in the Herdr desktop app.
//
// The window renders the same plan the tmux and `herdr` layouts do: rail,
// agent viewer and companion viewer side by side, or rail over agent when the
// window is too narrow. Nothing here reattaches: the viewers are panes, and
// showing a space in them is `terminal.show` (see showInWindow in attach.ts).
//
// `pane.split` takes no size, so the plan's cells become `layout.resize`
// weights, set here once. Showing a space never resizes, so a border the
// person drags stays where they put it.
//
// The panes outlive this process, so a relaunch finds them here and reuses
// them instead of splitting again.
//
// The shown space's companion splits are panes split off the companion pane,
// each showing its split's terminal, and made again whenever the splits
// change.

import type {SplitDirection} from '../companion-splits.ts';
import type {Geometry, PlannedLayout} from '../layout-plan.ts';
import {createLogger} from '../logger.ts';
import {startupTrace} from '../startup-trace.ts';
import {drawFrame, listSpaces, type AppCli} from './app.ts';
import {
	closePaneInApp,
	findTerminalIn,
	findViewerPanes,
	fitExtent,
	focusPaneResult,
	locateResult,
	nameTab,
	ownTerminal,
	paneShare,
	showOwnTerminal,
	sizePaneInApp,
	splitHolding,
	splitPaneInApp,
	tabLayout,
	terminalCells,
	type AppNode,
} from './app-layout.ts';
import {
	describeFailure,
	failed,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import {showAndDraw} from './attach.ts';
import type {RailPanes} from './layout.ts';
import {planWeights, splitDirection} from './layout-setup.ts';
import {
	findTerminalsByLabels,
	labelTerminal,
	removeTerminal,
	terminalAt,
	VIEWER_LABEL,
	VIEWER_ROLE_LABEL,
	VIEWER_SPLIT_LABEL,
	type Core,
} from './terminals.ts';

const log = createLogger('herdr-app-layout');

export type DesktopLayoutDeps = {
	cli: AppCli;
	core: Core;
	/** `HC_TERMINAL_ID`: the rail's own terminal, which the viewers are labelled with. */
	terminalId: string | null;
	/** Where a forced frame's picture goes before it is thrown away. */
	frameFile: string;
};

/** The panes laid out in tab `tabId`, and the plan they were sized to. */
export type DesktopLayout = {
	panes: RailPanes;
	plan: PlannedLayout;
	tabId: string;
};

function setupFailure(message: string): HerdrResult<never> {
	return failed(
		reportedFailure({source: 'herdr-app', call: 'setup', code: null, message}),
	);
}

/**
 * Split `source` and label the new pane's terminal as one of the rail's
 * viewers. The split takes the keyboard, so the rail gets it back.
 */
async function makeViewer(
	source: string,
	direction: 'right' | 'down',
	role: 'agent' | 'companion',
	rail: {pane: string; terminal: string},
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<string>> {
	const viewer = await splitPaneInApp(source, direction, deps.cli);
	if (!viewer.ok) return viewer;
	const focused = await focusPaneResult(rail.pane, deps.cli);
	if (!focused.ok) log.warn(describeFailure(focused.failure));
	const labelled = await labelTerminal(
		viewer.value.terminalId,
		{[VIEWER_LABEL]: rail.terminal, [VIEWER_ROLE_LABEL]: role},
		deps.core,
	);
	if (labelled.ok) return succeeded(viewer.value.paneId);

	// Unlabelled, a relaunch cannot tell this pane from one the person made,
	// so it is closed rather than left to be adopted by guesswork.
	const closed = await closePaneInApp(viewer.value.paneId, deps.cli);
	if (!closed.ok) {
		log.warn(
			`Could not close the unlabelled ${role} viewer ${viewer.value.paneId}: ${describeFailure(closed.failure)}`,
		);
	}

	return labelled;
}

export async function closeViewers(
	panes: ReadonlyArray<string | null>,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	for (const pane of panes) {
		if (!pane) continue;
		const closed = await closePaneInApp(pane, cli);
		if (!closed.ok) return closed;
	}

	return succeeded(undefined);
}

type Measured = {share: Geometry; cells: Geometry};

/** What pane `pane` draws of its own terminal, and its share of the tab. */
async function measure(
	tree: AppNode,
	pane: string,
	core: Core,
): Promise<HerdrResult<Measured>> {
	const share = paneShare(tree, pane);
	const terminal = ownTerminal(tree, pane);
	if (!share || !terminal) {
		return setupFailure(`pane ${pane} is not in the rail's tab`);
	}

	const cells = await terminalCells(terminal, core);
	return cells.ok ? succeeded({share, cells: cells.value}) : cells;
}

/** The tab's layout once the window has drawn what was asked of it. */
async function drawnTab(
	tabId: string,
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<AppNode>> {
	const drawn = await drawFrame(deps.cli, deps.frameFile);
	return drawn.ok ? tabLayout(tabId, deps.core) : drawn;
}

type Panes = {agent: string | null; companion: string | null};

/**
 * Makes the viewers `plan` has room for, split the way it runs: viewers laid
 * out the other way round, or a companion it has no room for, make way.
 */
async function arrange(
	plan: PlannedLayout,
	tree: AppNode,
	found: Panes,
	rail: {pane: string; terminal: string},
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<RailPanes>> {
	const direction = splitDirection(plan);
	let {agent, companion} = found;
	if (agent && splitHolding(tree, agent) !== direction) {
		const closed = await closeViewers([agent, companion], deps.cli);
		if (!closed.ok) return closed;
		agent = null;
		companion = null;
	}

	if (companion && !plan.hasCompanion) {
		const closed = await closeViewers([companion], deps.cli);
		if (!closed.ok) return closed;
		companion = null;
	}

	if (!agent) {
		const made = await makeViewer(rail.pane, direction, 'agent', rail, deps);
		if (!made.ok) return made;
		agent = made.value;
	}

	if (plan.hasCompanion && !companion) {
		const made = await makeViewer(agent, 'right', 'companion', rail, deps);
		if (!made.ok) return made;
		companion = made.value;
	}

	return succeeded({rail: rail.pane, agent, companion});
}

/**
 * The columns the window's padding and divider take from each pane across,
 * as measured at zoom 1, for a window whose own margin was never measured.
 */
const ASSUMED_MARGIN_COLS = 4.6;

/**
 * A margin carried over rather than measured may be off by a column or so;
 * a stacked window goes side by side only with more to spare than that, so
 * that a relaunch in the same window keeps its panes.
 */
const UNSTACK_SPARE_COLS = 2;

/** On the rail's own terminal: the margin last measured across this window. */
export const VIEWER_MARGIN_LABEL = 'pappardelle.viewer-margin';

/** Panes measured so far in one setup, along each way. */
type History = {cols: Measured[]; rows: Measured[]};

type Fitted = {
	plan: PlannedLayout;
	/** What each pane loses along the way the plan runs. */
	margin: number;
	/** What each pane loses across, when the panes there could tell. */
	acrossMargin: number | null;
};

/**
 * The plan for the cells the panes can really have, worked out the same way
 * whatever is on screen. The plan is made for a tmux window: three panes
 * side by side get its columns less two borders, so the columns given are
 * what three panes across would draw, plus two. Side by side, that is what
 * they draw; with fewer across (rail alone, or rail over agent), each one
 * missing would have lost one more margin. Down, the rows are what the panes
 * there draw plus a border between each two.
 */
function planOnScreen(
	tree: AppNode,
	measured: ReadonlyMap<string, Measured>,
	panes: {rail: string; agent: string | null},
	history: History,
	knownMargin: number | null,
	planFor: (tab: Geometry) => PlannedLayout,
): Fitted {
	const {rail, agent} = panes;
	const holding = agent ? splitHolding(tree, agent) : null;
	const along = (way: 'right' | 'down') =>
		[...measured.entries()]
			.filter(([pane]) => pane === rail || holding === way)
			.map(([, one]) => one);
	const across = along('right');
	const down = along('down');
	// Panes measured earlier in this setup, at other shares, tell the
	// margin apart from the extent when those on screen share alike.
	const fit = (now: Measured[], way: 'cols' | 'rows') => {
		const all = [...history[way], ...now];
		const shares = new Set(all.map(one => one.share[way]));
		return shares.size > 1
			? fitExtent(
					all.map(one => ({share: one.share[way], cells: one.cells[way]})),
				).margin
			: null;
	};

	const acrossMargin = fit(across, 'cols');
	const downMargin = fit(down, 'rows');
	history.cols.push(...across);
	history.rows.push(...down);
	const margin = acrossMargin ?? knownMargin ?? ASSUMED_MARGIN_COLS;
	const drawn = (panes: Measured[], way: 'cols' | 'rows') =>
		panes.reduce((sum, one) => sum + one.cells[way], 0);
	const stacked = down.length > 1;
	const cols =
		drawn(across, 'cols') -
		(3 - across.length) * margin +
		2 -
		(stacked && acrossMargin === null ? UNSTACK_SPARE_COLS : 0);
	const rows = drawn(down, 'rows') + down.length - 1;
	const plan = planFor({cols: Math.round(cols), rows});
	return {
		plan,
		margin: plan.stacked ? (downMargin ?? 0) : margin,
		acrossMargin,
	};
}

/** Each of `panes` measured in `tree`. */
async function measureAll(
	tree: AppNode,
	panes: ReadonlyArray<string | null>,
	core: Core,
): Promise<HerdrResult<Map<string, Measured>>> {
	const measured = new Map<string, Measured>();
	for (const pane of panes) {
		if (!pane) continue;
		const one = await measure(tree, pane, core);
		if (!one.ok) return one;
		measured.set(pane, one.value);
	}

	return succeeded(measured);
}

/** The margin an earlier rail measured across this window, if any. */
async function rememberedMargin(
	railTerminal: string,
	core: Core,
): Promise<number | null> {
	const rail = await terminalAt(railTerminal, core);
	const value = rail.ok
		? Number.parseFloat(rail.value.labels[VIEWER_MARGIN_LABEL] ?? '')
		: Number.NaN;
	return Number.isFinite(value) ? value : null;
}

const sameShape = (a: PlannedLayout, b: PlannedLayout) =>
	a.stacked === b.stacked && a.hasCompanion === b.hasCompanion;

async function buildDesktopLayout(
	planFor: (tab: Geometry) => PlannedLayout,
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<DesktopLayout>> {
	const located = await locateResult(deps.terminalId ?? undefined, deps.cli);
	if (!located.ok) return located;
	const location = located.value;
	// `locateResult` finds nothing without a terminal id, so one is set here.
	const railTerminal = deps.terminalId;
	if (!location || !railTerminal) {
		return setupFailure('this process is not a pane in the Herdr window');
	}

	// An earlier rail's split viewers showed whatever space it had on screen,
	// and would be measured as if they were the companion's; the first show
	// makes the shown space's again.
	const leftSplits = await closeSplitViewersOf(railTerminal, deps);
	if (!leftSplits.ok) return leftSplits;
	await endMessagesOf(railTerminal, deps.core);

	// A listing that could not be read says nothing about which viewers
	// exist, and splitting anyway would stack a second pair beside the first.
	const existing = await findViewerPanes(railTerminal, deps);
	if (!existing.ok) return existing;
	const rail = {pane: location.paneId, terminal: railTerminal};

	// A relaunch finds the panes an earlier run labelled. An empty entry means
	// that viewer does not exist yet, not that the tab is bare: a person's own
	// panes sit here too, and those are left alone. A viewer may still show
	// a space; it goes back to its own terminal so that every pane draws one
	// whose size can be read. A show applies at the next frame, and a second
	// one before it would cancel the first.
	let panes: Panes = {
		agent: existing.value.agent || null,
		companion: existing.value.companion || null,
	};
	let laidOut: RailPanes;
	for (const pane of [panes.agent, panes.companion]) {
		if (!pane) continue;
		const shown = await showOwnTerminal(pane, deps.cli);
		const drawn = shown.ok ? await drawFrame(deps.cli, deps.frameFile) : shown;
		if (!drawn.ok) return drawn;
	}

	// The window says nothing of its size in cells, so the panes there are
	// measured to choose the shape by, and measured again once made for it:
	// a shape the second measure contradicts is made once more.
	const remembered = await rememberedMargin(railTerminal, deps.core);
	let knownMargin = remembered;
	const history: History = {cols: [], rows: []};
	let tree = await drawnTab(location.tabId, deps);
	if (!tree.ok) return tree;
	const onScreen = async (drawn: AppNode): Promise<HerdrResult<Fitted>> => {
		const measured = await measureAll(
			drawn,
			[rail.pane, panes.agent, panes.companion],
			deps.core,
		);
		if (!measured.ok) return measured;
		const fitted = planOnScreen(
			drawn,
			measured.value,
			{rail: rail.pane, agent: panes.agent},
			history,
			knownMargin,
			planFor,
		);
		knownMargin = fitted.acrossMargin ?? knownMargin;
		return succeeded(fitted);
	};

	const first = await onScreen(tree.value);
	if (!first.ok) return first;
	let target = first.value.plan;
	let fitted: Fitted;
	for (let attempt = 1; ; attempt++) {
		const arranged = await arrange(target, tree.value, panes, rail, deps);
		if (!arranged.ok) return arranged;
		laidOut = arranged.value;
		panes = laidOut;
		tree = await drawnTab(location.tabId, deps);
		if (!tree.ok) return tree;
		const again = await onScreen(tree.value);
		if (!again.ok) return again;
		fitted = again.value;
		if (sameShape(fitted.plan, target) || attempt === 2) break;
		target = fitted.plan;
	}

	const plan = sameShape(fitted.plan, target) ? fitted.plan : target;
	for (const [pane, cells] of planWeights(plan, laidOut)) {
		const sized = await sizePaneInApp(pane, cells + fitted.margin, deps.cli);
		if (!sized.ok) log.warn(describeFailure(sized.failure));
	}

	if (knownMargin !== null && knownMargin !== remembered) {
		const labelled = await labelTerminal(
			railTerminal,
			{[VIEWER_MARGIN_LABEL]: knownMargin.toFixed(2)},
			deps.core,
		);
		if (!labelled.ok) log.warn(describeFailure(labelled.failure));
	}

	// The rail keeps the keyboard, as the tmux layout leaves it, and the frame
	// applies the focus and the sizes while the window is off screen.
	const focused = await focusPaneResult(rail.pane, deps.cli);
	const framed = await drawFrame(deps.cli, deps.frameFile);
	const named = await nameTab(location.tabId, 'pappardelle', deps.cli);
	for (const step of [focused, framed, named]) {
		if (!step.ok) log.warn(describeFailure(step.failure));
	}

	log.info(
		`Herdr window: ${plan.stacked ? 'stacked' : 'side by side'} (margin ${fitted.margin.toFixed(1)} ${plan.stacked ? 'rows' : 'cols'}), rail ${rail.pane}, agent ${laidOut.agent}, companion ${laidOut.companion ?? '(none)'}, in space ${location.spaceId}, tab ${location.tabId}`,
	);
	return succeeded({panes: laidOut, plan, tabId: location.tabId});
}

/** Close the split viewers labelled with `railTerminal` that the window still draws. */
async function closeSplitViewersOf(
	railTerminal: string,
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<void>> {
	const found = await findTerminalsByLabels(
		{[VIEWER_LABEL]: railTerminal, [VIEWER_ROLE_LABEL]: 'split'},
		{},
		deps.core,
	);
	if (!found.ok) return found;
	if (found.value.length === 0) return succeeded(undefined);
	const spaces = await listSpaces(deps.cli);
	if (!spaces.ok) return spaces;
	return closeViewers(
		found.value.map(
			terminal =>
				findTerminalIn(spaces.value, terminal.address)?.paneId ?? null,
		),
		deps.cli,
	);
}

/** End the messages an earlier rail left for its viewers to show. */
async function endMessagesOf(railTerminal: string, core: Core): Promise<void> {
	const found = await findTerminalsByLabels(
		{[VIEWER_LABEL]: railTerminal, [VIEWER_ROLE_LABEL]: 'message'},
		{all: true},
		core,
	);
	if (!found.ok) {
		log.warn(describeFailure(found.failure));
		return;
	}

	for (const terminal of found.value) {
		const removed = await removeTerminal(terminal, core);
		if (removed.kind !== 'killed')
			log.warn(`Could not end a viewer message: ${removed.reason}`);
	}
}

/** The weight of node `id` among its siblings. */
function weightOf(node: AppNode, id: string): number | null {
	if (node.id === id) return node.weight;
	if (node.kind !== 'split') return null;
	for (const child of node.children) {
		const found = weightOf(child, id);
		if (found !== null) return found;
	}

	return null;
}

export type SplitViewerDeps = DesktopLayoutDeps & {
	tabId: string;
	railTerminal: string;
};

/**
 * Split main's pane for the companion split `split`, show the split's
 * terminal in the new pane and size it to the cells `split.cells` gives for
 * the margin, along the way it comes off.
 *
 * Main and the split share main's weight among its siblings, so the panes
 * beside them keep their sizes. Each draws its share less the cells its
 * padding and divider take; that margin is what main lost beyond the
 * split's own cells.
 */
export async function addSplitViewer(
	main: {pane: string; address: string},
	split: {
		name: string;
		direction: SplitDirection;
		address: string;
		cells: (margin: number) => number;
	},
	deps: SplitViewerDeps,
): Promise<HerdrResult<string>> {
	const way = split.direction === 'right' ? 'cols' : 'rows';
	const before = await terminalCells(main.address, deps.core);
	if (!before.ok) return before;
	const made = await splitPaneInApp(main.pane, split.direction, deps.cli);
	if (!made.ok) return made;
	const {paneId} = made.value;
	const labelled = await labelTerminal(
		made.value.terminalId,
		{
			[VIEWER_LABEL]: deps.railTerminal,
			[VIEWER_ROLE_LABEL]: 'split',
			[VIEWER_SPLIT_LABEL]: split.name,
		},
		deps.core,
	);
	const shown = labelled.ok
		? await showAndDraw(split.address, paneId, deps)
		: labelled;
	if (!shown.ok) {
		// Unlabelled or empty, a relaunch could not tell it from the
		// person's own pane.
		const closed = await closePaneInApp(paneId, deps.cli);
		if (!closed.ok) log.warn(describeFailure(closed.failure));
		return shown;
	}

	const mainCells = await terminalCells(main.address, deps.core);
	if (!mainCells.ok) return mainCells;
	const splitCells = await terminalCells(split.address, deps.core);
	if (!splitCells.ok) return splitCells;
	const tree = await tabLayout(deps.tabId, deps.core);
	if (!tree.ok) return tree;
	const total =
		(weightOf(tree.value, main.pane) ?? 0) +
		(weightOf(tree.value, paneId) ?? 0);
	const margin = Math.max(
		0,
		before.value[way] - mainCells.value[way] - splitCells.value[way],
	);
	const whole = before.value[way] + margin;
	const cells = Math.min(split.cells(margin), before.value[way] - 1);
	for (const [pane, share] of [
		[main.pane, before.value[way] - cells],
		[paneId, cells + margin],
	] as const) {
		const sized = await sizePaneInApp(pane, (total * share) / whole, deps.cli);
		if (!sized.ok) log.warn(describeFailure(sized.failure));
	}

	const drawn = await drawFrame(deps.cli, deps.frameFile);
	return drawn.ok ? succeeded(paneId) : drawn;
}

/**
 * The rail's own pane plus its viewer panes, laid out and sized to the plan
 * `planFor` makes for the size of the rail's tab.
 */
export async function setupDesktopLayout(
	planFor: (tab: Geometry) => PlannedLayout,
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<DesktopLayout>> {
	const done = startupTrace.current?.begin('layout-setup');
	const built = await buildDesktopLayout(planFor, deps);
	if (!built.ok) {
		log.error(
			`Failed to set up the Herdr window layout: ${describeFailure(built.failure)}`,
		);
		done?.('failed');
		return built;
	}

	done?.();
	return built;
}
