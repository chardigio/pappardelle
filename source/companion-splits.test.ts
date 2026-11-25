import {test, expect} from 'bun:test';
import {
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
