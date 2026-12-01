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

type Fitted = {plan: PlannedLayout; margin: number; rail: Measured};

/**
 * The plan for the cells the panes can really have. Each pane draws its share
 * of the tab less a margin for its padding and divider; measured at their
 * shares along `way` (with any `earlier` measures of this window), the panes
 * give the tab's extent and that margin. The cells left to them, with tmux's
 * one border between two, are what the plan is made for.
 */
async function fitPlan(
	tree: AppNode,
	panes: ReadonlyArray<string | null>,
	way: 'cols' | 'rows',
	earlier: readonly Measured[],
	planFor: (tab: Geometry) => PlannedLayout,
	core: Core,
): Promise<HerdrResult<Fitted>> {
	const measured: Measured[] = [];
	for (const pane of panes) {
		if (!pane) continue;
		const one = await measure(tree, pane, core);
		if (!one.ok) return one;
		measured.push(one.value);
	}

	const {extent, margin} = fitExtent(
		[...earlier, ...measured].map(m => ({
			share: m.share[way],
			cells: m.cells[way],
		})),
	);
	const count = measured.length;
	const rail = measured[0]!;
	const plan = planFor({
		...rail.cells,
		[way]: Math.round(extent - count * margin + count - 1),
	});
	return succeeded({plan, margin, rail});
}

const wayOf = (plan: PlannedLayout) => (plan.stacked ? 'rows' : 'cols');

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
	// measured to choose the shape by. A rail on its own cannot tell its margin,
	// so the panes made for that shape are measured again, and a shape the
	// second measure contradicts is made once more.
	let tree = await drawnTab(location.tabId, deps);
	if (!tree.ok) return tree;
	const way =
		panes.agent && splitHolding(tree.value, panes.agent) === 'down'
			? 'rows'
			: 'cols';
	const first = await fitPlan(
		tree.value,
		[rail.pane, panes.agent, panes.companion],
		way,
		[],
		planFor,
		deps.core,
	);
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
		const again = await fitPlan(
			tree.value,
			[rail.pane, panes.agent, panes.companion],
			wayOf(target),
			[first.value.rail],
			planFor,
			deps.core,
		);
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

	// The rail keeps the keyboard, as the tmux layout leaves it, and the frame
	// applies the focus and the sizes while the window is off screen.
	const focused = await focusPaneResult(rail.pane, deps.cli);
	const framed = await drawFrame(deps.cli, deps.frameFile);
	const named = await nameTab(location.tabId, 'pappardelle', deps.cli);
	for (const step of [focused, framed, named]) {
		if (!step.ok) log.warn(describeFailure(step.failure));
	}

	log.info(
		`Herdr window: ${plan.stacked ? 'stacked' : 'side by side'} (margin ${fitted.margin.toFixed(1)} ${wayOf(plan)}), rail ${rail.pane}, agent ${laidOut.agent}, companion ${laidOut.companion ?? '(none)'}, in space ${location.spaceId}, tab ${location.tabId}`,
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
