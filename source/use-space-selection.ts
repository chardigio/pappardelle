import {useCallback, useRef, useState, type SetStateAction} from 'react';
import {findSpaceIndexByIssueKey} from './highlight.ts';
import {selectionAfterRemoval, type RailRow} from './rail-groups.ts';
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
	/** A space to select once the rail lists it. */
	pendingSelection?: string;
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

/** The rows the rail draws for `spaces`, outside a search. */
export type DrawRail = (spaces: readonly SpaceData[]) => readonly RailRow[];

/** `selection` with `name` selected, or as it is when no row is `name`. */
function withSelected(selection: Selection, name: string): Selection {
	const selectedIndex = findSpaceIndexByIssueKey(selection.spaces, name);
	return selectedIndex < 0 || selectedIndex === selection.selectedIndex
		? selection
		: {...selection, selectedIndex};
}

export function useSpaceSelection(drawRail: DrawRail) {
	const [state, setState] = useState<Selection>(INITIAL_SELECTION);
	// Read when a refresh lands, so a config reload doesn't remake setSpaces.
	const drawRailNow = useRef(drawRail);
	drawRailNow.current = drawRail;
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
				const pendingIndex =
					prev.pendingSelection === undefined
						? -1
						: findSpaceIndexByIssueKey(spaces, prev.pendingSelection);
				if (pendingIndex !== -1)
					return {
						...prev,
						spaces,
						selectedIndex: pendingIndex,
						pendingSelection: undefined,
					};
				const selectedName = prev.spaces[prev.selectedIndex]?.name;
				const preservedIndex = spaces.findIndex(
					space => space.name === selectedName,
				);
				if (preservedIndex !== -1)
					return {...prev, spaces, selectedIndex: preservedIndex};
				const successor =
					selectedName === undefined
						? undefined
						: selectionAfterRemoval(
								drawRailNow.current(prev.spaces),
								selectedName,
								new Set(spaces.map(space => space.name)),
							);
				const successorIndex =
					successor === undefined
						? -1
						: spaces.findIndex(space => space.name === successor);
				const selectedIndex =
					successorIndex !== -1
						? successorIndex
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

	/**
	 * Selects `name` now, or when `refresh` lists it. A space registered
	 * before the request is in that refresh, so one it leaves out was closed
	 * or never opened, and a later listing doesn't take the selection.
	 */
	const selectWhenListed = useCallback(
		async (name: string, refresh: () => Promise<void>) => {
			update(prev =>
				findSpaceIndexByIssueKey(prev.spaces, name) === -1
					? {...prev, pendingSelection: name}
					: withSelected({...prev, pendingSelection: undefined}, name),
			);
			await refresh();
			update(prev =>
				prev.pendingSelection === name
					? {...prev, pendingSelection: undefined}
					: prev,
			);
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
		selectWhenListed,
		setViewed,
		setTerminalFocused,
	};
}
