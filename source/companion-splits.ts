// A companion's panes, named: `main`, the companion's own program, and the
// splits beside it. Under tmux a split is a session of its own next to the
// space's companion session, so the TUI can show it in a framed pane of its
// own. Its arrangement lives in session options, read back in one list-sessions:
// @pappa_split is the way it was split off main, @pappa_size its size along
// that axis, and @pappa_order when it was made, so the TUI replays the splits
// in the order they were made.

import {PROGRAM_TTY_OPTION} from './proxied-program.ts';
import {parsePaneWidth, type PaneWidth} from './layout-sizing.ts';

/** The name of the companion's own pane, which the session starts with. */
export const MAIN_PANE = 'main';

// A name becomes part of a tmux session name, and `~` joins it to the
// companion's name, so it can't hold `~` or anything tmux rewrites.
export const PANE_NAME_PATTERN = /^[a-z\d][a-z\d-]*$/;

export function isPaneName(value: unknown): value is string {
	return typeof value === 'string' && PANE_NAME_PATTERN.test(value);
}

export const PANE_NAME_RULE =
	'lowercase letters, digits and dashes, starting with a letter or digit';

export type SplitDirection = 'right' | 'down';

export const DEFAULT_SPLIT: SplitDirection = 'down';

export function isSplitDirection(value: unknown): value is SplitDirection {
	return value === 'right' || value === 'down';
}

// No session name Pappardelle creates has a `~`, so a split's owner is
// everything before the first one.
const SEPARATOR = '~';

export function splitSessionName(
	companionSession: string,
	name: string,
): string {
	return `${companionSession}${SEPARATOR}${name}`;
}

/** The companion session a split session belongs to, or the name itself. */
export function owningCompanionSession(session: string): string {
	const index = session.indexOf(SEPARATOR);
	return index === -1 ? session : session.slice(0, index);
}

export type CompanionSplit = {
	name: string;
	session: string;
	split: SplitDirection;
	size: PaneWidth | null;
	order: number;
	paneId: string;
	command: string;
	/** The tty its graphics proxy runs the program on, or empty. */
	programTty: string;
	width: number;
	height: number;
	/** A viewer has it attached, which is the TUI showing it. */
	shown: boolean;
	startCommand: string;
};

/** The session options a split's arrangement is kept in. */
export const SPLIT_OPTION = {
	split: '@pappa_split',
	size: '@pappa_size',
	order: '@pappa_order',
	/** On the companion session: its configured splits were started. */
	seeded: '@pappa_splits_seeded',
} as const;

const LIST_FIELDS = [
	'#{session_name}',
	`#{${SPLIT_OPTION.split}}`,
	`#{${SPLIT_OPTION.size}}`,
	`#{${SPLIT_OPTION.order}}`,
	'#{pane_id}',
	'#{pane_current_command}',
	'#{pane_width}',
	'#{pane_height}',
	'#{session_attached}',
	`#{${SPLIT_OPTION.seeded}}`,
	`#{${PROGRAM_TTY_OPTION}}`,
	'#{pane_start_command}',
];

export const SPLIT_LIST_FORMAT = LIST_FIELDS.join('\t');

export type SplitSessionListing = {
	/** The companion session itself, or null when it isn't running. */
	companion: {seeded: boolean} | null;
	splits: CompanionSplit[];
};

/** One companion's session and its splits, from list-sessions in SPLIT_LIST_FORMAT. */
export function parseCompanionListing(
	stdout: string,
	companionSession: string,
): SplitSessionListing {
	const prefix = splitSessionName(companionSession, '');
	let companion: SplitSessionListing['companion'] = null;
	const splits: CompanionSplit[] = [];
	for (const line of stdout.split('\n')) {
		const [
			session,
			split,
			size,
			order,
			paneId,
			command,
			width,
			height,
			attached,
			seeded,
			programTty,
			...start
		] = line.split('\t');
		if (session === companionSession) companion = {seeded: Boolean(seeded)};
		if (!session?.startsWith(prefix) || !isSplitDirection(split)) continue;
		splits.push({
			name: session.slice(prefix.length),
			session,
			split,
			size: size ? parsePaneWidth(size) : null,
			order: Number(order) || 0,
			paneId: paneId ?? '',
			command: command ?? '',
			programTty: programTty ?? '',
			width: Number(width),
			height: Number(height),
			shown: Number(attached) > 0,
			startCommand: start.join('\t'),
		});
	}

	splits.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
	return {companion, splits};
}

/** `set-option` for one of a split's options. */
export function splitOptionArgs(
	session: string,
	name: keyof typeof SPLIT_OPTION,
	value: string | number,
): string[] {
	return [
		'set-option',
		'-t',
		`=${session}:`,
		SPLIT_OPTION[name],
		String(value),
	];
}

/**
 * What decides the outer panes' arrangement: the splits' names and
 * directions, in the order they were made. Size is left out, since a new
 * size is a resize of the panes already there, and so is when they were
 * made, so two spaces with the same splits share their panes.
 */
export function splitSignature(
	splits: ReadonlyArray<{name: string; split: SplitDirection}>,
): string {
	return JSON.stringify(splits.map(split => [split.name, split.split]));
}

/**
 * The order a new split is shown in, after every split already there: when
 * it was made, except that two made within one tick keep the order they were
 * made in.
 */
export function nextSplitOrder(
	existing: readonly number[],
	now: number,
): number {
	return Math.max(now, ...existing.map(order => order + 1));
}

/** The smallest the companion's main pane is left, so its frame still shows. */
export const MIN_MAIN_PANE = {width: 10, height: 5};

/** The cells a host's frame takes between two panes beyond tmux's one-cell border. */
export type PaneOverhead = {width: number; height: number};

/** tmux draws nothing between two panes but the border. */
export const NO_PANE_OVERHEAD: PaneOverhead = {width: 0, height: 0};

type Axis = 'width' | 'height';

function axisOf(split: SplitDirection): Axis {
	return split === 'right' ? 'width' : 'height';
}

/**
 * Each split's size in cells along its axis, in the order the splits are
 * made. Each split comes off main, so main shrinks as they're made: a size
 * is cells or a percentage of the companion column, capped so main keeps
 * `MIN_MAIN_PANE`. The splits with no size share what the sized ones leave
 * on their axis evenly with main, so one takes half and many still all fit.
 * `column` is main's own cells before any split, and `overhead` what the
 * host's frames take besides the border.
 */
export function splitTargets(
	splits: ReadonlyArray<{split: SplitDirection; size: PaneWidth | null}>,
	column: {width: number; height: number},
	overhead: PaneOverhead,
): number[] {
	const gap = (axis: Axis) => 1 + overhead[axis];
	const sized = place(splits, column, gap, () => 0);
	const unsized = {width: 0, height: 0};
	for (const {split, size} of splits)
		if (size === null) unsized[axisOf(split)]++;
	const share = (axis: Axis) => {
		// Every unsized split costs main the gap between them too.
		const left = sized.main[axis] - unsized[axis] * gap(axis);
		const count = unsized[axis];
		if (count === 0) return 0;
		return Math.min(
			Math.floor(left / (count + 1)),
			Math.floor((left - MIN_MAIN_PANE[axis]) / count),
		);
	};

	return place(splits, column, gap, share).cells;
}

function place(
	splits: ReadonlyArray<{split: SplitDirection; size: PaneWidth | null}>,
	column: {width: number; height: number},
	gap: (axis: Axis) => number,
	unsizedShare: (axis: Axis) => number,
): {cells: number[]; main: {width: number; height: number}} {
	const main = {...column};
	const shares = {width: unsizedShare('width'), height: unsizedShare('height')};
	const cells = splits.map(({split, size}) => {
		const axis = axisOf(split);
		if (size === null && shares[axis] === 0) return 0;
		// Every split costs main the gap between them as well as its own cells.
		const room = main[axis] - gap(axis) - MIN_MAIN_PANE[axis];
		const length = split === 'right' ? column.width : column.height;
		const wanted =
			size === null
				? shares[axis]
				: typeof size === 'number'
					? size
					: Math.floor((length * Number.parseFloat(size)) / 100);
		const placed = Math.max(1, Math.min(wanted, room));
		main[axis] -= placed + gap(axis);
		return placed;
	});
	return {cells, main};
}

type Area = {width: number; height: number};

/** Where a split goes: beside main at its size, or in a cell of the grid. */
export type SplitPlacement =
	| {kind: 'side'; cells: number}
	| {kind: 'grid'; row: number; column: number; width: number; height: number}
	/** Left out: the column has no room for it. */
	| {kind: 'hidden'};

/** The grid's rows, top to bottom, each with its cells' widths left to right. */
export type GridRow = {height: number; widths: number[]};

export type CompanionLayout = {
	/** One for each split, in the order the splits were made. */
	placements: SplitPlacement[];
	/** Main is the first cell, and the splits with no size fill the rest. */
	grid: GridRow[];
};

// Terminal cells are about twice as tall as they are wide, so a grid cell
// of 40x20 cells looks square.
const CELL_ASPECT = 2;

/**
 * How tmux shares the companion column. A split with a size comes off main
 * on its side, as `splitTargets` places it. Main and the splits with no size
 * then share what is left as a grid of even cells, as near square as the
 * area allows; a last row that isn't full stretches its cells across.
 */
export function companionLayout(
	splits: ReadonlyArray<{split: SplitDirection; size: PaneWidth | null}>,
	column: Area,
): CompanionLayout {
	const sides = place(
		splits,
		column,
		() => 1,
		() => 0,
	);
	// A column too small for every split to get a cell shows those it can,
	// main first, then the splits in the order they were made.
	let shown = 1 + splits.filter(({size}) => size === null).length;
	let grid = gridRows(shown, sides.main);
	while (!grid && shown > 1) grid = gridRows(--shown, sides.main);
	grid ??= [{height: sides.main.height, widths: [sides.main.width]}];
	const cells = grid.flatMap((row, rowIndex) =>
		row.widths.map((width, columnIndex) => ({
			row: rowIndex,
			column: columnIndex,
			width,
			height: row.height,
		})),
	);
	// Cell 0 is main's.
	let next = 1;
	const placements = splits.map(({size}, index): SplitPlacement => {
		if (size !== null) return {kind: 'side', cells: sides.cells[index]!};
		const cell = cells[next++];
		return cell ? {kind: 'grid', ...cell} : {kind: 'hidden'};
	});
	return {placements, grid};
}

/** The grid of `count` cells, or undefined when they can't each have one. */
function gridRows(count: number, area: Area): GridRow[] | undefined {
	let best: {rows: GridRow[]; skew: number} | undefined;
	for (let columns = 1; columns <= count; columns++) {
		const rows = Math.ceil(count / columns);
		const width = (area.width - (columns - 1)) / columns;
		const height = (area.height - (rows - 1)) / rows;
		if (width < 1 || height < 1) continue;
		const skew = Math.abs(Math.log(width / (height * CELL_ASPECT)));
		if (best && skew >= best.skew) continue;
		const heights = evenly(area.height, rows);
		best = {
			skew,
			rows: heights.map((rowHeight, row) => ({
				height: rowHeight,
				widths: evenly(area.width, Math.min(columns, count - row * columns)),
			})),
		};
	}

	return best?.rows;
}

/** `length` cut into `parts` with a one-cell gap between each, the first longest. */
function evenly(length: number, parts: number): number[] {
	const room = length - (parts - 1);
	return Array.from(
		{length: parts},
		(_, index) => Math.floor(room / parts) + (index < room % parts ? 1 : 0),
	);
}
