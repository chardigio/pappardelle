import {test, expect} from 'bun:test';
import type {ProgramStatusInfo} from './program-status.ts';
import {NOTHING_UNREAD, nextUnread, type UnreadState} from './space-unread.ts';
import type {SpaceData} from './types.ts';

function space(name: string, status?: ProgramStatusInfo['status']): SpaceData {
	return {
		name,
		worktreePath: null,
		...(status ? {programStatus: {status}} : {}),
	};
}

/** Runs the statuses of space A through `nextUnread` in turn. */
function walk(
	statuses: Array<ProgramStatusInfo['status'] | undefined>,
	lookedAt?: string,
): UnreadState {
	let state = NOTHING_UNREAD;
	for (const status of statuses)
		state = nextUnread(state, [space('A', status)], lookedAt);
	return state;
}

test('a space already at rest when the TUI starts is read', () => {
	expect(walk([undefined, 'unknown', 'done']).names.has('A')).toBe(false);
	expect(walk(['unknown', 'idle']).names.has('A')).toBe(false);
});

test('a turn that finishes while another space is looked at is unread', () => {
	expect(walk(['working', 'idle'], 'B').names.has('A')).toBe(true);
	expect(walk(['idle', 'working', 'done'], 'B').names.has('A')).toBe(true);
	expect(walk(['blocked', 'done']).names.has('A')).toBe(true);
});

test('a turn that finishes while its space is looked at stays read', () => {
	expect(walk(['working', 'idle'], 'A').names.has('A')).toBe(false);
});

test('a hook status that decays to unknown mid-turn still counts the finish', () => {
	expect(walk(['working', 'unknown', 'idle']).names.has('A')).toBe(true);
});

test('unknown neither clears unread nor counts as a new status', () => {
	expect(walk(['working', 'idle', 'unknown']).names.has('A')).toBe(true);
	expect(walk(['working', 'idle', 'unknown', 'idle']).names.has('A')).toBe(
		true,
	);
});

test('an agent going back to rest without working is not a finished turn', () => {
	expect(walk(['blocked', 'idle']).names.has('A')).toBe(false);
	expect(walk(['idle', 'idle']).names.has('A')).toBe(false);
});

test('looking at the space or the agent working again clears unread', () => {
	const finished = walk(['working', 'idle']);
	expect(nextUnread(finished, [space('A', 'idle')], 'A').names.has('A')).toBe(
		false,
	);
	expect(
		nextUnread(finished, [space('A', 'working')], undefined).names.has('A'),
	).toBe(false);
	expect(
		nextUnread(finished, [space('A', 'error')], undefined).names.has('A'),
	).toBe(false);
});

test('a space that leaves the rail is forgotten', () => {
	const finished = walk(['working', 'idle']);
	const gone = nextUnread(finished, [], undefined);
	expect(gone.names.has('A')).toBe(false);
	expect(gone.known.has('A')).toBe(false);
	expect(nextUnread(gone, [space('A', 'idle')], undefined).names.has('A')).toBe(
		false,
	);
});

test('nothing changing returns the same state', () => {
	const finished = walk(['working', 'idle']);
	expect(nextUnread(finished, [space('A', 'idle')], undefined)).toBe(finished);
});
