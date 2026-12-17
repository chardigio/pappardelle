// Cross-terminal highlight requests: `pappardelle highlight STA-XXX` asks a
// running TUI to select a space, and with `--focus` to move focus to its
// agent pane.

import {spaceAttention, type RailRow} from './rail-groups.ts';
import {internalEntryCommand} from './runtime.ts';
import {shellQuote} from './shell-quote.ts';
import type {SpaceData} from './types.ts';

/**
 * What the TUI does with the space: select it, select it and focus its agent
 * pane, or select it once the rail lists it, for a space still opening.
 */
export type HighlightMode = 'select' | 'focus' | 'select-when-listed';

export type HighlightRequest = {issueKey: string; mode: HighlightMode};

export const HIGHLIGHT_ACTION_FLOAT_MAIN = '@float:main';
export const HIGHLIGHT_ACTION_NEXT_FIRE = '@next-fire';
export const HIGHLIGHT_ACTION_NEXT_SPACE = '@next-space';
export const HIGHLIGHT_ACTION_PREV_SPACE = '@prev-space';
export const HIGHLIGHT_ACTION_FOCUS_RAIL = '@focus-rail';

export type HighlightAction =
	| {kind: 'float-main'}
	| {kind: 'next-fire'}
	| {kind: 'next-space'}
	| {kind: 'prev-space'}
	| {kind: 'focus-rail'}
	| {kind: 'space'; issueKey: string; mode: HighlightMode};

export function parseHighlightAction(
	request: HighlightRequest,
): HighlightAction {
	switch (request.issueKey) {
		case HIGHLIGHT_ACTION_FLOAT_MAIN: {
			return {kind: 'float-main'};
		}

		case HIGHLIGHT_ACTION_NEXT_FIRE: {
			return {kind: 'next-fire'};
		}

		case HIGHLIGHT_ACTION_NEXT_SPACE: {
			return {kind: 'next-space'};
		}

		case HIGHLIGHT_ACTION_PREV_SPACE: {
			return {kind: 'prev-space'};
		}

		case HIGHLIGHT_ACTION_FOCUS_RAIL: {
			return {kind: 'focus-rail'};
		}

		default: {
			return {kind: 'space', issueKey: request.issueKey, mode: request.mode};
		}
	}
}

/**
 * A shell line that makes `request` in `repo`'s stores in the database at
 * `dbPath`, for the sous-chef key binding to run from tmux. The tmux server's
 * environment is not the TUI's, so the database is named. Its output and
 * failures are dropped: either would put the pane the key was pressed in into
 * view mode.
 */
export function highlightShellCommand(
	repo: string,
	dbPath: string,
	{issueKey, mode}: HighlightRequest,
): string {
	const command = [
		...internalEntryCommand('--internal-state', 'state-cli'),
		'highlight',
		'--repo',
		repo,
		issueKey,
		...(mode === 'focus' ? ['--focus'] : []),
	];
	return `PAPPARDELLE_STATE_DB=${shellQuote(dbPath)} ${command.map(word => shellQuote(word)).join(' ')} >/dev/null 2>&1 || true`;
}

/** The space one repo's running TUI has been asked to select. */
export interface HighlightDao {
	/**
	 * Ask the running TUI to select a space, and with mode `focus` to move
	 * focus to its agent pane. Called by `pappardelle highlight STA-XXX` from another
	 * terminal.
	 */
	request(request: HighlightRequest): Promise<void>;
	/**
	 * Call `listener` with each request made from now on. A request made before
	 * this call is not reported. Returns an unwatch function.
	 */
	watch(listener: (request: HighlightRequest) => void): () => void;
	/** Forget the request, once it has been acted on. */
	clear(): Promise<void>;
}

/**
 * Find the index of a space matching the given issue key.
 * Case-insensitive match against space.name.
 * Returns -1 if not found.
 */
export function findSpaceIndexByIssueKey(
	spaces: readonly SpaceData[],
	issueKey: string,
): number {
	const key = issueKey.toUpperCase();
	return spaces.findIndex(s => s.name.toUpperCase() === key);
}

/**
 * Walk the rail's selectable space rows starting after `selectedIndex`,
 * wrapping around, and return the next space needing attention (or the current
 * space if it is the only one needing attention, or null if none do).
 */
export function findNextFireSpaceKey(
	rows: readonly RailRow[],
	selectedIndex: number,
): string | null {
	const count = rows.length;
	if (count === 0) return null;
	const start =
		selectedIndex >= 0 && selectedIndex < count ? selectedIndex : -1;
	for (let offset = 1; offset <= count; offset++) {
		const index = (start + offset) % count;
		const row = rows[index];
		if (row?.kind === 'space' && spaceAttention(row.space) !== null) {
			return row.space.name;
		}
	}

	return null;
}

/**
 * Walk the rail's selectable space rows in `delta` direction (`1` for next, `-1`
 * for previous), wrapping around at either end.
 */
export function findAdjacentSpaceKey(
	rows: readonly RailRow[],
	selectedIndex: number,
	delta: 1 | -1,
): string | null {
	const count = rows.length;
	if (count === 0) return null;
	const start =
		selectedIndex >= 0 && selectedIndex < count
			? selectedIndex
			: delta === 1
				? -1
				: count;
	for (let offset = 1; offset <= count; offset++) {
		const index = (((start + offset * delta) % count) + count) % count;
		const row = rows[index];
		if (row?.kind === 'space') {
			return row.space.name;
		}
	}

	return null;
}
