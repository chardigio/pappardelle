import {expect, test} from 'bun:test';
import {
	planLayout,
	type Geometry,
	type LayoutInputs,
	type PlannedLayout,
} from './layout-plan.ts';
import {planWeights} from './herdr/layout-setup.ts';
import {TMUX_PANE_HOST} from './layout-sizing.ts';
import {viewerSplits} from './tmux.ts';

const inputs = (overrides: Partial<LayoutInputs> = {}): LayoutInputs => ({
	spaceCount: 3,
	paneWidths: {},
	spaceCompanionWidth: null,
	listLines: 1,
	...overrides,
});

/** Cells per pane as the tmux layout built them before the plan existed. */
type Built =
	| {stacked: true; rail: number; agent: number}
	| {stacked: false; rail: number; agent: number; companion: number | null};

/** What tmux makes of a plan: the viewer splits and the rail's size. */
function tmuxRenders(plan: PlannedLayout): Built {
	const splits = viewerSplits(plan);
	const cells = (role: 'agent' | 'companion') =>
		splits.find(split => split.role === role)?.cells ?? null;
	if (plan.stacked) {
		expect(splits.map(split => split.flag)).toEqual(['-v']);
		return {stacked: true, rail: plan.listHeight, agent: cells('agent')!};
	}

	expect(splits.every(split => split.flag === '-h')).toBe(true);
	return {
		stacked: false,
		rail: plan.listWidth,
		agent: cells('agent')!,
		companion: cells('companion'),
	};
}

/** What `herdr` makes of a plan: each pane's weight in the tab. */
function herdrRenders(plan: PlannedLayout): Built {
	const weights = planWeights(plan, {rail: 'r', agent: 'a', companion: 'c'});
	return plan.stacked
		? {stacked: true, rail: weights.get('r')!, agent: weights.get('a')!}
		: {
				stacked: false,
				rail: weights.get('r')!,
				agent: weights.get('a')!,
				companion: weights.get('c') ?? null,
			};
}

// The cells are the tmux layout's before the plan: the plan must not move a
// tmux pane by a column, and `herdr` must lay the same plan out alike.
const cases: Array<{
	name: string;
	geometry: Geometry;
	inputs: LayoutInputs;
	built: Built;
}> = [
	{
		name: 'a wide screen',
		geometry: {cols: 200, rows: 50},
		inputs: inputs(),
		built: {stacked: false, rail: 40, agent: 75, companion: 83},
	},
	{
		name: 'the default geometry with no spaces',
		geometry: {cols: 120, rows: 40},
		inputs: inputs({spaceCount: 0}),
		built: {stacked: false, rail: 28, agent: 44, companion: 46},
	},
	{
		name: 'the narrowest side-by-side screen',
		geometry: {cols: 90, rows: 30},
		inputs: inputs({spaceCount: 5}),
		built: {stacked: false, rail: 21, agent: 40, companion: 27},
	},
	{
		name: 'the widest stacked screen',
		geometry: {cols: 89, rows: 30},
		inputs: inputs({spaceCount: 5}),
		built: {stacked: true, rail: 7, agent: 22},
	},
	{
		name: 'an 80-column screen of two-line rows',
		geometry: {cols: 80, rows: 24},
		inputs: inputs({spaceCount: 10, listLines: 2}),
		built: {stacked: true, rail: 5, agent: 18},
	},
	{
		name: 'a phone, whose rail still shows the pinned main row',
		geometry: {cols: 60, rows: 12},
		inputs: inputs({spaceCount: 35}),
		built: {stacked: true, rail: 6, agent: 5},
	},
	{
		name: 'two spaces stacked, plus the pinned main row',
		geometry: {cols: 40, rows: 30},
		inputs: inputs({spaceCount: 2}),
		built: {stacked: true, rail: 5, agent: 24},
	},
	{
		name: 'configured rail and companion widths',
		geometry: {cols: 220, rows: 50},
		inputs: inputs({spaceCount: 2, paneWidths: {rail: 30, companion: '30%'}}),
		built: {stacked: false, rail: 30, agent: 123, companion: 65},
	},
	{
		name: 'a configured agent width',
		geometry: {cols: 160, rows: 45},
		inputs: inputs({spaceCount: 2, paneWidths: {claude: '50%'}}),
		built: {stacked: false, rail: 37, agent: 79, companion: 42},
	},
	{
		name: "a space's own companion width, which drops the configured agent width",
		geometry: {cols: 220, rows: 50},
		inputs: inputs({
			spaceCount: 2,
			paneWidths: {claude: 90, companion: 50},
			spaceCompanionWidth: 30,
		}),
		built: {stacked: false, rail: 40, agent: 148, companion: 30},
	},
	{
		name: "a space's own companion width over the configured one",
		geometry: {cols: 100, rows: 30},
		inputs: inputs({
			spaceCount: 2,
			paneWidths: {companion: 25},
			spaceCompanionWidth: 30,
		}),
		built: {stacked: false, rail: 23, agent: 45, companion: 30},
	},
	{
		name: "a space's own companion width too wide for the window, which keeps the rail",
		geometry: {cols: 322, rows: 84},
		inputs: inputs({
			spaceCount: 4,
			paneWidths: {rail: 41},
			spaceCompanionWidth: 299,
		}),
		built: {stacked: false, rail: 41, agent: 40, companion: 239},
	},
];

for (const {name, geometry, inputs, built} of cases) {
	test(`tmux and herdr lay out ${name} the same`, () => {
		const plan = planLayout(geometry, inputs);
		expect(tmuxRenders(plan)).toEqual(built);
		expect(herdrRenders(plan)).toEqual(built);
	});
}

test('a companion that does not fit is dropped by both, and the agent takes its columns', () => {
	const plan: PlannedLayout = {
		direction: 'horizontal',
		stacked: false,
		listWidth: 15,
		agentWidth: 61,
		companionWidth: null,
		listHeight: null,
		agentHeight: null,
		hasCompanion: false,
	};
	const built = {stacked: false, rail: 15, agent: 61, companion: null};
	expect(tmuxRenders(plan)).toEqual(built);
	expect(herdrRenders(plan)).toEqual(built);
});

test('a stacked rail grows a row per open space, after the pinned main row', () => {
	const tall = {cols: 40, rows: 60};
	const listHeight = (spaceCount: number, listLines: 1 | 2 = 1) =>
		planLayout(tall, inputs({spaceCount, listLines})).listHeight;
	expect([0, 1, 2, 5].map(count => listHeight(count))).toEqual([3, 4, 5, 8]);
	// Two lines per space, one for the main row, and the frame's two.
	expect(listHeight(2, 2)).toBe(7);
});

test('a host that never stacks keeps a narrow screen side by side', () => {
	const phone = {cols: 40, rows: 60};
	expect(planLayout(phone, inputs()).stacked).toBe(true);
	const plan = planLayout(phone, inputs(), {
		...TMUX_PANE_HOST,
		stacking: 'never',
	});
	expect(plan.stacked).toBe(false);
	expect(plan.listWidth).toBeGreaterThan(0);
	expect(plan.agentWidth).toBeGreaterThan(0);
});
