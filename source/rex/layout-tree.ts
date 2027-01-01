// Pure layout math for Rex's `session.view` split trees.
//
// Translates Pappardelle's `PlannedLayout` and `companionLayout` (grid + side
// splits) into Rex `session.move_block` placements and `session.resize_pane`
// border ratios, measures window geometry in cells from the rail's rect + cell
// size, and detects user drags on the agent/companion border.

import {
	companionLayout,
	type CompanionLayout,
	type SplitDirection,
} from '../companion-splits.ts';
import {
	DEFAULT_GEOMETRY,
	planLayout,
	type Geometry,
	type LayoutInputs,
	type PlannedLayout,
} from '../layout-plan.ts';
import type {PaneWidth} from '../layout-sizing.ts';
import {rexArray} from './client.ts';

export type RexRect = [number, number, number, number];

export type RexViewBlock = {
	block_id: string;
	label?: string;
	creator_name?: string;
	flavor?: string;
	host_id?: string;
	owner?: string | null;
};

export type RexSplitNode = {
	split_id: string;
	direction: 'horizontal' | 'vertical';
	ratio: number;
	before: RexLayoutNode;
	after: RexLayoutNode;
};

export type RexLayoutNode = {
	rect: RexRect;
	block_id?: string | null;
	split?: RexSplitNode | null;
};

export type RexViewLayer = {
	layer_id: string;
	kind: string;
	bounds: RexRect;
	layout: RexLayoutNode | null;
	blocks?: RexViewBlock[] | null;
	state?: string;
};

export type RexViewWindow = {
	window_id: string;
	label?: string;
	focused_block_id?: string | null;
	zoomed_block_id?: string | null;
	layers?: RexViewLayer[] | null;
};

export type RexSessionView = {
	revision: number;
	session_id: string;
	label?: string;
	active_window_id?: string | null;
	windows?: RexViewWindow[] | null;
};

const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;

export function clampRatio(ratio: number): number {
	if (!Number.isFinite(ratio)) return 0.5;
	return Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
}

export function tiledLayer(window: RexViewWindow): RexViewLayer | null {
	return (
		rexArray<RexViewLayer>(window.layers).find(
			layer => layer.kind === 'tiled',
		) ?? null
	);
}

export function blocksInWindow(window: RexViewWindow): RexViewBlock[] {
	const result: RexViewBlock[] = [];
	for (const layer of rexArray<RexViewLayer>(window.layers)) {
		for (const block of rexArray<RexViewBlock>(layer.blocks))
			result.push(block);
	}

	return result;
}

export function findWindowOfBlock(
	view: RexSessionView,
	blockId: string,
): RexViewWindow | null {
	for (const window of rexArray<RexViewWindow>(view.windows)) {
		if (blocksInWindow(window).some(block => block.block_id === blockId)) {
			return window;
		}
	}

	return null;
}

export function blockRectIn(
	node: RexLayoutNode | null | undefined,
	blockId: string,
): RexRect | null {
	if (!node) return null;
	if (node.block_id === blockId) return node.rect;
	if (!node.split) return null;
	return (
		blockRectIn(node.split.before, blockId) ??
		blockRectIn(node.split.after, blockId)
	);
}

/** Whether `node` contains `blockId` anywhere in its subtree. */
export function subtreeContains(
	node: RexLayoutNode | null | undefined,
	blockId: string,
): boolean {
	return blockRectIn(node, blockId) !== null;
}

/**
 * Find the innermost split in `direction` that separates `beforeBlockId` (in
 * `before`) from `afterBlockId` (in `after`), matching `session.resize_pane`.
 */
export function findSeparatingSplit(
	node: RexLayoutNode | null | undefined,
	direction: 'horizontal' | 'vertical',
	beforeBlockId: string,
	afterBlockId: string,
): RexSplitNode | null {
	if (!node?.split) return null;
	const {split} = node;
	const deeper =
		findSeparatingSplit(split.before, direction, beforeBlockId, afterBlockId) ??
		findSeparatingSplit(split.after, direction, beforeBlockId, afterBlockId);
	if (deeper) return deeper;
	if (
		split.direction === direction &&
		subtreeContains(split.before, beforeBlockId) &&
		subtreeContains(split.after, afterBlockId)
	) {
		return split;
	}

	return null;
}

/**
 * Find the innermost split in `direction` separating `firstBlockId` and
 * `secondBlockId` in either order (handles user drag-and-drop pane swaps).
 */
export function findSeparatingSplitAnyOrder(
	node: RexLayoutNode | null | undefined,
	direction: 'horizontal' | 'vertical',
	firstBlockId: string,
	secondBlockId: string,
): {split: RexSplitNode; reversed: boolean} | null {
	const forward = findSeparatingSplit(
		node,
		direction,
		firstBlockId,
		secondBlockId,
	);
	if (forward) return {split: forward, reversed: false};
	const reversed = findSeparatingSplit(
		node,
		direction,
		secondBlockId,
		firstBlockId,
	);
	if (reversed) return {split: reversed, reversed: true};
	return null;
}

/** Collect every leaf `(blockId, rect)` in a tiled layout tree. */
export function layoutLeaves(
	node: RexLayoutNode | null | undefined,
): Array<{blockId: string; rect: RexRect}> {
	if (!node) return [];
	if (node.block_id) return [{blockId: node.block_id, rect: node.rect}];
	if (!node.split) return [];
	return [
		...layoutLeaves(node.split.before),
		...layoutLeaves(node.split.after),
	];
}

/**
 * Measure total window cell geometry from all placed leaves whose sizes were
 * queried. Summing the top-row leaves (for cols) and left-column leaves (for
 * rows) avoids multiplying a narrow rail's border padding by `1 / railRatio`,
 * keeping window measurements invariant across border resizes.
 *
 * Newly-created mid-load blocks can briefly report a default `80x24` PTY size
 * before the Rex GUI lays them out; leaves whose size disagrees sharply with
 * the rail's scale are excluded so they cannot skew window geometry. When any
 * top-row leaf is still mid-load and `previous` is provided, returns `previous`
 * for `cols` (and likewise for `rows`) so the rail stays stable while spaces load.
 */
/**
 * Rex creates new terminal blocks at 80x24 with `owner: null` until a GUI
 * client attaches and sends the real pane dimensions.
 */
export function isUnownedPlaceholderSize(
	size:
		| {columns: number; rows: number; owner?: string | null}
		| null
		| undefined,
): boolean {
	return (
		size !== null &&
		size !== undefined &&
		size.owner === null &&
		size.columns === 80 &&
		size.rows === 24
	);
}

/** The most columns of a pane's share that its terminal doesn't get: the app's padding, and rounding to whole cells. */
const PANE_CHROME_COLUMNS = 6;

function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

/** The window widths, in columns, that a row of panes can have come from. */
export type WindowWidthRange = {min: number; max: number};

export type MeasuredWindowGeometry = {
	geometry: Geometry;
	hasMeasuredLeaf: boolean;
	/** Null while the panes' sizes don't belong to the layout's shares. */
	widthRange: WindowWidthRange | null;
};

export function rangesOverlap(
	a: WindowWidthRange,
	b: WindowWidthRange,
): boolean {
	return a.min <= b.max && b.min <= a.max;
}

export function measureWindowGeometryFromBlocks(
	layout: RexLayoutNode | null | undefined,
	blockSizes: ReadonlyMap<
		string,
		{columns: number; rows: number; owner?: string | null}
	>,
	fallbackBlockId?: string,
	previous?: Geometry,
): MeasuredWindowGeometry {
	const leaves = layoutLeaves(layout);
	const railSize = fallbackBlockId
		? blockSizes.get(fallbackBlockId)
		: undefined;

	const measured = leaves.flatMap(leaf => {
		const size = blockSizes.get(leaf.blockId);
		return size &&
			size.columns > 0 &&
			size.rows > 0 &&
			!isUnownedPlaceholderSize(size)
			? [{...leaf, size}]
			: [];
	});

	if (measured.length === 0) {
		if (
			railSize &&
			railSize.columns > 0 &&
			railSize.rows > 0 &&
			!isUnownedPlaceholderSize(railSize)
		) {
			return {
				geometry: {cols: railSize.columns, rows: railSize.rows},
				hasMeasuredLeaf: true,
				widthRange: null,
			};
		}

		return {
			geometry: previous ? {...previous} : {...DEFAULT_GEOMETRY},
			hasMeasuredLeaf: false,
			widthRange: null,
		};
	}

	// Median across leaves keeps one newly-created 80x24 leaf (including a
	// restarted rail) from poisoning the scale reference for the settled leaves.
	const estWindowRows = median(
		measured.flatMap(item =>
			item.rect[3] > 0 ? [item.size.rows / item.rect[3]] : [],
		),
	);
	const estWindowCols = median(
		measured.flatMap(item =>
			item.rect[2] > 0 ? [item.size.columns / item.rect[2]] : [],
		),
	);

	const isLeafSettledForCols = (leaf: {blockId: string; rect: RexRect}) => {
		const size = blockSizes.get(leaf.blockId);
		if (!size || size.columns <= 0 || size.rows <= 0) return false;
		if (isUnownedPlaceholderSize(size)) return false;
		if (measured.length <= 1 || estWindowRows === null) return true;
		const expectedRows = leaf.rect[3] * estWindowRows;
		return Math.abs(size.rows - expectedRows) <= 4;
	};

	const isLeafSettledForRows = (leaf: {blockId: string; rect: RexRect}) => {
		const size = blockSizes.get(leaf.blockId);
		if (!size || size.columns <= 0 || size.rows <= 0) return false;
		if (isUnownedPlaceholderSize(size)) return false;
		if (measured.length <= 1 || estWindowCols === null) return true;
		const expectedCols = leaf.rect[2] * estWindowCols;
		return Math.abs(size.columns - expectedCols) <= 6;
	};

	const topRow = leaves.filter(leaf => leaf.rect[1] <= 0.001);
	const topRowSpan = topRow.reduce((sum, leaf) => sum + leaf.rect[2], 0);
	// During a border drag, and for a moment after it, the app gives panes sizes
	// that the layout's shares don't have yet. Such a row fits no window width.
	const widthRange = ((): WindowWidthRange | null => {
		let min = 0;
		let max = Number.POSITIVE_INFINITY;
		for (const leaf of topRow) {
			const size = blockSizes.get(leaf.blockId);
			if (!size || leaf.rect[2] <= 0) return null;
			min = Math.max(min, size.columns / leaf.rect[2]);
			max = Math.min(max, (size.columns + PANE_CHROME_COLUMNS) / leaf.rect[2]);
		}

		return min <= max ? {min, max} : null;
	})();
	const topRowSettled =
		topRow.every(leaf => isLeafSettledForCols(leaf)) && widthRange !== null;
	const settledTopRow = topRow.filter(leaf => isLeafSettledForCols(leaf));
	const settledTopCols = settledTopRow.reduce(
		(sum, leaf) => sum + blockSizes.get(leaf.blockId)!.columns,
		0,
	);
	const previousIsDefaultPlaceholder =
		previous !== undefined && previous.cols === 80 && previous.rows === 24;
	let cols: number;
	if (topRow.length > 0 && topRowSettled && topRowSpan >= 0.98) {
		cols = topRow.reduce(
			(sum, leaf) => sum + blockSizes.get(leaf.blockId)!.columns,
			0,
		);
	} else if (
		previous &&
		!previousIsDefaultPlaceholder &&
		topRow.length > 1 &&
		!topRowSettled
	) {
		// A newly placed or freshly split leaf still reports a stale PTY size.
		cols = previous.cols;
	} else {
		const settledTopSpan = settledTopRow.reduce(
			(sum, leaf) => sum + leaf.rect[2],
			0,
		);
		if (settledTopRow.length > 1 && settledTopSpan > 0) {
			cols = Math.round(settledTopCols / settledTopSpan);
		} else {
			const settled = measured.filter(leaf => isLeafSettledForCols(leaf));
			const pool = settled.length > 0 ? settled : measured;
			let widest = pool[0]!;
			for (const item of pool) {
				if (item.rect[2] > widest.rect[2]) widest = item;
			}

			cols =
				widest.rect[2] > 0
					? Math.round(widest.size.columns / widest.rect[2])
					: widest.size.columns;
		}
	}

	const leftCol = leaves.filter(leaf => leaf.rect[0] <= 0.001);
	const leftColSpan = leftCol.reduce((sum, leaf) => sum + leaf.rect[3], 0);
	const leftColConsistent = (() => {
		if (leftCol.length <= 1) return true;
		let minEst = Number.POSITIVE_INFINITY;
		let maxEst = 0;
		for (const leaf of leftCol) {
			const size = blockSizes.get(leaf.blockId);
			if (!size || leaf.rect[3] <= 0) return false;
			const est = size.rows / leaf.rect[3];
			if (est < minEst) minEst = est;
			if (est > maxEst) maxEst = est;
		}

		return minEst > 0 && maxEst / minEst <= 1.5;
	})();
	const leftColSettled =
		leftCol.every(leaf => isLeafSettledForRows(leaf)) && leftColConsistent;
	let rows: number;
	if (leftCol.length > 0 && leftColSettled && leftColSpan >= 0.98) {
		rows = leftCol.reduce(
			(sum, leaf) => sum + blockSizes.get(leaf.blockId)!.rows,
			0,
		);
	} else if (
		previous &&
		!previousIsDefaultPlaceholder &&
		leftCol.length > 1 &&
		!leftColSettled
	) {
		rows = previous.rows;
	} else {
		const settled = measured.filter(leaf => isLeafSettledForRows(leaf));
		const pool = settled.length > 0 ? settled : measured;
		let tallest = pool[0]!;
		for (const item of pool) {
			if (item.rect[3] > tallest.rect[3]) tallest = item;
		}

		rows =
			tallest.rect[3] > 0
				? Math.round(tallest.size.rows / tallest.rect[3])
				: tallest.size.rows;
	}

	return {
		geometry: {cols: Math.max(1, cols), rows: Math.max(1, rows)},
		hasMeasuredLeaf: true,
		widthRange: topRowSettled ? widthRange : null,
	};
}

export function windowGeometryFromBlocks(
	layout: RexLayoutNode | null | undefined,
	blockSizes: ReadonlyMap<
		string,
		{columns: number; rows: number; owner?: string | null}
	>,
	fallbackBlockId?: string,
	previous?: Geometry,
): Geometry {
	return measureWindowGeometryFromBlocks(
		layout,
		blockSizes,
		fallbackBlockId,
		previous,
	).geometry;
}

/**
 * Estimate the window's total cell geometry from the rail block's fractional
 * rect and its current cell size.
 */
export function windowGeometryFrom(
	layout: RexLayoutNode | null | undefined,
	railBlockId: string,
	railSize: {columns: number; rows: number; owner?: string | null} | null,
): Geometry {
	if (!railSize || railSize.columns <= 0 || railSize.rows <= 0) {
		return {...DEFAULT_GEOMETRY};
	}

	return windowGeometryFromBlocks(
		layout,
		new Map([[railBlockId, railSize]]),
		railBlockId,
	);
}

/** The plan for a Rex window of `geometry` cells. */
export function planRexLayout(
	geometry: Geometry,
	inputs: LayoutInputs,
): PlannedLayout {
	// A Rex window is shared by every app viewing it, phone and desktop alike,
	// so a layout planned while a phone is attached would stay stacked on the
	// desktop.
	// Rex draws no border columns between blocks.
	return planLayout(geometry, inputs, {stacking: 'never', borderColumns: 0});
}

/** Split ratios for the top-level rail / agent / companion panes. */
export function planRatios(plan: PlannedLayout): {
	direction: 'horizontal' | 'vertical';
	railRatio: number;
	agentCompanionRatio: number | null;
} {
	if (plan.stacked) {
		const total = Math.max(1, plan.listHeight + plan.agentHeight);
		return {
			direction: 'vertical',
			railRatio: clampRatio(plan.listHeight / total),
			agentCompanionRatio: null,
		};
	}

	if (!plan.hasCompanion || plan.companionWidth === null) {
		const total = Math.max(1, plan.listWidth + plan.agentWidth);
		return {
			direction: 'horizontal',
			railRatio: clampRatio(plan.listWidth / total),
			agentCompanionRatio: null,
		};
	}

	const total = Math.max(
		1,
		plan.listWidth + plan.agentWidth + plan.companionWidth,
	);
	const rightSide = Math.max(1, plan.agentWidth + plan.companionWidth);
	return {
		direction: 'horizontal',
		railRatio: clampRatio(plan.listWidth / total),
		agentCompanionRatio: clampRatio(plan.agentWidth / rightSide),
	};
}

/** Measure the bounding box in cells of `blockIds` within the window. */
export function boundingCells(
	layout: RexLayoutNode | null | undefined,
	blockIds: readonly string[],
	windowGeometry: Geometry,
): {width: number; height: number} | null {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	let found = 0;

	for (const id of blockIds) {
		const rect = blockRectIn(layout, id);
		if (!rect) continue;
		found++;
		minX = Math.min(minX, rect[0]);
		minY = Math.min(minY, rect[1]);
		maxX = Math.max(maxX, rect[0] + rect[2]);
		maxY = Math.max(maxY, rect[1] + rect[3]);
	}

	if (found === 0) return null;
	return {
		width: Math.max(1, Math.round((maxX - minX) * windowGeometry.cols)),
		height: Math.max(1, Math.round((maxY - minY) * windowGeometry.rows)),
	};
}

export type RexSplitMove = {
	blockId: string;
	anchorBlockId: string;
	direction: 'horizontal' | 'vertical';
	ratio: number;
};

export type RexSplitResize = {
	beforeBlockId: string;
	afterBlockId: string;
	direction: 'horizontal' | 'vertical';
	ratio: number;
};

export type WantedCompanionSplit = {
	name: string;
	blockId: string;
	split: SplitDirection;
	size: PaneWidth | null;
};

/**
 * Turn Pappardelle's `companionLayout` (side splits for sized panes + grid of
 * even cells for main and unsized panes) into Rex `move_block` placements and
 * `resize_pane` operations.
 */
export function companionSplitOperations(
	mainBlockId: string,
	wanted: readonly WantedCompanionSplit[],
	columnArea: {width: number; height: number},
): {
	plan: CompanionLayout;
	moves: RexSplitMove[];
	resizes: RexSplitResize[];
} {
	const plan = companionLayout(
		wanted.map(item => ({split: item.split, size: item.size})),
		columnArea,
	);
	const moves: RexSplitMove[] = [];
	const resizes: RexSplitResize[] = [];
	const remaining = {width: columnArea.width, height: columnArea.height};
	const cellBlocks = new Map<string, string>([['0:0', mainBlockId]]);

	// 1. Side splits (sized splits come off main on their requested side).
	for (const [index, item] of wanted.entries()) {
		const placement = plan.placements[index]!;
		if (placement.kind === 'side') {
			const direction = item.split === 'right' ? 'horizontal' : 'vertical';
			const axis = item.split === 'right' ? 'width' : 'height';
			const avail = Math.max(2, remaining[axis]);
			const splitCells = Math.min(avail - 1, Math.max(1, placement.cells));
			const ratio = clampRatio((avail - splitCells) / avail);
			moves.push({
				blockId: item.blockId,
				anchorBlockId: mainBlockId,
				direction,
				ratio,
			});
			resizes.push({
				beforeBlockId: mainBlockId,
				afterBlockId: item.blockId,
				direction,
				ratio,
			});
			remaining[axis] = Math.max(1, avail - splitCells - 1);
		} else if (placement.kind === 'grid') {
			cellBlocks.set(`${placement.row}:${placement.column}`, item.blockId);
		}
	}

	// 2. Grid rows top-to-bottom (splitting vertically off the previous row's first cell).
	for (let row = 1; row < plan.grid.length; row++) {
		const anchor = cellBlocks.get(`${row - 1}:0`);
		const blockId = cellBlocks.get(`${row}:0`);
		if (!anchor || !blockId) continue;
		const prevHeight = plan.grid[row - 1]!.height;
		const tailHeight = plan.grid
			.slice(row - 1)
			.reduce((sum, entry) => sum + entry.height, 0);
		const ratio = clampRatio(prevHeight / Math.max(1, tailHeight));
		moves.push({blockId, anchorBlockId: anchor, direction: 'vertical', ratio});
		resizes.push({
			beforeBlockId: anchor,
			afterBlockId: blockId,
			direction: 'vertical',
			ratio,
		});
	}

	// 3. Grid cells left-to-right within each row.
	for (const [row, {widths}] of plan.grid.entries()) {
		for (let col = 1; col < widths.length; col++) {
			const anchor = cellBlocks.get(`${row}:${col - 1}`);
			const blockId = cellBlocks.get(`${row}:${col}`);
			if (!anchor || !blockId) continue;
			const prevWidth = widths[col - 1]!;
			const tailWidth = widths
				.slice(col - 1)
				.reduce((sum, value) => sum + value, 0);
			const ratio = clampRatio(prevWidth / Math.max(1, tailWidth));
			moves.push({
				blockId,
				anchorBlockId: anchor,
				direction: 'horizontal',
				ratio,
			});
			resizes.push({
				beforeBlockId: anchor,
				afterBlockId: blockId,
				direction: 'horizontal',
				ratio,
			});
		}
	}

	return {plan, moves, resizes};
}

const DRAG_RATIO_EPSILON = 0.005;

/**
 * If the horizontal split separating `agentBlockId` and `companionBlockId`
 * changed from `lastAppliedRatio` (i.e. the user dragged the border), return
 * the companion column's new width in cells; otherwise null.
 */
export function measureDraggedCompanionCols(
	layout: RexLayoutNode | null | undefined,
	agentBlockId: string,
	companionBlockId: string,
	companionGroupIds: readonly string[],
	windowGeometry: Geometry,
	lastAppliedRatio: number | null,
): number | null {
	if (lastAppliedRatio === null) return null;
	const found = findSeparatingSplitAnyOrder(
		layout,
		'horizontal',
		agentBlockId,
		companionBlockId,
	);
	if (!found) return null;
	const currentAgentRatio = found.reversed
		? 1 - found.split.ratio
		: found.split.ratio;
	if (Math.abs(currentAgentRatio - lastAppliedRatio) <= DRAG_RATIO_EPSILON) {
		return null;
	}

	const box = boundingCells(layout, companionGroupIds, windowGeometry);
	return box ? box.width : null;
}
