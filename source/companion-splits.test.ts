import {test, expect} from 'bun:test';
import {
	companionLayout,
	MIN_MAIN_PANE,
	NO_PANE_OVERHEAD,
	nextSplitOrder,
	parseCompanionListing,
	splitSignature,
	splitTargets,
} from './companion-splits.ts';

const column = {width: 86, height: 50};

test('a size is cells or a share of the column, and main gives up what each split takes', () => {
	expect(
		splitTargets(
			[
				{split: 'down', size: '30%'},
				{split: 'right', size: 20},
			],
			column,
			NO_PANE_OVERHEAD,
		),
	).toStrictEqual([15, 20]);
});

test('a split with no size takes half the column, whichever space showed before', () => {
	expect(
		splitTargets([{split: 'down', size: null}], column, NO_PANE_OVERHEAD),
	).toStrictEqual([24]);
});

test('splits with no size share their axis evenly with main, so many still fit', () => {
	expect(
		splitTargets(
			[
				{split: 'down', size: null},
				{split: 'down', size: null},
			],
			column,
			NO_PANE_OVERHEAD,
		),
	).toStrictEqual([16, 16]);
	const sixteen = splitTargets(
		Array.from({length: 16}, () => ({split: 'right' as const, size: null})),
		{width: 152, height: 41},
		NO_PANE_OVERHEAD,
	);
	expect(new Set(sixteen).size).toBe(1);
	expect(
		152 - sixteen.reduce((sum, cells) => sum + cells + 1, 0),
	).toBeGreaterThanOrEqual(MIN_MAIN_PANE.width);
});

test('splits with no size share what the sized ones leave', () => {
	expect(
		splitTargets(
			[
				{split: 'down', size: 20},
				{split: 'down', size: null},
			],
			column,
			NO_PANE_OVERHEAD,
		),
	).toStrictEqual([20, 14]);
});

test('a split never leaves main smaller than its frame', () => {
	const [logs] = splitTargets(
		[{split: 'right', size: 85}],
		column,
		NO_PANE_OVERHEAD,
	);
	expect(column.width - logs! - 1).toBe(MIN_MAIN_PANE.width);
	const [tests, more] = splitTargets(
		[
			{split: 'down', size: '99%'},
			{split: 'down', size: 10},
		],
		column,
		NO_PANE_OVERHEAD,
	);
	expect(tests).toBe(column.height - 1 - MIN_MAIN_PANE.height);
	expect(more).toBe(1);
});

test("a host's frame between panes comes out of main too, never out of its minimum", () => {
	const frame = {width: 4, height: 3};
	const [logs] = splitTargets([{split: 'right', size: 85}], column, frame);
	expect(column.width - logs! - 1 - frame.width).toBe(MIN_MAIN_PANE.width);
	const [half] = splitTargets([{split: 'down', size: null}], column, frame);
	expect(half).toBe(Math.floor((column.height - 1 - frame.height) / 2));
});

const listing = [
	[
		'companion-r-K~logs',
		'right',
		'',
		'20',
		'%3',
		'bash',
		'40',
		'30',
		'1',
		'',
		'bash',
	],
	[
		'companion-r-K~tests',
		'down',
		'30%',
		'10',
		'%2',
		'make',
		'80',
		'15',
		'0',
		'',
		'make',
	],
	['companion-r-K', '', '', '', '%1', 'sh', '40', '30', '1', '1', 'sh'],
	['companion-r-KEY~x', 'down', '', '5', '%9', 'sh', '1', '1', '0', '', 'sh'],
]
	.map(fields => fields.join('\t'))
	.join('\n');

test('splits are read for their own companion only, in the order they were made', () => {
	const {companion, splits} = parseCompanionListing(listing, 'companion-r-K');
	expect(companion).toStrictEqual({seeded: true});
	expect(parseCompanionListing(listing, 'companion-r-X').companion).toBe(null);
	expect(
		splits.map(split => [split.name, split.split, split.size, split.shown]),
	).toStrictEqual([
		['tests', 'down', '30%', false],
		['logs', 'right', null, true],
	]);
});

test('the signature follows names, directions and order, not sizes or creation times', () => {
	const {splits} = parseCompanionListing(listing, 'companion-r-K');
	const resized = splits.map(split => ({
		...split,
		size: 9,
		order: split.order + 1,
	}));
	expect(splitSignature(resized)).toBe(splitSignature(splits));
	expect(splitSignature([...splits].reverse())).not.toBe(
		splitSignature(splits),
	);
});

test('a new split comes after every split already there, even within one tick', () => {
	expect(nextSplitOrder([], 1000)).toBe(1000);
	expect(nextSplitOrder([400, 700], 1000)).toBe(1000);
	expect(nextSplitOrder([1000], 1000)).toBe(1001);
	expect(nextSplitOrder([1000, 1001], 999)).toBe(1002);
});

const unsized = (count: number) =>
	Array.from({length: count}, () => ({split: 'right' as const, size: null}));

test('one split with no size shares the column with main, whichever way it asked to go', () => {
	for (const split of ['right', 'down'] as const)
		expect(companionLayout([{split, size: null}], column)).toStrictEqual({
			placements: [{kind: 'grid', row: 1, column: 0, width: 86, height: 24}],
			grid: [
				{height: 25, widths: [86]},
				{height: 24, widths: [86]},
			],
		});
});

test('twelve splits and main make a four by four grid, the last row stretched across', () => {
	const {placements, grid} = companionLayout(unsized(12), {
		width: 150,
		height: 82,
	});
	expect(grid).toStrictEqual([
		{height: 20, widths: [37, 37, 37, 36]},
		{height: 20, widths: [37, 37, 37, 36]},
		{height: 20, widths: [37, 37, 37, 36]},
		{height: 19, widths: [150]},
	]);
	expect(placements[0]).toStrictEqual({
		kind: 'grid',
		row: 0,
		column: 1,
		width: 37,
		height: 20,
	});
	expect(placements.at(-1)).toStrictEqual({
		kind: 'grid',
		row: 3,
		column: 0,
		width: 150,
		height: 19,
	});
});

test('the grid fills what the sized splits leave, its cells as near square as it allows', () => {
	const {placements, grid} = companionLayout(
		[{split: 'down', size: 20}, ...unsized(3)],
		{width: 120, height: 50},
	);
	expect(placements[0]).toStrictEqual({kind: 'side', cells: 20});
	// Main and three splits in 120x29: three across and one below are nearer
	// square than four in a row.
	expect(grid).toStrictEqual([
		{height: 14, widths: [40, 39, 39]},
		{height: 14, widths: [120]},
	]);
	for (const row of grid)
		expect(row.widths.reduce((sum, width) => sum + width + 1, -1)).toBe(120);
});

test('a column too small for every split shows those it has room for, the rest left out', () => {
	const {placements, grid} = companionLayout(unsized(25), {
		width: 20,
		height: 3,
	});
	const shown = placements.filter(placement => placement.kind === 'grid');
	expect(shown.length).toBe(grid.flatMap(row => row.widths).length - 1);
	expect(shown.length).toBeGreaterThan(0);
	expect(
		shown.every(placement => placement.width >= 1 && placement.height >= 1),
	).toBe(true);
	// The first made are the ones shown.
	expect(placements.slice(0, shown.length)).toStrictEqual(shown);
	expect(
		placements
			.slice(shown.length)
			.every(placement => placement.kind === 'hidden'),
	).toBe(true);
});
