import {test, expect} from 'bun:test';
import {spaceData, trackerIssue} from '../test/helpers/space-fixtures.ts';
import {
	buildKillDoneConfirmContent,
	findDoneSpaces,
	formatKillDoneResult,
	KILL_DONE_EMPTY_MESSAGE,
} from './kill-done-spaces.ts';
import type {TrackerIssue} from './providers/types.ts';
import type {Stations} from './station.ts';
import type {SpaceData} from './types.ts';

// ============================================================================
// Helpers
// ============================================================================

const NO_CHILDREN: Stations = {
	open: new Set(),
	starting: new Set(),
	parents: new Map(),
};

function makeIssue(stateType: string, stateName = stateType): TrackerIssue {
	return trackerIssue({
		state: {name: stateName, type: stateType, color: '#95a2b3'},
	});
}

// ============================================================================
// findDoneSpaces
// ============================================================================

test('picks spaces whose tracker state.type is completed', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('completed', 'Done')}),
		spaceData('STA-20', {trackerIssue: makeIssue('started', 'In Progress')}),
	];
	expect(findDoneSpaces(spaces, NO_CHILDREN).map(s => s.name)).toStrictEqual([
		'STA-10',
	]);
});

test('picks spaces whose tracker state.type is canceled', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('canceled', 'Cancelled')}),
		spaceData('STA-20', {trackerIssue: makeIssue('unstarted', 'Todo')}),
	];
	expect(findDoneSpaces(spaces, NO_CHILDREN).map(s => s.name)).toStrictEqual([
		'STA-10',
	]);
});

test('falls back to the deprecated linearIssue field', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {linearIssue: makeIssue('completed', 'Done')}),
	];
	expect(findDoneSpaces(spaces, NO_CHILDREN).map(s => s.name)).toStrictEqual([
		'STA-10',
	]);
});

test('never picks the main worktree, even when its issue reads done', () => {
	const spaces: SpaceData[] = [
		spaceData('master', {
			isMainWorktree: true,
			trackerIssue: makeIssue('completed', 'Done'),
		}),
	];
	expect(findDoneSpaces(spaces, NO_CHILDREN)).toStrictEqual([]);
});

test('never picks a pending row', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {
			isPending: true,
			trackerIssue: makeIssue('completed', 'Done'),
		}),
	];
	expect(findDoneSpaces(spaces, NO_CHILDREN)).toStrictEqual([]);
});

test('never picks a space with no issue attached', () => {
	expect(findDoneSpaces([spaceData('STA-10')], NO_CHILDREN)).toStrictEqual([]);
});

test('returns an empty array for an empty list', () => {
	expect(findDoneSpaces([], NO_CHILDREN)).toStrictEqual([]);
});

test('preserves rail order across a mixed list', () => {
	const spaces: SpaceData[] = [
		spaceData('master', {isMainWorktree: true}),
		spaceData('STA-10', {trackerIssue: makeIssue('completed', 'Done')}),
		spaceData('STA-20', {trackerIssue: makeIssue('started', 'In Progress')}),
		spaceData('STA-30', {trackerIssue: makeIssue('canceled', 'Cancelled')}),
	];
	expect(findDoneSpaces(spaces, NO_CHILDREN).map(s => s.name)).toStrictEqual([
		'STA-10',
		'STA-30',
	]);
});

// ============================================================================
// buildKillDoneConfirmContent
// ============================================================================

test('confirm content pluralizes a multi-space batch', () => {
	const content = buildKillDoneConfirmContent(3);
	expect(content.title).toBe('Close Done Spaces');
	expect(content.message).toBe('Close 3 done/canceled spaces?');
	expect(content.detail).toBe(
		'The worktrees and git branches will remain on disk.',
	);
	expect(content.processingMessage).toBe('Closing 3 spaces…');
});

test('confirm content uses the singular for one space', () => {
	const content = buildKillDoneConfirmContent(1);
	expect(content.message).toBe('Close 1 done/canceled space?');
	expect(content.processingMessage).toBe('Closing 1 space…');
});

// ============================================================================
// formatKillDoneResult
// ============================================================================

test('result message reports a fully successful batch', () => {
	expect(formatKillDoneResult(3, 3)).toBe('Closed 3 spaces');
});

test('result message uses the singular for one space', () => {
	expect(formatKillDoneResult(1, 1)).toBe('Closed 1 space');
});

test('result message names the shortfall on a partial failure', () => {
	expect(formatKillDoneResult(2, 3)).toBe('Closed 2 of 3 spaces (1 failed)');
});

test('result message reports a batch where nothing closed', () => {
	expect(formatKillDoneResult(0, 2)).toBe('Closed 0 of 2 spaces (2 failed)');
});

// ============================================================================
// Empty-case copy
// ============================================================================

test('exports the header copy for the empty case', () => {
	expect(KILL_DONE_EMPTY_MESSAGE).toBe('No done or canceled spaces');
});
