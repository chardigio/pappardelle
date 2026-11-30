import {test, expect} from 'bun:test';
import type {ProgramStatusInfo} from './program-status.ts';
import {
	INITIAL_SELECTION,
	settleSelection,
	type Selection,
} from './use-space-selection.ts';

type Status = ProgramStatusInfo['status'];

const rows = (a: Status, b: Status) => [
	{name: 'A', worktreePath: null, programStatus: {status: a}},
	{name: 'B', worktreePath: null, programStatus: {status: b}},
];

type Change = (prev: Selection) => Selection;

/** Applies each change to the selection the previous one left, as `update` does. */
function applyTo(start: Selection, ...changes: Change[]): Selection {
	let selection = start;
	for (const change of changes)
		selection = settleSelection(selection, change(selection));
	return selection;
}

const apply = (...changes: Change[]) => applyTo(INITIAL_SELECTION, ...changes);

const statuses = (a: Status, b: Status) => (prev: Selection) => ({
	...prev,
	spaces: rows(a, b),
});
const select = (selectedIndex: number) => (prev: Selection) => ({
	...prev,
	selectedIndex,
});
const view = (name: string) => (prev: Selection) => ({...prev, viewed: name});
const focus = (terminalFocused: boolean) => (prev: Selection) => ({
	...prev,
	terminalFocused,
});

test('B finishing while A is viewed is unread in the same update as its status', () => {
	const selection = apply(
		statuses('idle', 'working'),
		view('A'),
		statuses('idle', 'idle'),
	);
	expect([...selection.unread.names]).toStrictEqual(['B']);
});

test('scrolling past an unread space leaves it unread until the viewer shows it', () => {
	const finished = apply(
		statuses('idle', 'working'),
		view('A'),
		statuses('idle', 'idle'),
	);
	const scrolledPast = applyTo(finished, select(1), select(0), view('A'));
	expect(scrolledPast.unread.names.has('B')).toBe(true);
	const shown = applyTo(finished, select(1), view('B'));
	expect(shown.unread.names.has('B')).toBe(false);
});

test('moving the selection forgets the old viewed space', () => {
	const selection = apply(statuses('idle', 'idle'), view('A'), select(1));
	expect(selection.viewed).toBe(undefined);
});

test('the viewed space finishing while the terminal is unfocused is unread, and reads on refocus', () => {
	const finished = apply(
		statuses('working', 'idle'),
		view('A'),
		focus(false),
		statuses('idle', 'idle'),
	);
	expect(finished.unread.names.has('A')).toBe(true);
	expect(applyTo(finished, focus(true)).unread.names.has('A')).toBe(false);
});

test('the viewed space finishing while the terminal has focus stays read', () => {
	const selection = apply(
		statuses('working', 'idle'),
		view('A'),
		statuses('idle', 'idle'),
	);
	expect(selection.unread.names.has('A')).toBe(false);
});
