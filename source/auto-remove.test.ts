import {test, expect} from 'bun:test';
import {spaceData, trackerIssue} from '../test/helpers/space-fixtures.ts';
import {
	AUTO_REMOVE_STATE_TYPES,
	findDoneSpaces,
	findSpacesToAutoRemove,
} from './auto-remove.ts';
import {mapJiraIssue} from './providers/jira-provider.ts';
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
// Regression: off-by-default
// ============================================================================

test('regression: off by default — returns no spaces when flag is false', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('completed', 'Done')}),
		spaceData('STA-20', {trackerIssue: makeIssue('canceled', 'Cancelled')}),
		spaceData('STA-30', {trackerIssue: makeIssue('started', 'In Progress')}),
	];
	expect(findSpacesToAutoRemove(spaces, false, NO_CHILDREN)).toStrictEqual([]);
});

test('regression: off by default — returns no spaces when flag is undefined', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('completed', 'Done')}),
		spaceData('STA-20', {trackerIssue: makeIssue('canceled', 'Cancelled')}),
	];
	expect(findSpacesToAutoRemove(spaces, undefined, NO_CHILDREN)).toStrictEqual(
		[],
	);
});

// ============================================================================
// Enabled behavior
// ============================================================================

test('returns spaces whose tracker state.type is "completed" when enabled', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('completed', 'Done')}),
		spaceData('STA-20', {trackerIssue: makeIssue('started', 'In Progress')}),
	];
	const result = findSpacesToAutoRemove(spaces, true, NO_CHILDREN);
	expect(result.length).toBe(1);
	expect(result[0]!.name).toBe('STA-10');
});

test('returns spaces whose tracker state.type is "canceled" when enabled', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('canceled', 'Cancelled')}),
		spaceData('STA-20', {trackerIssue: makeIssue('started', 'In Progress')}),
	];
	const result = findSpacesToAutoRemove(spaces, true, NO_CHILDREN);
	expect(result.length).toBe(1);
	expect(result[0]!.name).toBe('STA-10');
});

test('returns both completed and canceled in a single pass', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {trackerIssue: makeIssue('completed', 'Done')}),
		spaceData('STA-20', {trackerIssue: makeIssue('canceled', 'Cancelled')}),
		spaceData('STA-30', {trackerIssue: makeIssue('started', 'In Progress')}),
		spaceData('STA-40', {trackerIssue: makeIssue('backlog', 'Backlog')}),
	];
	const names = findSpacesToAutoRemove(spaces, true, NO_CHILDREN).map(
		s => s.name,
	);
	expect(names.sort()).toStrictEqual(['STA-10', 'STA-20']);
});

test('ignores non-terminal state types (started, backlog, unstarted, triage)', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-1', {trackerIssue: makeIssue('triage', 'Triage')}),
		spaceData('STA-2', {trackerIssue: makeIssue('backlog', 'Backlog')}),
		spaceData('STA-3', {trackerIssue: makeIssue('unstarted', 'Todo')}),
		spaceData('STA-4', {trackerIssue: makeIssue('started', 'In Progress')}),
	];
	expect(findSpacesToAutoRemove(spaces, true, NO_CHILDREN)).toStrictEqual([]);
});

test('never returns the main worktree even if it somehow has a done issue', () => {
	const spaces: SpaceData[] = [
		spaceData('main', {
			isMainWorktree: true,
			trackerIssue: makeIssue('completed', 'Done'),
		}),
	];
	expect(findSpacesToAutoRemove(spaces, true, NO_CHILDREN)).toStrictEqual([]);
});

test('never returns pending placeholder rows', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-99', {
			isPending: true,
			trackerIssue: makeIssue('completed', 'Done'),
		}),
	];
	expect(findSpacesToAutoRemove(spaces, true, NO_CHILDREN)).toStrictEqual([]);
});

test('skips spaces without a tracker issue', () => {
	const spaces: SpaceData[] = [spaceData('STA-10')];
	expect(findSpacesToAutoRemove(spaces, true, NO_CHILDREN)).toStrictEqual([]);
});

// The close would be refused while the child is open or starting, and a
// refused auto-remove is not tried again. A starting child has no row.
test('leaves a done parent alone while a child of it is open or starting', () => {
	const parent = spaceData('EPIC-1', {
		trackerIssue: makeIssue('completed', 'Done'),
	});
	const doneWhile = (kid: {open?: string[]; starting?: string[]}) =>
		findDoneSpaces([parent], {
			open: new Set(['EPIC-1', ...(kid.open ?? [])]),
			starting: new Set(kid.starting),
			parents: new Map([
				[
					'KID-1',
					{key: 'KID-1', parent: 'EPIC-1', kind: 'space', baseBranch: 'epic'},
				],
			]),
		}).map(space => space.name);
	expect(doneWhile({starting: ['KID-1']})).toStrictEqual([]);
	expect(doneWhile({open: ['KID-1']})).toStrictEqual([]);
	expect(doneWhile({})).toStrictEqual(['EPIC-1']);
});

test('also accepts the legacy linearIssue field', () => {
	const spaces: SpaceData[] = [
		spaceData('STA-10', {linearIssue: makeIssue('completed', 'Done')}),
	];
	const result = findSpacesToAutoRemove(spaces, true, NO_CHILDREN);
	expect(result.length).toBe(1);
	expect(result[0]!.name).toBe('STA-10');
});

test('AUTO_REMOVE_STATE_TYPES contains exactly completed and canceled', () => {
	expect([...AUTO_REMOVE_STATE_TYPES].sort()).toStrictEqual([
		'canceled',
		'completed',
	]);
});

// ============================================================================
// Cross-provider: Jira issues must reach the same predicate (STA-2139)
// ============================================================================

test('finds a Jira space whose status category is Done', () => {
	const jiraIssue = mapJiraIssue({
		key: 'CHEX-1',
		fields: {
			summary: 'Shipped it',
			status: {name: 'Done', statusCategory: {key: 'done', name: 'Done'}},
		},
	});
	const spaces: SpaceData[] = [spaceData('CHEX-1', {trackerIssue: jiraIssue})];
	const result = findDoneSpaces(spaces, NO_CHILDREN);
	expect(result.length).toBe(1);
	expect(result[0]!.name).toBe('CHEX-1');
});

test('leaves a Jira space alone while its status category is In Progress', () => {
	const jiraIssue = mapJiraIssue({
		key: 'CHEX-2',
		fields: {
			summary: 'Still going',
			status: {
				name: 'In Progress',
				statusCategory: {key: 'indeterminate', name: 'In Progress'},
			},
		},
	});
	const spaces: SpaceData[] = [spaceData('CHEX-2', {trackerIssue: jiraIssue})];
	expect(findDoneSpaces(spaces, NO_CHILDREN)).toStrictEqual([]);
});
