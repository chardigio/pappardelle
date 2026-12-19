import {execFile} from 'node:child_process';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {storeTest} from '../test/helpers/store-test.ts';
import {testState, type TestState} from '../test/helpers/state.ts';
import {spaceData} from '../test/helpers/space-fixtures.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until, watcherReady} from '../test/helpers/wait.ts';
import {
	HIGHLIGHT_ACTION_FLOAT_MAIN,
	HIGHLIGHT_ACTION_FOCUS_RAIL,
	HIGHLIGHT_ACTION_NEXT_FIRE,
	HIGHLIGHT_ACTION_NEXT_SPACE,
	HIGHLIGHT_ACTION_PREV_SPACE,
	findAdjacentSpaceKey,
	findNextFireSpaceKey,
	findSpaceIndexByIssueKey,
	highlightShellCommand,
	parseHighlightAction,
	type HighlightRequest,
} from './highlight.ts';
import type {RailGroup, RailRow} from './rail-groups.ts';
import {openStateDb, stateDbPath} from './state-db.ts';

const exec = promisify(execFile);
const daosUrl = new URL('state-daos.ts', import.meta.url).href;

/** The keys a watcher is told to select, in order. */
async function watching(s: TestState): Promise<string[]> {
	const selected: string[] = [];
	teardown(s.daos.highlight.watch(request => selected.push(request.issueKey)));
	await watcherReady();
	return selected;
}

/** Long enough for a request that was going to be reported to have been. */
const settle = async () => delay(150);

const rows = (s: TestState) =>
	openStateDb(stateDbPath(s.stateDir))
		.db.query<
			{key: string; requested_at: number},
			[]
		>("SELECT key, requested_at FROM highlight_targets WHERE repo = 'repo'")
		.all();

storeTest('a focus request reaches a listener as one', async s => {
	const requests: HighlightRequest[] = [];
	teardown(s.daos.highlight.watch(request => requests.push(request)));
	await watcherReady();
	await s.daos.highlight.request({issueKey: 'main', mode: 'focus'});
	await until(() => requests.length > 0, {what: 'a highlight request'});
	expect(requests[0]).toStrictEqual({issueKey: 'main', mode: 'focus'});
});

storeTest(
	'a request to select a space once listed reaches a listener as one',
	async s => {
		const requests: HighlightRequest[] = [];
		teardown(s.daos.highlight.watch(request => requests.push(request)));
		await watcherReady();
		await s.daos.highlight.request({
			issueKey: 'STA-7',
			mode: 'select-when-listed',
		});
		await until(() => requests.length > 0, {what: 'a highlight request'});
		expect(requests[0]).toStrictEqual({
			issueKey: 'STA-7',
			mode: 'select-when-listed',
		});
	},
);

// The sous-chef key runs this line from tmux, whose environment is not the
// TUI's: HOME and PAPPARDELLE_STATE_DB there name another database.
test('the shell form of a request reaches a watching listener', async () => {
	const home = tempDir('papp-highlight-home-');
	const s = await testState({stateDir: path.join(home, '.pappardelle')});
	const elsewhere = tempDir('papp-highlight-other-');
	const requests: HighlightRequest[] = [];
	teardown(s.daos.highlight.watch(request => requests.push(request)));
	await watcherReady();
	await exec(
		'sh',
		[
			'-c',
			highlightShellCommand('repo', stateDbPath(s.stateDir), {
				issueKey: 'main',
				mode: 'focus',
			}),
		],
		{
			env: {
				...process.env,
				HOME: elsewhere,
				PAPPARDELLE_STATE_DB: path.join(elsewhere, 'state.db'),
			},
			timeout: 30_000,
		},
	);
	await until(() => requests.length > 0, {what: 'a highlight request'});
	expect(requests[0]).toStrictEqual({issueKey: 'main', mode: 'focus'});
});

storeTest('a request reaches a watching listener', async s => {
	const selected = await watching(s);
	await s.daos.highlight.request({issueKey: 'STA-500', mode: 'select'});
	await until(() => selected.length > 0, {what: 'a highlight request'});
	expect(selected[0]).toBe('STA-500');
});

// The user asks for a space, moves the selection away, and asks again.
storeTest('asking for the same key twice selects it twice', async s => {
	const selected = await watching(s);
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length > 0, {what: 'a highlight request'});
	await settle();
	const first = selected.length;
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length > first, {what: 'a highlight request'});
	expect([...new Set(selected)]).toStrictEqual(['STA-1']);
});

storeTest(
	'a request made before the watcher subscribed is not reported, and the next one is',
	async s => {
		await s.daos.highlight.request({issueKey: 'OLD-1', mode: 'select'});
		await settle();
		const selected = await watching(s);
		// Another store changing is not a request.
		await s.daos.stateColors.set('Done', '#74d09f');
		await settle();
		expect(selected).toStrictEqual([]);
		await s.daos.highlight.request({issueKey: 'NEW-1', mode: 'select'});
		await until(() => selected.length > 0, {what: 'a highlight request'});
		expect([...new Set(selected)]).toStrictEqual(['NEW-1']);
	},
);

test('a request is one row per repo, stamped by the clock', async () => {
	const clock = {now: 1000};
	const s = await testState({clock: () => new Date(clock.now)});
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	clock.now = 5000;
	await s.daos.highlight.request({issueKey: 'STA-2', mode: 'select'});
	expect(rows(s)).toStrictEqual([{key: 'STA-2', requested_at: 5000}]);
});

test('a request is newer than the one it replaces when the clock has not moved', async () => {
	const clock = {now: 1000};
	const s = await testState({clock: () => new Date(clock.now)});
	const selected = await watching(s);
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length === 1, {what: 'a highlight request'});
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length === 2, {what: 'a highlight request'});
	expect(rows(s)).toStrictEqual([{key: 'STA-1', requested_at: 1001}]);
	clock.now = 500;
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length === 3, {what: 'a highlight request'});
	expect(rows(s)).toStrictEqual([{key: 'STA-1', requested_at: 1002}]);
});

storeTest('clearing removes the request', async s => {
	await s.daos.highlight.request({issueKey: 'STA-100', mode: 'select'});
	await s.daos.highlight.clear();
	expect(rows(s)).toStrictEqual([]);
});

storeTest('a request after a clear is reported', async s => {
	const selected = await watching(s);
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length > 0, {what: 'a highlight request'});
	await s.daos.highlight.clear();
	await settle();
	const first = selected.length;
	await s.daos.highlight.request({issueKey: 'STA-1', mode: 'select'});
	await until(() => selected.length > first, {what: 'a highlight request'});
	expect(selected.at(-1)).toBe('STA-1');
});

storeTest('a listener that stopped watching is not told', async s => {
	let calls = 0;
	const unwatch = s.daos.highlight.watch(() => {
		calls++;
	});
	unwatch();
	await s.daos.highlight.request({issueKey: 'STA-600', mode: 'select'});
	await settle();
	expect(calls).toBe(0);
});

// `pappardelle highlight KEY` runs in another terminal than the TUI.
test('a request from another process reaches a watching listener', async () => {
	const s = await testState();
	const selected = await watching(s);
	await exec(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`
import {createStateDaos} from ${JSON.stringify(daosUrl)};
import {prepareStateDb} from ${JSON.stringify(new URL('state-prepare.ts', import.meta.url).href)};
await prepareStateDb({stateDir: ${JSON.stringify(s.stateDir)}});
const {highlight} = createStateDaos({repo: 'repo', stateDir: ${JSON.stringify(s.stateDir)}});
await highlight.request({issueKey: 'STA-700', mode: 'select'});
`,
		],
		{timeout: 30_000},
	);
	await until(() => selected.length > 0, {what: 'a highlight request'});
	expect(selected[0]).toBe('STA-700');
});

// ============================================================================
// findSpaceIndexByIssueKey
// ============================================================================

test('findSpaceIndexByIssueKey finds exact match', () => {
	const spaces = [
		spaceData('STA-100'),
		spaceData('STA-200'),
		spaceData('STA-300'),
	];
	expect(findSpaceIndexByIssueKey(spaces, 'STA-200')).toBe(1);
});

test('findSpaceIndexByIssueKey returns -1 when not found', () => {
	const spaces = [spaceData('STA-100'), spaceData('STA-200')];
	expect(findSpaceIndexByIssueKey(spaces, 'STA-999')).toBe(-1);
});

test('findSpaceIndexByIssueKey handles empty spaces array', () => {
	expect(findSpaceIndexByIssueKey([], 'STA-100')).toBe(-1);
});

test('findSpaceIndexByIssueKey is case-insensitive', () => {
	const spaces = [spaceData('STA-100'), spaceData('STA-200')];
	expect(findSpaceIndexByIssueKey(spaces, 'sta-200')).toBe(1);
});

test('findSpaceIndexByIssueKey matches first occurrence', () => {
	const spaces = [
		spaceData('STA-100'),
		spaceData('STA-200'),
		spaceData('STA-100'),
	];
	expect(findSpaceIndexByIssueKey(spaces, 'STA-100')).toBe(0);
});

// ============================================================================
// parseHighlightAction
// ============================================================================

test('parseHighlightAction parses built-in shortcut actions', () => {
	expect(
		parseHighlightAction({
			issueKey: HIGHLIGHT_ACTION_FLOAT_MAIN,
			mode: 'focus',
		}),
	).toStrictEqual({kind: 'float-main'});
	expect(
		parseHighlightAction({issueKey: HIGHLIGHT_ACTION_NEXT_FIRE, mode: 'focus'}),
	).toStrictEqual({kind: 'next-fire'});
	expect(
		parseHighlightAction({
			issueKey: HIGHLIGHT_ACTION_NEXT_SPACE,
			mode: 'focus',
		}),
	).toStrictEqual({kind: 'next-space'});
	expect(
		parseHighlightAction({
			issueKey: HIGHLIGHT_ACTION_PREV_SPACE,
			mode: 'focus',
		}),
	).toStrictEqual({kind: 'prev-space'});
	expect(
		parseHighlightAction({
			issueKey: HIGHLIGHT_ACTION_FOCUS_RAIL,
			mode: 'focus',
		}),
	).toStrictEqual({kind: 'focus-rail'});
});

test('parseHighlightAction falls back to space action for issue keys', () => {
	expect(
		parseHighlightAction({issueKey: 'STA-123', mode: 'focus'}),
	).toStrictEqual({
		kind: 'space',
		issueKey: 'STA-123',
		mode: 'focus',
	});
	expect(
		parseHighlightAction({issueKey: 'main', mode: 'select-when-listed'}),
	).toStrictEqual({
		kind: 'space',
		issueKey: 'main',
		mode: 'select-when-listed',
	});
});

// ============================================================================
// findNextFireSpaceKey & findAdjacentSpaceKey
// ============================================================================

const testGroup: RailGroup = {
	id: 'in-progress',
	name: 'In Progress',
	color: '#4b9fea',
	statuses: [],
	categories: ['in_progress'],
};

const headerRow = (count: number): RailRow => ({
	kind: 'header',
	group: testGroup,
	count,
});

const blockedSpace = (name: string, kind?: 'question') =>
	spaceData(name, {
		programStatus: {
			status: 'blocked',
			...(kind ? {kind} : {}),
		},
	});

test('findNextFireSpaceKey walks grouped rows and wraps around', () => {
	const rows: RailRow[] = [
		{
			kind: 'space',
			space: spaceData('main', {isMainWorktree: true}),
			place: {kind: 'alone'},
		},
		headerRow(3),
		{kind: 'pending', space: spaceData('STA-0', {isPending: true})},
		{kind: 'space', space: blockedSpace('STA-1'), place: {kind: 'alone'}},
		{kind: 'space', space: spaceData('STA-2'), place: {kind: 'alone'}},
		headerRow(1),
		{
			kind: 'space',
			space: blockedSpace('STA-3', 'question'),
			place: {kind: 'alone'},
		},
	];

	// From main (0) -> STA-1
	expect(findNextFireSpaceKey(rows, 0)).toBe('STA-1');
	// From STA-1 (3) -> STA-3
	expect(findNextFireSpaceKey(rows, 3)).toBe('STA-3');
	// From STA-3 (6) -> wraps around to STA-1
	expect(findNextFireSpaceKey(rows, 6)).toBe('STA-1');
});

test('findNextFireSpaceKey returns current space when it is the only fire space', () => {
	const rows: RailRow[] = [
		headerRow(2),
		{kind: 'space', space: blockedSpace('STA-1'), place: {kind: 'alone'}},
		{kind: 'space', space: spaceData('STA-2'), place: {kind: 'alone'}},
	];
	expect(findNextFireSpaceKey(rows, 1)).toBe('STA-1');
});

test('findNextFireSpaceKey returns null when no spaces need attention', () => {
	const rows: RailRow[] = [
		headerRow(2),
		{kind: 'space', space: spaceData('STA-1'), place: {kind: 'alone'}},
		{kind: 'space', space: spaceData('STA-2'), place: {kind: 'alone'}},
	];
	expect(findNextFireSpaceKey(rows, 1)).toBeNull();
	expect(findNextFireSpaceKey([], 0)).toBeNull();
});

test('findAdjacentSpaceKey skips headers and pending rows and wraps in both directions', () => {
	const rows: RailRow[] = [
		{
			kind: 'space',
			space: spaceData('main', {isMainWorktree: true}),
			place: {kind: 'alone'},
		},
		headerRow(2),
		{kind: 'pending', space: spaceData('STA-0', {isPending: true})},
		{kind: 'space', space: spaceData('STA-1'), place: {kind: 'alone'}},
		headerRow(1),
		{kind: 'space', space: spaceData('STA-2'), place: {kind: 'alone'}},
	];

	// Forward (+1)
	expect(findAdjacentSpaceKey(rows, 0, 1)).toBe('STA-1');
	expect(findAdjacentSpaceKey(rows, 3, 1)).toBe('STA-2');
	expect(findAdjacentSpaceKey(rows, 5, 1)).toBe('main');

	// Backward (-1)
	expect(findAdjacentSpaceKey(rows, 5, -1)).toBe('STA-1');
	expect(findAdjacentSpaceKey(rows, 3, -1)).toBe('main');
	expect(findAdjacentSpaceKey(rows, 0, -1)).toBe('STA-2');
});

test('findAdjacentSpaceKey returns null when there are no selectable space rows', () => {
	const rows: RailRow[] = [
		headerRow(1),
		{kind: 'pending', space: spaceData('STA-0', {isPending: true})},
	];
	expect(findAdjacentSpaceKey(rows, 0, 1)).toBeNull();
	expect(findAdjacentSpaceKey(rows, 0, -1)).toBeNull();
	expect(findAdjacentSpaceKey([], 0, 1)).toBeNull();
});

// ============================================================================
// Guarded clear()
// ============================================================================

test('a delayed clear does not delete a newer request written after the last observed one', async () => {
	const clock = {now: 1000};
	const s = await testState({clock: () => new Date(clock.now)});
	const seen: HighlightRequest[] = [];
	const unwatch = s.daos.highlight.watch(request => seen.push(request));
	teardown(unwatch);
	await watcherReady();

	await s.daos.highlight.request({
		issueKey: HIGHLIGHT_ACTION_NEXT_SPACE,
		mode: 'focus',
	});
	await until(() => seen.length === 1, {what: 'first highlight request'});

	// Stop watching so lastObservedAt stays at 1000 while a newer request arrives.
	unwatch();
	clock.now = 2000;
	await s.daos.highlight.request({
		issueKey: HIGHLIGHT_ACTION_PREV_SPACE,
		mode: 'focus',
	});

	// A delayed clear for the t=1000 request must not wipe out the t=2000 request.
	await s.daos.highlight.clear();
	expect(rows(s)).toStrictEqual([
		{key: HIGHLIGHT_ACTION_PREV_SPACE, requested_at: 2000},
	]);
});
