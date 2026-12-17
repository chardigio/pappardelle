import {useCallback, useRef, useState, type SetStateAction} from 'react';
import {findSpaceIndexByIssueKey} from './highlight.ts';
import {NOTHING_UNREAD, nextUnread, type UnreadState} from './space-unread.ts';
import type {SpaceData} from './types.ts';

export type Selection = {
	spaces: SpaceData[];
	selectedIndex: number;
	unread: UnreadState;
	/** The space the agent viewer last finished attaching to, while still selected. */
	viewed: string | undefined;
	/** Whether some client of the outer session has terminal focus. */
	terminalFocused: boolean;
};

export const INITIAL_SELECTION: Selection = {
	spaces: [],
	selectedIndex: 0,
	unread: NOTHING_UNREAD,
	viewed: undefined,
	terminalFocused: true,
};

/**
 * The space the user is looking at: the one the viewer shows, while the
 * terminal has focus. Moving the selection only counts once the viewer has
 * caught up, so scrolling past a row doesn't read it.
 */
export function lookedAtSpace(selection: Selection): string | undefined {
	return selection.terminalFocused ? selection.viewed : undefined;
}

/** Brings `viewed` and unread up to date with a changed selection. */
export function settleSelection(prev: Selection, next: Selection): Selection {
	const selectedName = next.spaces[next.selectedIndex]?.name;
	const viewed = next.viewed === selectedName ? next.viewed : undefined;
	const withViewed = viewed === next.viewed ? next : {...next, viewed};
	const unread = nextUnread(
		prev.unread,
		withViewed.spaces,
		lookedAtSpace(withViewed),
	);
	return unread === withViewed.unread ? withViewed : {...withViewed, unread};
}

/** `selection` with `name` selected, or as it is when no row is `name`. */
function withSelected(selection: Selection, name: string): Selection {
	const selectedIndex = findSpaceIndexByIssueKey(selection.spaces, name);
	return selectedIndex < 0 || selectedIndex === selection.selectedIndex
		? selection
		: {...selection, selectedIndex};
}

/**
 * Selects a space the user opened, once it is on the rail, unless they moved
 * the selection off `from`, the space selected when they opened it.
 */
export function selectOpened(
	selection: Selection,
	name: string,
	from: string | undefined,
): Selection {
	if (selection.spaces[selection.selectedIndex]?.name !== from)
		return selection;
	return withSelected(selection, name);
}

export function useSpaceSelection() {
	const [state, setState] = useState<Selection>(INITIAL_SELECTION);
	// For callbacks that outlive the render they were made in.
	const latest = useRef(state);
	latest.current = state;
	const current = useCallback(() => latest.current, []);

	// Every change to rows, selection, the viewed space or focus brings unread
	// along in the same update, so no report goes out with a stale unread set.
	const update = useCallback((change: (prev: Selection) => Selection) => {
		setState(prev => {
			const next = change(prev);
			return next === prev ? prev : settleSelection(prev, next);
		});
	}, []);

	// Keep selection and rows in the same update so attachment effects never
	// observe another workspace at the old row index during a refresh.
	const setSpaces = useCallback(
		(change: SetStateAction<SpaceData[]>) => {
			update(prev => {
				const spaces =
					typeof change === 'function' ? change(prev.spaces) : change;
				if (spaces === prev.spaces) return prev;
				const selectedName = prev.spaces[prev.selectedIndex]?.name;
				const preservedIndex = spaces.findIndex(
					space => space.name === selectedName,
				);
				const selectedIndex =
					preservedIndex !== -1
						? preservedIndex
						: Math.max(0, Math.min(prev.selectedIndex, spaces.length - 1));
				return {...prev, spaces, selectedIndex};
			});
		},
		[update],
	);

	// Resolved against the rows the update lands on: a refresh can still be
	// queued, not yet drawn, when a key moves the selection.
	const moveSelection = useCallback(
		(step: -1 | 1) => {
			update(prev => {
				const selectedIndex = Math.max(
					0,
					Math.min(prev.selectedIndex + step, prev.spaces.length - 1),
				);
				return selectedIndex === prev.selectedIndex
					? prev
					: {...prev, selectedIndex};
			});
		},
		[update],
	);

	const selectSpace = useCallback(
		(name: string) => {
			update(prev => withSelected(prev, name));
		},
		[update],
	);

	const selectOpenedSpace = useCallback(
		(name: string, from: string | undefined) => {
			update(prev => selectOpened(prev, name, from));
		},
		[update],
	);

	const setViewed = useCallback(
		(name: string) => {
			update(prev => (prev.viewed === name ? prev : {...prev, viewed: name}));
		},
		[update],
	);

	const setTerminalFocused = useCallback(
		(terminalFocused: boolean) => {
			update(prev =>
				prev.terminalFocused === terminalFocused
					? prev
					: {...prev, terminalFocused},
			);
		},
		[update],
	);

	return {
		...state,
		current,
		setSpaces,
		moveSelection,
		selectSpace,
		selectOpenedSpace,
		setViewed,
		setTerminalFocused,
	};
}
