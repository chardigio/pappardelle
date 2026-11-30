import type {ProgramState} from './program-status.ts';
import type {SpaceData} from './types.ts';

/**
 * Which spaces finished a turn the user hasn't looked at. `known` is each
 * space's last known status: `unknown` carries no information, since every
 * space starts there at load and a quiet Claude hook decays to it after ten
 * minutes, so it neither replaces a known status nor clears unread.
 */
export type UnreadState = {
	readonly known: ReadonlyMap<string, ProgramState>;
	readonly names: ReadonlySet<string>;
};

export const NOTHING_UNREAD: UnreadState = {
	known: new Map(),
	names: new Set(),
};

function finishedTurn(before: ProgramState, now: ProgramState): boolean {
	return (
		(before === 'working' && now === 'idle') ||
		(before !== 'done' && now === 'done')
	);
}

function isAtRest(state: ProgramState | undefined): boolean {
	return state === undefined || state === 'idle' || state === 'done';
}

function sameState(a: UnreadState, b: UnreadState): boolean {
	return (
		a.names.size === b.names.size &&
		[...a.names].every(name => b.names.has(name)) &&
		a.known.size === b.known.size &&
		[...a.known].every(([name, state]) => b.known.get(name) === state)
	);
}

/**
 * The first known status of a space is only a baseline, so a TUI that starts
 * with spaces already done shows them read.
 */
export function nextUnread(
	prev: UnreadState,
	spaces: readonly SpaceData[],
	lookedAt: string | undefined,
): UnreadState {
	const known = new Map<string, ProgramState>();
	const names = new Set<string>();
	for (const {name, programStatus} of spaces) {
		const before = prev.known.get(name);
		const status = programStatus?.status;
		const now = status === undefined || status === 'unknown' ? before : status;
		if (now) known.set(name, now);
		if (name === lookedAt || !isAtRest(now)) continue;
		if (prev.names.has(name) || (before && now && finishedTurn(before, now)))
			names.add(name);
	}

	const next = {known, names};
	return sameState(prev, next) ? prev : next;
}
