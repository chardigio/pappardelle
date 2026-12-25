import {test, expect} from 'bun:test';
import {
	buildRailRows,
	childKeyLabel,
	flatRailRows,
	nestStations,
	nextSelectableRow,
	railRowHeight,
	railGroupOf,
	railGroupsFromConfig,
	resolveCursorRow,
	searchRailRows,
	railSelectionAfterRemoval,
	splitAgentRows,
	sectionJumpRow,
	type RailRow,
	type StationPlace,
} from './rail-groups.ts';
import type {SpaceData} from './types.ts';

function issueSpace(
	name: string,
	stateName: string,
	stateType: string,
	extra: Partial<SpaceData> = {},
): SpaceData {
	return {
		name,
		worktreePath: null,
		trackerIssue: {
			identifier: name,
			title: name,
			state: {name: stateName, type: stateType, color: '#000000'},
		},
		...extra,
	};
}

const main: SpaceData = {
	name: 'main',
	worktreePath: '/r',
	isMainWorktree: true,
};
const defaults = railGroupsFromConfig();

function placed(name: string, place: StationPlace): string {
	if (place.kind === 'parent') return `  ${name} +${place.children}`;
	if (place.kind === 'child')
		return `    ${place.isLast ? '└' : '├'} ${place.keyLabel}`;
	return `  ${name}`;
}

function shape(rows: readonly RailRow[]): string[] {
	return rows.map(row =>
		row.kind === 'header'
			? `# ${row.group.name} (${row.count})`
			: row.kind === 'pending'
				? `~ ${row.space.name}`
				: placed(row.space.name, row.place),
	);
}

// ============================================================================
// railGroupOf
// ============================================================================

test('default groups put To Do, In Progress and unloaded issues in In Progress', () => {
	const group = (space: SpaceData) => railGroupOf(space, defaults)!.name;
	expect(group(issueSpace('STE-1', 'To Do', 'unstarted'))).toBe('In Progress');
	expect(group(issueSpace('STE-2', 'In Progress', 'started'))).toBe(
		'In Progress',
	);
	expect(group({name: 'STE-3', worktreePath: null})).toBe('In Progress');
});

test('default groups take In Review by name though Jira files it as started', () => {
	expect(
		railGroupOf(issueSpace('STE-1', 'In Review', 'started'), defaults)!.name,
	).toBe('In Review');
});

test('done covers Jira completed, Linear canceled and beads closed', () => {
	const group = (space: SpaceData) => railGroupOf(space, defaults)!.name;
	expect(group(issueSpace('STE-1', 'Done', 'completed'))).toBe('Done');
	expect(group(issueSpace('LIN-1', 'Canceled', 'canceled'))).toBe('Done');
	expect(group(issueSpace('bd-1', 'Closed', 'completed'))).toBe('Done');
});

test('main is always an agent space', () => {
	expect(railGroupOf(main, defaults)).toBe(null);
});

test('a listed status beats a category match', () => {
	const groups = railGroupsFromConfig([
		{name: 'Doing', color: 'blue', categories: ['todo', 'in_progress']},
		{name: 'Waiting', color: 'magenta', statuses: ['blocked', 'QA']},
		{name: 'Done', color: 'green', categories: ['done']},
	]);
	expect(
		railGroupOf(issueSpace('bd-1', 'Blocked', 'blocked'), groups)!.name,
	).toBe('Waiting');
	expect(railGroupOf(issueSpace('STE-1', 'qa', 'started'), groups)!.name).toBe(
		'Waiting',
	);
	expect(
		railGroupOf(issueSpace('bd-2', 'In Progress', 'in_progress'), groups)!.name,
	).toBe('Doing');
});

test('a status no group claims goes to the first group', () => {
	const groups = railGroupsFromConfig([
		{name: 'Review', color: 'magenta', statuses: ['In Review']},
		{name: 'Done', color: 'green', categories: ['done']},
	]);
	expect(
		railGroupOf(issueSpace('STE-1', 'In Progress', 'started'), groups)!.name,
	).toBe('Review');
});

// ============================================================================
// buildRailRows
// ============================================================================

const spaces = [
	main,
	issueSpace('STE-20', 'In Progress', 'started'),
	issueSpace('STE-15', 'In Review', 'started'),
	issueSpace('STE-10', 'To Do', 'unstarted'),
	issueSpace('STE-5', 'Done', 'completed'),
];

test('groups follow config order and keep the incoming order inside a group', () => {
	expect(
		shape(
			buildRailRows({
				displaySpaces: spaces,
				groups: defaults,
			}),
		),
	).toStrictEqual([
		'  main',
		'# In Progress (2)',
		'  STE-20',
		'  STE-10',
		'# In Review (1)',
		'  STE-15',
		'# Done (1)',
		'  STE-5',
	]);
});

test('an issue moving into a group lands by number, not at the end', () => {
	const moved = spaces.map(space =>
		space.name === 'STE-15'
			? issueSpace('STE-15', 'In Progress', 'started')
			: space,
	);
	const rows = shape(
		buildRailRows({
			displaySpaces: moved,
			groups: defaults,
		}),
	);
	expect(rows.slice(1, 5)).toStrictEqual([
		'# In Progress (3)',
		'  STE-20',
		'  STE-15',
		'  STE-10',
	]);
	expect(rows.includes('# In Review (0)')).toBe(false);
});

test('a starting session shows at the top of the first group and counts toward it', () => {
	const pending: SpaceData = {
		name: 'STE-30',
		worktreePath: null,
		isPending: true,
	};
	const rows = shape(
		buildRailRows({
			displaySpaces: [main, pending, ...spaces.slice(1)],
			groups: defaults,
		}),
	);
	expect(rows.slice(1, 3)).toStrictEqual(['# In Progress (3)', '~ STE-30']);
});

test('the narrow layout keeps the group order without headers', () => {
	expect(
		shape(
			buildRailRows({displaySpaces: spaces, groups: defaults, headers: false}),
		),
	).toStrictEqual(['  main', '  STE-20', '  STE-10', '  STE-15', '  STE-5']);
});

// ============================================================================
// stations
// ============================================================================

// STE-20 leads a station: STE-12 is done and STE-8 in review, both under it.
const station = [
	main,
	issueSpace('STE-20', 'In Progress', 'started'),
	issueSpace('STE-15', 'In Review', 'started'),
	issueSpace('STE-12', 'Done', 'completed', {parent: 'STE-20'}),
	issueSpace('STE-8', 'In Review', 'started', {parent: 'STE-20'}),
	issueSpace('STE-5', 'Done', 'completed'),
];

test('children are listed under their parent, in its group whatever their own status', () => {
	expect(
		shape(buildRailRows({displaySpaces: station, groups: defaults})),
	).toStrictEqual([
		'  main',
		'# In Progress (3)',
		'  STE-20 +2',
		'    ├ 12',
		'    └ 8',
		'# In Review (1)',
		'  STE-15',
		'# Done (1)',
		'  STE-5',
	]);
});

test('a child moves with its parent when the parent changes group', () => {
	const reviewed = station.map(space =>
		space.name === 'STE-20'
			? issueSpace('STE-20', 'In Review', 'started')
			: space,
	);
	expect(
		shape(buildRailRows({displaySpaces: reviewed, groups: defaults})),
	).toStrictEqual([
		'  main',
		'# In Review (4)',
		'  STE-20 +2',
		'    ├ 12',
		'    └ 8',
		'  STE-15',
		'# Done (1)',
		'  STE-5',
	]);
});

test('a child whose parent is not listed is a top-level row in its own group', () => {
	const orphaned = station.filter(space => space.name !== 'STE-20');
	expect(
		shape(buildRailRows({displaySpaces: orphaned, groups: defaults})),
	).toStrictEqual([
		'  main',
		'# In Review (2)',
		'  STE-15',
		'  STE-8',
		'# Done (2)',
		'  STE-12',
		'  STE-5',
	]);
});

test('the flat rail lists children under their parent too', () => {
	expect(shape(flatRailRows(station))).toStrictEqual([
		'  main',
		'  STE-20 +2',
		'    ├ 12',
		'    └ 8',
		'  STE-15',
		'  STE-5',
	]);
});

// The partner agent ops leads a station too: STE-30 and STE-9 are under it.
const ops: SpaceData = {name: 'ops', worktreePath: '/r', isPartnerAgent: true};
const partnerStation = [
	main,
	ops,
	issueSpace('STE-30', 'In Progress', 'started', {parent: 'ops'}),
	...station.slice(1),
	issueSpace('STE-9', 'Done', 'completed', {parent: 'ops'}),
];
const underOps = ['  main', '  ops +2', '    ├ 30', '    └ 9'];

test("a partner agent's children are listed under it above the groups, by their numbers, and count toward no group", () => {
	expect(
		shape(buildRailRows({displaySpaces: partnerStation, groups: defaults})),
	).toStrictEqual([
		...underOps,
		'# In Progress (3)',
		'  STE-20 +2',
		'    ├ 12',
		'    └ 8',
		'# In Review (1)',
		'  STE-15',
		'# Done (1)',
		'  STE-5',
	]);
	expect(shape(flatRailRows(partnerStation))).toStrictEqual([
		...underOps,
		'  STE-20 +2',
		'    ├ 12',
		'    └ 8',
		'  STE-15',
		'  STE-5',
	]);
});

test("a partner agent's children in two projects keep their whole keys", () => {
	const mixed = [
		ops,
		issueSpace('STE-30', 'In Progress', 'started', {parent: 'ops'}),
		issueSpace('RXAI-9', 'In Progress', 'started', {parent: 'ops'}),
	];
	expect(shape(flatRailRows(mixed))).toStrictEqual([
		'  ops +2',
		'    ├ STE-30',
		'    └ RXAI-9',
	]);
});

test("the workspace box takes a partner agent's children with it, and no other child", () => {
	for (const rows of [
		buildRailRows({displaySpaces: partnerStation, groups: defaults}),
		buildRailRows({
			displaySpaces: partnerStation,
			groups: defaults,
			headers: false,
		}),
		flatRailRows(partnerStation),
	]) {
		const {agents, spaces: rest} = splitAgentRows(rows);
		expect(shape(agents)).toStrictEqual(underOps);
		expect(shape(rest)).toContain('    ├ 12');
	}
});

test('a child of a partner agent the rail no longer lists is a top-level row in its own group', () => {
	const gone = partnerStation.filter(space => space !== ops);
	expect(
		shape(buildRailRows({displaySpaces: gone, groups: defaults})).slice(0, 3),
	).toStrictEqual(['  main', '# In Progress (4)', '  STE-30']);
});

test("nestStations keeps the incoming order of parents and of each parent's children", () => {
	expect(
		nestStations(station.slice(1)).map(({space, place}) =>
			placed(space.name, place),
		),
	).toStrictEqual([
		'  STE-20 +2',
		'    ├ 12',
		'    └ 8',
		'  STE-15',
		'  STE-5',
	]);
});

test("a child's key that extends its parent's is cut to what it adds", () => {
	expect(childKeyLabel('pappardelle-jijn.1', 'pappardelle-jijn')).toBe('.1');
});

test("a child's key in its parent's project is cut to its number", () => {
	expect(childKeyLabel('RXAI-501', 'RXAI-488')).toBe('501');
	expect(childKeyLabel('STE-201', 'STE-20')).toBe('201');
	expect(childKeyLabel('pappardelle-6sv8', 'pappardelle-jijn')).toBe('6sv8');
});

test("a child's key in another project is shown whole", () => {
	expect(childKeyLabel('OPS-12', 'RXAI-488')).toBe('OPS-12');
	expect(childKeyLabel('RXAIX-12', 'RXAI-488')).toBe('RXAIX-12');
	expect(childKeyLabel('STE-12', 'main')).toBe('STE-12');
});

test('flat rows are the display list with pending rows marked', () => {
	const pending: SpaceData = {
		name: 'STE-30',
		worktreePath: null,
		isPending: true,
	};
	expect(shape(flatRailRows([main, pending, spaces[1]!]))).toStrictEqual([
		'  main',
		'~ STE-30',
		'  STE-20',
	]);
});

test('the workspace box takes the leading agent rows and the rail box the rest', () => {
	const rows = buildRailRows({displaySpaces: spaces, groups: defaults});
	const {agents, spaces: rest} = splitAgentRows(rows);
	expect(shape(agents)).toStrictEqual(['  main']);
	expect(shape(rest).slice(0, 2)).toStrictEqual([
		'# In Progress (2)',
		'  STE-20',
	]);
	expect(splitAgentRows(flatRailRows([main])).spaces).toStrictEqual([]);
	expect(splitAgentRows(flatRailRows([spaces[1]!])).agents).toStrictEqual([]);
});

// ============================================================================
// resolveCursorRow
// ============================================================================

test('the cursor sits on the selected space, or the first space before one is selected', () => {
	const rows = buildRailRows({displaySpaces: spaces, groups: defaults});
	expect(shape(rows)[resolveCursorRow(rows, spaces[2])]).toBe('  STE-15');
	expect(shape(rows)[resolveCursorRow(rows, undefined)]).toBe('  main');
	const workspacesOnly = buildRailRows({
		displaySpaces: spaces.slice(1),
		groups: defaults,
	});
	expect(
		shape(workspacesOnly)[resolveCursorRow(workspacesOnly, undefined)],
	).toBe('  STE-20');
});

// ============================================================================
// row helpers
// ============================================================================

test('j/k cross from the agents into the groups, skipping headers and pending rows and stop at either end', () => {
	const pending: SpaceData = {
		name: 'STE-30',
		worktreePath: null,
		isPending: true,
	};
	const rows = buildRailRows({
		displaySpaces: [main, pending, ...spaces.slice(1)],
		groups: defaults,
	});
	const at = (name: string) => shape(rows).indexOf(name);
	// main, # In Progress, ~ STE-30, STE-20, STE-10, # In Review, ...
	expect(shape(rows)[nextSelectableRow(rows, 0, 1)]).toBe('  STE-20');
	expect(shape(rows)[nextSelectableRow(rows, at('  STE-20'), -1)]).toBe(
		'  main',
	);
	expect(shape(rows)[nextSelectableRow(rows, at('  STE-10'), 1)]).toBe(
		'  STE-15',
	);
	expect(shape(rows)[nextSelectableRow(rows, at('  STE-15'), -1)]).toBe(
		'  STE-10',
	);
	expect(nextSelectableRow(rows, 0, -1)).toBe(-1);
	expect(nextSelectableRow(rows, rows.length - 1, 1)).toBe(-1);
});

test('agent rows and headers are one line in a two-line rail', () => {
	const rows = buildRailRows({
		displaySpaces: spaces,
		groups: defaults,
	});
	expect(rows.map(row => railRowHeight(row, 2))).toStrictEqual([
		1, 1, 2, 2, 1, 2, 1, 2,
	]);
});

test('a child is one line in a two-line rail, and its parent is not', () => {
	const rows = buildRailRows({displaySpaces: station, groups: defaults});
	expect(
		rows.map(row => `${shape([row])[0]!.trim()}: ${railRowHeight(row, 2)}`),
	).toStrictEqual([
		'main: 1',
		'# In Progress (3): 1',
		'STE-20 +2: 2',
		'├ 12: 1',
		'└ 8: 1',
		'# In Review (1): 1',
		'STE-15: 2',
		'# Done (1): 1',
		'STE-5: 2',
	]);
});

test('search results are one flat list of agents and spaces', () => {
	expect(shape(searchRailRows([main, spaces[1]!]))).toStrictEqual([
		'  main',
		'  STE-20',
	]);
});

test('search results keep their ranked order, with no child moved under its parent', () => {
	const ranked = [station[4]!, station[2]!, station[1]!, station[3]!];
	expect(shape(searchRailRows(ranked))).toStrictEqual([
		'  STE-8',
		'  STE-15',
		'  STE-20',
		'  STE-12',
	]);
});

// ============================================================================
// railSelectionAfterRemoval
// ============================================================================

// Listed newest first, drawn by station: ops with STE-30 and STE-9 under it,
// then STE-20 with STE-12 and STE-8, then STE-15 and STE-5.
const removalStation: SpaceData[] = [
	main,
	ops,
	issueSpace('STE-30', 'In Progress', 'started', {parent: 'ops'}),
	issueSpace('STE-20', 'In Progress', 'started'),
	issueSpace('STE-15', 'In Review', 'started'),
	issueSpace('STE-12', 'Todo', 'unstarted', {parent: 'STE-20'}),
	issueSpace('STE-9', 'Done', 'completed', {parent: 'ops'}),
	issueSpace('STE-8', 'Done', 'completed', {parent: 'STE-20'}),
	issueSpace('STE-5', 'Done', 'completed'),
];

for (const [description, selected, closed, expected] of [
	[
		"a parent's first child goes to its next sibling",
		'STE-12',
		['STE-12'],
		'STE-8',
	],
	[
		"a parent's last child goes to the sibling above",
		'STE-8',
		['STE-8'],
		'STE-12',
	],
	[
		"a parent's only child goes to the parent",
		'STE-12',
		['STE-12', 'STE-8'],
		'STE-20',
	],
	[
		"a partner agent's last child goes to the sibling above",
		'STE-9',
		['STE-9'],
		'STE-30',
	],
	[
		"a partner agent's only child goes to the partner",
		'STE-9',
		['STE-9', 'STE-30'],
		'ops',
	],
	[
		'a whole station closing goes to the next row',
		'STE-12',
		['STE-20', 'STE-12', 'STE-8'],
		'STE-15',
	],
	['a top-level row goes to the next row', 'STE-15', ['STE-15'], 'STE-5'],
	['the last row goes to the one above', 'STE-5', ['STE-5'], 'STE-15'],
] as const) {
	test(`railSelectionAfterRemoval: ${description}`, () => {
		const listed = new Set(
			removalStation
				.map(space => space.name)
				.filter(name => !(closed as readonly string[]).includes(name)),
		);
		for (const rows of [
			flatRailRows(removalStation),
			buildRailRows({displaySpaces: removalStation, groups: defaults}),
		])
			expect(railSelectionAfterRemoval(rows, selected, listed)).toBe(expected);
	});
}

test('railSelectionAfterRemoval: nothing when no row is left', () => {
	expect(
		railSelectionAfterRemoval(flatRailRows(removalStation), 'STE-5', new Set()),
	).toBeUndefined();
});

test('railSelectionAfterRemoval: the next row is the one the layout draws', () => {
	// Listed STE-3, STE-2, STE-1; grouped, STE-2 leads In Progress above both
	// In Review rows.
	const spaces = [
		main,
		issueSpace('STE-3', 'In Review', 'started'),
		issueSpace('STE-2', 'In Progress', 'started'),
		issueSpace('STE-1', 'In Review', 'started'),
	];
	const listed = new Set(['main', 'STE-3', 'STE-1']);
	expect(railSelectionAfterRemoval(flatRailRows(spaces), 'STE-2', listed)).toBe(
		'STE-1',
	);
	expect(
		railSelectionAfterRemoval(
			buildRailRows({displaySpaces: spaces, groups: defaults}),
			'STE-2',
			listed,
		),
	).toBe('STE-3');
});

const bots: SpaceData[] = ['ops', 'qa', 'docs', 'deploy'].map(name => ({
	name,
	worktreePath: '/r',
	isPartnerAgent: true,
}));
const crew = [
	main,
	...bots,
	issueSpace('STE-1', 'In Progress', 'started'),
	issueSpace('STE-2', 'In Review', 'started'),
];

function rowName(rows: readonly RailRow[], index: number): string | undefined {
	const row = rows[index];
	return row?.kind === 'space' ? row.space.name : undefined;
}

test('PgUp goes from the tickets to the agent highlighted last, or to main', () => {
	const rows = buildRailRows({displaySpaces: crew, groups: defaults});
	const ticket = rows.findIndex(row => rowName([row], 0) === 'STE-2');
	expect(
		rowName(rows, sectionJumpRow(rows, ticket, 'up', {agents: 'docs'})),
	).toBe('docs');
	expect(rowName(rows, sectionJumpRow(rows, ticket, 'up', {}))).toBe('main');
	// Gone, or a ticket's name, is no agent to go back to.
	expect(
		rowName(rows, sectionJumpRow(rows, ticket, 'up', {agents: 'gone'})),
	).toBe('main');
	expect(
		rowName(rows, sectionJumpRow(rows, ticket, 'up', {agents: 'STE-1'})),
	).toBe('main');
});

test('PgDown goes from the agents to the ticket highlighted last, or to the first ticket past the group header', () => {
	const rows = buildRailRows({displaySpaces: crew, groups: defaults});
	expect(
		rowName(rows, sectionJumpRow(rows, 2, 'down', {spaces: 'STE-2'})),
	).toBe('STE-2');
	expect(rowName(rows, sectionJumpRow(rows, 2, 'down', {}))).toBe('STE-1');
	expect(
		rowName(rows, sectionJumpRow(rows, 2, 'down', {spaces: 'deploy'})),
	).toBe('STE-1');
});

test('PgUp in the agents, PgDown in the tickets, and PgDown with no tickets stay put', () => {
	const rows = buildRailRows({displaySpaces: crew, groups: defaults});
	expect(sectionJumpRow(rows, 2, 'up', {agents: 'main'})).toBe(-1);
	expect(sectionJumpRow(rows, rows.length - 1, 'down', {})).toBe(-1);
	const onlyAgents = flatRailRows([main, ...bots]);
	expect(sectionJumpRow(onlyAgents, 0, 'down', {})).toBe(-1);
});

test("PgUp and PgDown treat a partner agent's children as agents, in the flat and the stacked rail too", () => {
	for (const rows of [
		buildRailRows({displaySpaces: partnerStation, groups: defaults}),
		buildRailRows({
			displaySpaces: partnerStation,
			groups: defaults,
			headers: false,
		}),
		flatRailRows(partnerStation),
	]) {
		const child = rows.findIndex(row => rowName([row], 0) === 'STE-30');
		expect(sectionJumpRow(rows, child, 'up', {})).toBe(-1);
		expect(
			rowName(rows, sectionJumpRow(rows, child, 'down', {spaces: 'STE-15'})),
		).toBe('STE-15');
		const ticket = rows.findIndex(row => rowName([row], 0) === 'STE-15');
		expect(
			rowName(rows, sectionJumpRow(rows, ticket, 'up', {agents: 'STE-30'})),
		).toBe('STE-30');
	}
});
