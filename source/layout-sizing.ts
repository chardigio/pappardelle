/**
 * Pure layout calculation functions for pappardelle pane sizing.
 *
 * These functions have no external dependencies (no tmux, no logging)
 * making them easy to unit test.
 */

import {BOX_FRAME_ROWS} from './list-view-sizing.ts';

// ============================================================================
// Layout Constants
// ============================================================================

/** Layout threshold: screens narrower than this use vertical stacking */
export const NARROW_SCREEN_THRESHOLD = 90;

/** Minimum pane widths (in characters) for horizontal layout */
export const MIN_LIST_WIDTH = 15;
export const MAX_LIST_WIDTH = 40;
export const MIN_CLAUDE_WIDTH = 40;
export const MIN_COMPANION_WIDTH = 20; // Companion can be squished but needs at least this much
export const MAX_COMPANION_WIDTH = 86; // 85 is the supposed breakpoint, but rounding errors sometimes cause vertical rendering at exactly 85, so we use 86 conservatively

/** Height constraints for vertical layout (in rows) */
export const MAX_LIST_HEIGHT = 14;
export const DEFAULT_MIN_LIST_HEIGHT = 8;
// The stacked rail is one box: its frame. The workspace name and the count sit
// in the frame's border, so the status row shows only for a message or a
// search, and then takes a list row for that time (STA-3146).
const STACKED_CHROME_ROWS = BOX_FRAME_ROWS;

/** Max fraction of usable height the list pane can take in vertical layout */
export const MAX_LIST_HEIGHT_RATIO = 0.25;

/**
 * The spaces a stacked rail shows however short the screen, such as a phone's:
 * three one-line rows, or one two-line row.
 */
export const MIN_STACKED_SPACES = {1: 3, 2: 1} as const;

/**
 * Narrowest rail a hand-drag may produce.
 *
 * `MIN_LIST_WIDTH` (15) is the floor for the *derived* width, where a readable
 * title still matters. A deliberate drag has different intent: people shrink
 * the rail down to the issue key alone, so the manual floor is the width of an
 * icon plus a short key such as `STA-2040`. Below 8 the rail stops carrying
 * information at all. See STA-2040.
 */
export const MIN_RAIL_OVERRIDE_WIDTH = 8;

// ============================================================================
// Explicit Pane Widths
// ============================================================================

/**
 * A pane width set in config or by dragging a border: a column count, or a
 * share of the width the three panes split between them, such as `"25%"`.
 */
export type PaneWidth = number | `${number}%`;

/**
 * Widths that replace the derived ones in horizontal layout. `null` or absent
 * leaves that pane to the derived layout.
 */
export interface PaneWidths {
	rail?: PaneWidth | null;
	claude?: PaneWidth | null;
	companion?: PaneWidth | null;
}

export function isPaneWidth(value: unknown): value is PaneWidth {
	if (typeof value === 'number') return Number.isInteger(value) && value > 0;
	if (typeof value !== 'string') return false;
	const match = /^(\d+(?:\.\d+)?)%$/.exec(value);
	if (!match) return false;
	const percent = Number(match[1]);
	return percent > 0 && percent <= 100;
}

/** Read a width as typed, `30` or `30%`, or null when it isn't one. */
export function parsePaneWidth(text: string): PaneWidth | null {
	const value: unknown = /^\d+$/.test(text) ? Number(text) : text;
	return isPaneWidth(value) ? value : null;
}

export function resolvePaneWidth(
	width: PaneWidth,
	usableWidth: number,
): number {
	if (typeof width === 'number') return Math.floor(width);
	return Math.floor((usableWidth * Number.parseFloat(width)) / 100);
}

/** The side pane that gives up columns first when the side panes don't fit. */
export type YieldingPane = 'rail' | 'companion';

/** Whether a narrow screen stacks the rail above the agent, or stays side by side. */
export type Stacking = 'when-narrow' | 'never';

/** How a host lays out the rail, agent and companion. */
export type PaneHost = {
	stacking: Stacking;
	/** The columns the host draws between two panes side by side. */
	borderColumns: number;
};

export const TMUX_PANE_HOST: PaneHost = {
	stacking: 'when-narrow',
	borderColumns: 1,
};

/**
 * Fit the two side panes around a claude pane of at least `MIN_CLAUDE_WIDTH`.
 *
 * When they do not fit, `yieldsFirst` gives up columns first, then the other.
 * A space's own companion width yields first: it was set in another window
 * size, or by another backend, and must not squeeze the rail every space shares.
 * The floors win over the claude minimum when there is no room for all three.
 */
export function fitSidePanes(
	railWidth: number,
	companionWidth: number,
	usableWidth: number,
	yieldsFirst: YieldingPane = 'rail',
): {railWidth: number; companionWidth: number} {
	const sides = {
		rail: Math.max(MIN_RAIL_OVERRIDE_WIDTH, Math.floor(railWidth)),
		companion: Math.max(MIN_COMPANION_WIDTH, Math.floor(companionWidth)),
	};
	const floors = {
		rail: MIN_RAIL_OVERRIDE_WIDTH,
		companion: MIN_COMPANION_WIDTH,
	};
	let excess = sides.rail + sides.companion + MIN_CLAUDE_WIDTH - usableWidth;
	const order: YieldingPane[] =
		yieldsFirst === 'rail' ? ['rail', 'companion'] : ['companion', 'rail'];
	for (const side of order) {
		if (excess <= 0) break;
		const taken = Math.min(excess, sides[side] - floors[side]);
		sides[side] -= taken;
		excess -= taken;
	}

	return {railWidth: sides.rail, companionWidth: sides.companion};
}

// ============================================================================
// Types
// ============================================================================

/**
 * Layout configuration returned by calculateLayoutForSize: heights when
 * stacked, widths side by side.
 */
export type LayoutConfig =
	| {
			direction: 'vertical';
			listHeight: number;
			agentHeight: number;
			listWidth?: undefined;
			agentWidth?: undefined;
			companionWidth?: undefined;
	  }
	| {
			direction: 'horizontal';
			listWidth: number;
			agentWidth: number;
			companionWidth: number;
			listHeight?: undefined;
			agentHeight?: undefined;
	  };

// ============================================================================
// Pure Layout Calculation Functions
// ============================================================================

// With no agent rows above them, an empty list still keeps a row for its
// empty state.
function sessionRows(sessionCount: number, pinnedRows: number): number {
	return pinnedRows > 0 ? sessionCount : Math.max(1, sessionCount);
}

/**
 * Calculate the ideal list pane height based on session count.
 * This is a pure function for testability.
 *
 * @param sessionCount - Number of active Claude sessions
 * @param linesPerItem - Terminal rows each session takes (2 in two-line layout)
 * @param pinnedRows - Agent rows above the sessions, one line each whatever
 *   the layout
 * @returns Ideal height in rows for the list pane
 *
 * The pane holds the agent rows and every session, all
 * inside the rail's frame, then is clamped between min(ideal,
 * DEFAULT_MIN_LIST_HEIGHT) and MAX_LIST_HEIGHT.
 *
 * Note: calculateLayoutForSize applies an additional proportional cap
 * based on terminal height (MAX_LIST_HEIGHT_RATIO) so the list doesn't
 * dominate small screens.
 */
export function calculateIdealListHeightForCount(
	sessionCount: number,
	linesPerItem: 1 | 2 = 1,
	pinnedRows = 0,
): number {
	const idealHeight =
		pinnedRows +
		sessionRows(sessionCount, pinnedRows) * linesPerItem +
		STACKED_CHROME_ROWS;

	// Minimum is the smaller of ideal or default (don't force default num rows if we only need 4)
	const minHeight = Math.min(idealHeight, DEFAULT_MIN_LIST_HEIGHT);

	// Clamp between min and max
	return Math.max(minHeight, Math.min(idealHeight, MAX_LIST_HEIGHT));
}

/**
 * Calculate pane layout based on terminal dimensions.
 * This is a pure function for testability - accepts sessionCount as parameter.
 *
 * @param totalWidth - Total terminal width in characters
 * @param totalHeight - Total terminal height in rows
 * @param sessionCount - Number of active sessions (for vertical layout list height)
 * @param widths - Pane widths from config or a hand-drag that replace the
 *   derived ones. Only meaningful in horizontal layout.
 * @param linesPerItem - Terminal rows each session takes in the list
 * @param pinnedRows - Agent rows above the sessions, one line each
 * @param yieldsFirst - The side pane that gives up columns first when they do not fit
 * @param host - Whether a narrow screen stacks, and the border columns between panes
 * @returns LayoutConfig with direction and pane dimensions
 *
 * Layout modes:
 * - Narrow screens (< 90 chars): Vertical layout with list on top, agent below, no companion
 * - Wide screens (>= 90 chars): Horizontal layout [list] [claude] [companion]
 */
export function calculateLayoutForSize(
	totalWidth: number,
	totalHeight: number,
	sessionCount: number,
	widths: PaneWidths = {},
	linesPerItem: 1 | 2 = 1,
	pinnedRows = 0,
	yieldsFirst: YieldingPane = 'rail',
	host: PaneHost = TMUX_PANE_HOST,
): LayoutConfig {
	// Narrow screen: use vertical layout
	if (host.stacking === 'when-narrow' && totalWidth < NARROW_SCREEN_THRESHOLD) {
		// A stacking host draws one border row between the rail and the agent,
		// as tmux does; the agent gets the rest.
		const usableHeight = totalHeight - 1;

		// Cap list height proportionally so it doesn't dominate small screens
		const maxListForScreen = Math.max(
			3,
			Math.floor(usableHeight * MAX_LIST_HEIGHT_RATIO),
		);
		const fewestRows =
			pinnedRows +
			Math.min(
				sessionRows(sessionCount, pinnedRows),
				MIN_STACKED_SPACES[linesPerItem],
			) *
				linesPerItem +
			STACKED_CHROME_ROWS;
		const listHeight = Math.max(
			fewestRows,
			Math.min(
				calculateIdealListHeightForCount(
					sessionCount,
					linesPerItem,
					pinnedRows,
				),
				maxListForScreen,
			),
		);
		const agentHeight = usableHeight - listHeight;

		return {
			direction: 'vertical',
			listHeight,
			agentHeight,
		};
	}

	// Wide screen: use horizontal layout, with a border between each two of
	// the three panes
	const usableWidth = totalWidth - 2 * host.borderColumns;

	// Minimum total required
	const minTotal = MIN_LIST_WIDTH + MIN_CLAUDE_WIDTH + MIN_COMPANION_WIDTH;

	if (usableWidth <= minTotal) {
		// Very narrow: give each the minimum, companion may get nothing
		const remaining = usableWidth - MIN_LIST_WIDTH - MIN_CLAUDE_WIDTH;
		return {
			direction: 'horizontal',
			listWidth: MIN_LIST_WIDTH,
			agentWidth: MIN_CLAUDE_WIDTH,
			companionWidth: Math.max(0, remaining),
		};
	}

	// Target proportions: list ~24%, claude ~38%, companion ~38%
	// Calculate ideal widths as proportions of the total usable space,
	// but clamp between min/max constraints.
	let listWidth = Math.min(
		MAX_LIST_WIDTH,
		Math.max(MIN_LIST_WIDTH, Math.floor(usableWidth * 0.24)),
	);
	let agentWidth = Math.max(MIN_CLAUDE_WIDTH, Math.floor(usableWidth * 0.38));
	let companionWidth = usableWidth - listWidth - agentWidth;

	// Ensure companion doesn't go below minimum (give back from largest panes)
	if (companionWidth < MIN_COMPANION_WIDTH) {
		companionWidth = MIN_COMPANION_WIDTH;
		// Redistribute remaining between list and claude proportionally
		const remaining = usableWidth - companionWidth;
		listWidth = Math.min(
			MAX_LIST_WIDTH,
			Math.max(MIN_LIST_WIDTH, Math.floor((remaining * 0.24) / 0.62)),
		);
		agentWidth = remaining - listWidth;
	}

	// Cap companion at maximum, give excess to claude
	if (companionWidth > MAX_COMPANION_WIDTH) {
		const excess = companionWidth - MAX_COMPANION_WIDTH;
		companionWidth = MAX_COMPANION_WIDTH;
		agentWidth += excess;
	}

	const resolve = (width: PaneWidth | null | undefined) =>
		width === null || width === undefined
			? null
			: resolvePaneWidth(width, usableWidth);
	const rail = resolve(widths.rail);
	const companion = resolve(widths.companion);
	// Claude takes whatever the side panes leave, so its own width only decides
	// the layout when one of them is unset.
	const claude =
		rail !== null && companion !== null ? null : resolve(widths.claude);

	if (rail !== null || companion !== null || claude !== null) {
		let railTarget = rail ?? listWidth;
		let companionTarget = companion ?? companionWidth;
		if (claude !== null) {
			if (rail === null && companion !== null)
				railTarget = usableWidth - companion - claude;
			else companionTarget = usableWidth - railTarget - claude;
		}

		const fitted = fitSidePanes(
			railTarget,
			companionTarget,
			usableWidth,
			yieldsFirst,
		);
		listWidth = fitted.railWidth;
		companionWidth = fitted.companionWidth;
		agentWidth = usableWidth - listWidth - companionWidth;
	}

	return {
		direction: 'horizontal',
		listWidth,
		agentWidth,
		companionWidth,
	};
}
