import path from 'node:path';
import {test, expect} from 'bun:test';
import {teardown} from '../../test/helpers/teardown.ts';
import {fakeWindow} from '../../test/helpers/fake-herdr-window.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {terminalCore} from '../../test/helpers/fake-terminal-core.ts';
import {INPUTS} from '../../test/helpers/host-contract.ts';
import {
	planLayout,
	type Geometry,
	type LayoutInputs,
	type PlannedLayout,
} from '../layout-plan.ts';
import type {PaneWidths} from '../layout-sizing.ts';
import {
	findTerminalIn,
	fitExtent,
	showTerminalResult,
	viewerPanesAmong,
} from './app-layout.ts';
import {setupDesktopLayout, type DesktopLayout} from './app-layout-setup.ts';
import {CoreConnection} from './client.ts';
import {describeFailure, succeeded} from './failure.ts';
import {
	labelTerminal,
	VIEWER_LABEL,
	VIEWER_ROLE_LABEL,
	type Core,
} from './terminals.ts';
import {parseSpaces, type AppSpace} from './app.ts';

// A window shaped like the real one: spaces hold tabs, and a tab holds panes,
// each pane being a terminal.
const space = (
	id: string,
	name: string,
	tabs: Array<{id: string; terminals: Array<[string, string]>}>,
): AppSpace => ({
	id,
	name,
	folder: null,
	machine: null,
	active: false,
	tabs: tabs.map(tab => ({
		id: tab.id,
		name: tab.id,
		active: false,
		settled: false,
		terminals: tab.terminals.map(([terminal, pane]) => ({
			terminal,
			pane,
			status: null,
			app: null,
			name: null,
		})),
	})),
});

// The rail's tab holds all three panes: rail, agent viewer, companion viewer.
// A second tab exists to stand for a tab the person made themselves.
const SPACES: AppSpace[] = [
	space('spA', 'repo', [
		{
			id: 'tbRail',
			terminals: [
				['t1', 'p1'],
				['t8', 'p8'],
				['t9', 'p9'],
			],
		},
		{id: 'tbTheirs', terminals: [['t2', 'p2']]},
	]),
	space('spB', 'other', [{id: 'tbB', terminals: [['t7', 'p7']]}]),
];

test('findTerminalIn locates a terminal by its address', () => {
	expect(findTerminalIn(SPACES, 't9')).toStrictEqual({
		spaceId: 'spA',
		tabId: 'tbRail',
		paneId: 'p9',
	});
	expect(findTerminalIn(SPACES, 't7')).toStrictEqual({
		spaceId: 'spB',
		tabId: 'tbB',
		paneId: 'p7',
	});
});

test('findTerminalIn returns null for a terminal the window does not show', () => {
	expect(findTerminalIn(SPACES, 't404')).toBe(null);
	expect(findTerminalIn([], 't1')).toBe(null);
});

// The panes the layout may reuse are the ones it labelled. A pane the person
// split carries no such label, so it is never adopted -- that is the whole
// point of the label.
test('viewerPanesAmong returns the labelled viewers by role', () => {
	expect(
		viewerPanesAmong(
			[
				{address: 't8', labels: {[VIEWER_ROLE_LABEL]: 'agent'}},
				{address: 't9', labels: {[VIEWER_ROLE_LABEL]: 'companion'}},
			],
			address => ({paneId: `p-${address}`}),
		),
	).toStrictEqual({agent: 'p-t8', companion: 'p-t9'});
});

// Roles are independent: a space with only an agent viewer still lays out.
test('viewerPanesAmong leaves a missing role empty', () => {
	expect(
		viewerPanesAmong(
			[{address: 't8', labels: {[VIEWER_ROLE_LABEL]: 'agent'}}],
			address => ({paneId: `p-${address}`}),
		),
	).toStrictEqual({agent: 'p-t8', companion: ''});
	expect(viewerPanesAmong([], () => ({paneId: 'p'}))).toStrictEqual({
		agent: '',
		companion: '',
	});
});

// A labelled terminal that is no longer drawn in a pane cannot be shown into,
// so it counts as missing and the caller splits a fresh viewer.
test('viewerPanesAmong drops a viewer the window no longer shows', () => {
	expect(
		viewerPanesAmong(
			[
				{address: 't8', labels: {[VIEWER_ROLE_LABEL]: 'agent'}},
				{address: 't9', labels: {[VIEWER_ROLE_LABEL]: 'companion'}},
			],
			address => (address === 't9' ? null : {paneId: 'p-t8'}),
		),
	).toStrictEqual({agent: 'p-t8', companion: ''});
});

/** A core whose first terminal is the rail's, with spares for the panes the window splits. */
async function windowCore(base: Core | null = null) {
	if (base) return base;
	const {core} = await terminalCore(
		Array.from({length: 8}, (_, index) => ({
			name: `pane-${index}`,
			cwd: '/',
			state: 'live' as const,
			labels: {},
		})),
	);
	return core;
}

async function layOut(
	window: ReturnType<typeof fakeWindow>,
	planFor: (tab: Geometry) => PlannedLayout,
	base: Core | null = null,
) {
	const laidOut = await setupDesktopLayout(planFor, {
		cli: window.cli,
		core: window.core(await windowCore(base)),
		terminalId: 't1',
		frameFile: path.join(tempDir('frame-'), 'frame.png'),
	});
	if (!laidOut.ok) throw new Error(describeFailure(laidOut.failure));
	return laidOut.value;
}

const planned =
	(inputs: Partial<LayoutInputs> = {}) =>
	(tab: Geometry) =>
		planLayout(tab, {...INPUTS, ...inputs});

/** Each pane's cells beside the plan's, along the way the panes run. */
function measuredAgainstPlan(
	window: ReturnType<typeof fakeWindow>,
	{panes, plan}: DesktopLayout,
) {
	const cells = window.cells();
	const along = (pane: string | null) => {
		const measured = pane ? cells.get(pane) : undefined;
		if (!measured) return null;
		return plan.stacked ? measured.rows : measured.cols;
	};

	return {
		measured: [along(panes.rail), along(panes.agent), along(panes.companion)],
		planned: plan.stacked
			? [plan.listHeight, plan.agentHeight, null]
			: [plan.listWidth, plan.agentWidth, plan.companionWidth],
	};
}

function expectWithinACell(
	measured: Array<number | null>,
	planned: Array<number | null>,
) {
	expect(measured.map(cells => cells === null)).toEqual(
		planned.map(cells => cells === null),
	);
	for (const [index, cells] of measured.entries()) {
		if (cells === null) continue;
		expect(Math.abs(cells - planned[index]!)).toBeLessThanOrEqual(1);
	}
}

// The window's panes take the plan's columns, configured ones included: the
// weights are the plan's cells, so a rail configured at 30 columns is drawn
// 30 wide, not at a quarter of the window.
for (const paneWidths of [
	{},
	{rail: 30},
	{rail: '15%', companion: 70},
] satisfies PaneWidths[]) {
	test(`a 200-column window draws the plan's columns for widths ${JSON.stringify(paneWidths)}`, async () => {
		const window = fakeWindow(new Set(), {size: {cols: 200, rows: 50}});
		const laidOut = await layOut(window, planned({paneWidths}));
		expect(laidOut.plan.stacked).toBe(false);
		const {measured, planned: plan} = measuredAgainstPlan(window, laidOut);
		expectWithinACell(measured, plan);
	});
}

test('an 80-column window stacks the agent under the rail with no companion', async () => {
	const window = fakeWindow(new Set(), {size: {cols: 80, rows: 40}});
	const laidOut = await layOut(window, planned());

	expect(laidOut.plan.stacked).toBe(true);
	expect(laidOut.panes.companion).toBe(null);
	expect(window.panes()).toEqual(['p1', laidOut.panes.agent]);
	expect(window.splitOf(laidOut.panes.agent)).toBe('down');
	const {measured, planned: plan} = measuredAgainstPlan(window, laidOut);
	expectWithinACell(measured, plan);
	// The splits took the keyboard; the rail has it back.
	expect(window.focused()).toBe('p1');
});

// Three panes side by side in a 96-column window draw 84 columns between
// them, too few for the plan's side-by-side layout.
test('a window a little wider than the stacking width stacks, and a relaunch there keeps its panes', async () => {
	const window = fakeWindow(new Set(), {size: {cols: 96, rows: 40}});
	const core = await windowCore();
	const laidOut = await layOut(window, planned(), core);

	expect(laidOut.plan.stacked).toBe(true);
	expect(window.panes()).toEqual(['p1', laidOut.panes.agent]);
	expect(window.splitOf(laidOut.panes.agent)).toBe('down');
	const {measured, planned: plan} = measuredAgainstPlan(window, laidOut);
	expectWithinACell(measured, plan);

	const relaunched = await layOut(window, planned(), core);
	expect(relaunched.plan.stacked).toBe(true);
	expect(relaunched.panes).toEqual(laidOut.panes);
});

// Side by side, the window's 100 columns leave the three panes the 88 the
// plan's 90-column layout gives them.
test('a window just wide enough side by side stays side by side across relaunches', async () => {
	const window = fakeWindow(new Set(), {size: {cols: 200, rows: 40}});
	const core = await windowCore();
	await layOut(window, planned(), core);
	window.resize({cols: 100, rows: 40});

	const first = await layOut(window, planned(), core);
	expect(first.plan.stacked).toBe(false);
	const second = await layOut(window, planned(), core);
	expect(second.plan.stacked).toBe(false);
	expect(second.panes).toEqual(first.panes);
});

// Measured in the isolated Herdr window: a 26 : 42 : 43 row drew 23, 40 and
// 41 columns.
test('fitExtent finds the margin each pane loses', () => {
	const {extent, margin} = fitExtent([
		{share: 26 / 111, cells: 23},
		{share: 42 / 111, cells: 40},
		{share: 43 / 111, cells: 41},
	]);
	expect(Math.round(extent)).toBe(118);
	expect(margin).toBeCloseTo(4.6, 1);
	expect(fitExtent([{share: 1, cells: 113}])).toEqual({
		extent: 113,
		margin: 0,
	});
});

test('a plan with no room for the companion leaves no companion pane, even one an earlier run made', async () => {
	const window = fakeWindow(new Set(), {size: {cols: 200, rows: 50}});
	const core = await windowCore();
	const first = await layOut(window, planned(), core);
	expect(first.panes.companion).not.toBe(null);

	// The plan's 76 columns, plus the four each of the two panes loses.
	window.resize({cols: 84, rows: 40});
	const dropped: PlannedLayout = {
		direction: 'horizontal',
		stacked: false,
		listWidth: 15,
		agentWidth: 61,
		companionWidth: null,
		listHeight: null,
		agentHeight: null,
		hasCompanion: false,
	};
	const second = await layOut(window, () => dropped, core);
	expect(second.panes).toEqual({
		rail: 'p1',
		agent: first.panes.agent,
		companion: null,
	});
	expect(window.panes()).toEqual(['p1', first.panes.agent]);
	const {measured, planned: plan} = measuredAgainstPlan(window, second);
	expectWithinACell(measured, plan);
});

test('a relaunch that finds only the agent viewer adds the companion beside it', async () => {
	const window = fakeWindow(new Set(), {size: {cols: 200, rows: 50}});
	const core = await windowCore();
	// An earlier run's agent viewer, with no companion beside it.
	await window.cli([
		'do',
		'pane.split',
		'--direction',
		'right',
		'--pane',
		'p1',
	]);
	const labelled = await labelTerminal(
		't2',
		{[VIEWER_LABEL]: 't1', [VIEWER_ROLE_LABEL]: 'agent'},
		core,
	);
	expect(labelled.ok).toBe(true);

	const laidOut = await layOut(window, planned(), core);
	expect(laidOut.panes.agent).toBe('p2');
	expect(laidOut.panes.companion).not.toBe(null);
	expect(window.panes()).toEqual(['p1', 'p2', laidOut.panes.companion!]);
	const {measured, planned: plan} = measuredAgainstPlan(window, laidOut);
	expectWithinACell(measured, plan);
});

test('a relaunch in a window widened past stacking lays the viewers out side by side', async () => {
	const window = fakeWindow(new Set(), {size: {cols: 80, rows: 40}});
	const core = await windowCore();
	const stacked = await layOut(window, planned(), core);
	expect(stacked.plan.stacked).toBe(true);

	window.resize({cols: 200, rows: 50});
	const wide = await layOut(window, planned(), core);
	// The window's size is read back from the rail's pane and its share.
	expect(wide.plan.stacked).toBe(false);
	expect(window.panes()).toEqual([
		'p1',
		wide.panes.agent,
		wide.panes.companion!,
	]);
	expect(window.splitOf(wide.panes.agent)).toBe('right');
	const {measured, planned: plan} = measuredAgainstPlan(window, wide);
	expectWithinACell(measured, plan);
});

test('a viewer listing that fails leaves the window without new panes', async () => {
	const window = fakeWindow();
	// No core answers here, so the viewers' labels cannot be listed.
	const core = new CoreConnection({
		socket: path.join(tempDir('hcdown-'), 'core.sock'),
		start: async () => succeeded(undefined),
	});
	teardown(() => {
		core.close();
	});

	const laidOut = await setupDesktopLayout(planned(), {
		cli: window.cli,
		core: window.core(core),
		terminalId: 't1',
		frameFile: path.join(tempDir('frame-'), 'frame.png'),
	});
	expect(laidOut.ok).toBe(false);
	expect(window.panes()).toEqual(['p1']);
});

test('showTerminalResult fails when the window refuses terminal.show', async () => {
	const refused = await showTerminalResult(
		't9',
		'p1',
		fakeWindow(new Set(['terminal.show'])).cli,
	);
	expect(refused.ok).toBe(false);
	const shown = await showTerminalResult('t9', 'p1', fakeWindow().cli);
	expect(shown.ok).toBe(true);
});

test('a listing whose terminal names no pane is not read as a window', () => {
	const listing = (terminal: Record<string, unknown>) => [
		{
			id: 'sp1',
			name: 'repo',
			tabs: [{id: 'tb1', name: 'rail', terminals: [terminal]}],
		},
	];

	expect(typeof parseSpaces(listing({terminal: 't1'}))).toBe('string');
	expect(
		typeof parseSpaces(listing({terminal: 't1', pane: 'p1', sub_agents: 3})),
	).toBe('string');

	const parsed = parseSpaces(
		listing({terminal: 't1', pane: 'p1', sub_agents: []}),
	);
	expect(
		typeof parsed === 'string' ? parsed : findTerminalIn(parsed, 't1'),
	).toEqual({spaceId: 'sp1', tabId: 'tb1', paneId: 'p1'});
});
