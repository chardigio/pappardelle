import type {WidthMethod} from '@opentui/core';
import {AUTO_REMOVE_STATE_TYPES} from './auto-remove.ts';
import type {
	IssueTrackerProvider,
	TrackerIssue,
	TrackerState,
} from './providers/types.ts';
import {displayWidth} from './text-measure.ts';
import {truncateToWidth} from './truncate-to-width.ts';

export type StateChoice =
	// Stands in for the done state until the tracker's states have loaded, so
	// Enter pressed early still closes the issue.
	| {kind: 'close'}
	| {kind: 'set'; state: TrackerState}
	| {kind: 'leave'; currentName: string | undefined; currentDone: boolean};

// tmux can't resize an open popup, so the Close Space state row never wraps.
// A popup narrower than this puts the choice on its own row under the label,
// and is sized one row taller for it.
const STATE_ROW_ONE_LINE_COLS = 40;

/** Whether the Close Space state row takes two rows in `width` cells. */
export function isStateRowSplit(width: number): boolean {
	return width < STATE_ROW_ONE_LINE_COLS;
}

/** A child space that closes with its parent; `title` is its issue's, when known. */
export type ChildSpace = {key: string; title: string | null};

export function canPickCloseState(
	tracker: IssueTrackerProvider | null,
): tracker is IssueTrackerProvider &
	Required<
		Pick<IssueTrackerProvider, 'listStates' | 'setIssueState' | 'closeIssue'>
	> {
	return (
		typeof tracker?.listStates === 'function' &&
		typeof tracker.setIssueState === 'function' &&
		typeof tracker.closeIssue === 'function'
	);
}

/** `childSpaces` are the child spaces that close with it. */
export function closeSpaceContent(
	spaceName: string,
	childSpaces: readonly ChildSpace[],
) {
	const count = childSpaces.length;
	const closing =
		count === 0
			? `space ${spaceName}`
			: `space ${spaceName} and its ${count} child ${count === 1 ? 'space' : 'spaces'}`;
	return {
		title: 'Close Space',
		message: `Close ${closing}?`,
		detail:
			count === 0
				? 'The worktree and git branch will remain on disk.'
				: 'The worktrees and branches will remain on disk.',
		processingMessage: `Closing ${closing}…`,
		isDestructive: true,
	};
}

/** How a Close Space dialog lists the child spaces that close with the space. */
export type ChildRows =
	| {kind: 'all'}
	// The first `shown`, then one row counting the other `more`.
	| {kind: 'some'; shown: number; more: number}
	| {kind: 'none'};

/**
 * The child rows that fit in `available` rows. The question gives their
 * number either way, so the list gives way before the issue state, the note
 * and the keys do, and a count with no child above it is left out.
 */
export function closeChildRows(available: number, children: number): ChildRows {
	if (children <= available) return {kind: 'all'};
	if (available < 2) return {kind: 'none'};
	const shown = available - 1;
	return {kind: 'some', shown, more: children - shown};
}

/**
 * How a Close Space dialog fills its rows: the child rows it lists, and
 * whether it draws the blank rows between its sections, which give way one by
 * one where they don't fit.
 */
export type CloseLayout = {children: ChildRows; gaps: boolean};

// Under the title, the question and the note, and under the issue state where
// the dialog has one.
const SECTION_GAPS = 3;
const STATE_GAP = 1;

/**
 * The layout that fits in `available` rows besides the dialog's text. With a
 * list, the blank rows go together, and only where that lists every child or a
 * spaced list would show none: spacing dropped here and there beside it reads
 * as uneven. The one under the list stays whenever it shows, or the issue state
 * reads as one more child. A dialog that lists none is spaced as a lone
 * space's.
 */
export function closeLayout(
	available: number,
	children: number,
	picksState: boolean,
): CloseLayout {
	if (children === 0) return {children: {kind: 'all'}, gaps: true};
	const gaps = SECTION_GAPS + (picksState ? STATE_GAP : 0);
	const spaced = closeChildRows(available - gaps - 1, children);
	const tight = closeChildRows(available - 1, children);
	if (spaced.kind === 'all' || (spaced.kind === 'some' && tight.kind !== 'all'))
		return {children: spaced, gaps: true};
	return {children: tight, gaps: tight.kind === 'none'};
}

/**
 * A child space's row in `width` cells: its key, then its title cut to what
 * the key leaves, the way the rail cuts a row's title.
 */
export function closeChildRow(
	{key, title}: ChildSpace,
	width: number,
	widthMethod: WidthMethod,
): string {
	const cut = truncateToWidth(
		title ?? '',
		width - displayWidth(key, widthMethod) - 1,
		widthMethod,
	);
	return cut ? `${key} ${cut}` : key;
}

const DONE_KEY = 'done';
const PREFERRED_DONE_ID = 'closed';

export function choiceKey(choice: StateChoice): string {
	switch (choice.kind) {
		case 'close': {
			return DONE_KEY;
		}

		case 'set': {
			return choice.state.id === PREFERRED_DONE_ID
				? DONE_KEY
				: `set:${choice.state.id}`;
		}

		case 'leave': {
			return 'leave';
		}
	}
}

/** `states` is null while loading and when the load failed. */
export function buildStateChoices(
	states: TrackerState[] | null,
	current: TrackerIssue | null | undefined,
): StateChoice[] {
	const currentName = current?.state.name;
	const leave: StateChoice = {
		kind: 'leave',
		currentName,
		currentDone:
			(current !== null &&
				current !== undefined &&
				AUTO_REMOVE_STATE_TYPES.has(current.state.type)) ||
			(states ?? []).some(state => state.done && state.name === currentName),
	};
	if (!states || states.length === 0) return [{kind: 'close'}, leave];
	// The current state is already offered as "Leave as <current>".
	const others = states.filter(state => state.name !== currentName);
	return [
		...others.map(state => ({kind: 'set', state}) satisfies StateChoice),
		leave,
	];
}

export function defaultChoiceKey(choices: StateChoice[]): string {
	if (choices.some(choice => choice.kind === 'leave' && choice.currentDone))
		return 'leave';
	if (choices.some(choice => choiceKey(choice) === DONE_KEY)) return DONE_KEY;
	const firstDone = choices.find(
		choice => choice.kind === 'set' && choice.state.done,
	);
	return firstDone ? choiceKey(firstDone) : choiceKey(choices[0]!);
}

export function cycleChoice(
	index: number,
	count: number,
	direction: 'left' | 'right',
): number {
	if (count <= 0) return 0;
	const step = direction === 'right' ? 1 : -1;
	return (((index + step) % count) + count) % count;
}

export function choiceLabel(choice: StateChoice): string {
	switch (choice.kind) {
		case 'close': {
			return 'Closed';
		}

		case 'set': {
			return choice.state.name;
		}

		case 'leave': {
			return choice.currentName
				? `Leave as ${choice.currentName}`
				: 'Leave unchanged';
		}
	}
}

/** Resolves false when the tracker rejected the write. */
export async function applyStateChoice(
	tracker: IssueTrackerProvider,
	issueKey: string,
	choice: StateChoice | undefined,
): Promise<boolean> {
	if (!choice) return true;
	switch (choice.kind) {
		case 'close': {
			return (await tracker.closeIssue?.(issueKey)) ?? false;
		}

		case 'set': {
			return (
				(await tracker.setIssueState?.(issueKey, choice.state.id)) ?? false
			);
		}

		case 'leave': {
			return true;
		}
	}
}
