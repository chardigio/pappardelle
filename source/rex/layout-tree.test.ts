import {expect, test} from 'bun:test';
import {layoutInputs, planLayout} from '../layout-plan.ts';
import {
	boundingCells,
	companionSplitOperations,
	findSeparatingSplit,
	findSeparatingSplitAnyOrder,
	measureDraggedCompanionCols,
	planRatios,
	planRexLayout,
	windowGeometryFrom,
	windowGeometryFromBlocks,
	type RexLayoutNode,
} from './layout-tree.ts';

test('windowGeometryFrom derives total window size from rail rect and cell size', () => {
	const layout: RexLayoutNode = {
		rect: [0, 0, 1, 1],
		split: {
			split_id: 's1',
			direction: 'horizontal',
			ratio: 0.25,
			before: {rect: [0, 0, 0.25, 1], block_id: 'rail'},
			after: {rect: [0.25, 0, 0.75, 1], block_id: 'agent'},
		},
	};
	expect(windowGeometryFrom(layout, 'rail', {columns: 40, rows: 50})).toEqual({
		cols: 160,
		rows: 50,
	});
});

test('planRatios produces side-by-side and stacked ratios within (0, 1)', () => {
	const wide = planLayout({cols: 200, rows: 50}, layoutInputs(null, 2));
	const wideRatios = planRatios(wide);
	expect(wideRatios.direction).toBe('horizontal');
	expect(wideRatios.railRatio).toBeGreaterThan(0);
	expect(wideRatios.railRatio).toBeLessThan(1);
	expect(wideRatios.agentCompanionRatio).not.toBeNull();

	const narrow = planLayout({cols: 70, rows: 40}, layoutInputs(null, 2));
	const narrowRatios = planRatios(narrow);
	expect(narrowRatios.direction).toBe('vertical');
	expect(narrowRatios.agentCompanionRatio).toBeNull();
});

test('companionSplitOperations lays out side splits and an uneven 3-pane grid', () => {
	const ops = companionSplitOperations(
		'main',
		[
			{name: 'logs', blockId: 'b-logs', split: 'down', size: '25%'},
			{name: 'a', blockId: 'b-a', split: 'down', size: null},
			{name: 'b', blockId: 'b-b', split: 'right', size: null},
		],
		{width: 100, height: 40},
	);

	// First move is the sized side split off main.
	expect(ops.moves[0]).toMatchObject({
		blockId: 'b-logs',
		anchorBlockId: 'main',
		direction: 'vertical',
	});
	expect(ops.moves[0]!.ratio).toBeCloseTo(0.75, 1);

	// Remaining 2 unsized splits share the area with main (3 cells total).
	const movedIds = ops.moves.map(m => m.blockId);
	expect(movedIds).toContain('b-a');
	expect(movedIds).toContain('b-b');
	expect(ops.moves).toHaveLength(3);
	expect(ops.resizes).toHaveLength(3);
});

test('measureDraggedCompanionCols detects an external border drag and ignores applied ratios', () => {
	const layout: RexLayoutNode = {
		rect: [0, 0, 1, 1],
		split: {
			split_id: 's1',
			direction: 'horizontal',
			ratio: 0.2,
			before: {rect: [0, 0, 0.2, 1], block_id: 'rail'},
			after: {
				rect: [0.2, 0, 0.8, 1],
				split: {
					split_id: 's2',
					direction: 'horizontal',
					ratio: 0.5,
					before: {rect: [0.2, 0, 0.4, 1], block_id: 'agent'},
					after: {rect: [0.6, 0, 0.4, 1], block_id: 'comp'},
				},
			},
		},
	};
	expect(
		findSeparatingSplit(layout, 'horizontal', 'agent', 'comp')?.split_id,
	).toBe('s2');
	expect(boundingCells(layout, ['comp'], {cols: 200, rows: 50})).toEqual({
		width: 80,
		height: 50,
	});
	expect(
		measureDraggedCompanionCols(
			layout,
			'agent',
			'comp',
			['comp'],
			{cols: 200, rows: 50},
			0.5,
		),
	).toBeNull();
	expect(
		measureDraggedCompanionCols(
			layout,
			'agent',
			'comp',
			['comp'],
			{cols: 200, rows: 50},
			0.6,
		),
	).toBe(80);
	expect(
		findSeparatingSplitAnyOrder(layout, 'horizontal', 'comp', 'agent'),
	).toEqual({
		split: layout.split!.after.split!,
		reversed: true,
	});
	// Summing all top-row leaves avoids amplifying rail border chrome by 1 / railRatio.
	expect(
		windowGeometryFromBlocks(
			layout,
			new Map([
				['rail', {columns: 38, rows: 50}],
				['agent', {columns: 80, rows: 50}],
				['comp', {columns: 80, rows: 50}],
			]),
			'rail',
		),
	).toEqual({cols: 198, rows: 50});

	// Mid-load sibling still at default 80x24 PTY size keeps the previous window width.
	expect(
		windowGeometryFromBlocks(
			layout,
			new Map([
				['rail', {columns: 38, rows: 65}],
				['agent', {columns: 80, rows: 24}],
				['comp', {columns: 80, rows: 24}],
			]),
			'rail',
			{cols: 240, rows: 65},
		),
	).toEqual({cols: 240, rows: 65});

	// Unowned 80x24 placeholder rail on initial load falls back to DEFAULT_GEOMETRY
	// (side-by-side) rather than triggering stacked layout at 80 cols.
	expect(
		windowGeometryFromBlocks(
			{rect: [0, 0, 1, 1], block_id: 'rail'},
			new Map([['rail', {columns: 80, rows: 24, owner: null}]]),
			'rail',
		),
	).toEqual({cols: 120, rows: 40});
});

test('a companion width laid out in Rex comes back as that many cells', () => {
	const configured = {rail: '13%', claude: '40%', companion: '47%'} as const;
	for (const [cols, width, paneWidths] of [
		[200, 84, {}],
		[200, 100, {}],
		[200, 120, {}],
		[300, 105, configured],
		[300, 106, configured],
	] as const) {
		const ratios = planRatios(
			planRexLayout(
				{cols, rows: 40},
				{...layoutInputs(null, 1, width), paneWidths},
			),
		);
		const companionCells =
			(1 - ratios.railRatio) * (1 - ratios.agentCompanionRatio!) * cols;
		expect(Math.round(companionCells), `${width} of ${cols}`).toBe(width);
	}
});
