import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {Database} from 'bun:sqlite';
import {execFile, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {test, expect} from 'bun:test';
import {unreachable} from '../test/helpers/unreachable.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {rejectionOf, thrownBy} from '../test/helpers/thrown.ts';
import {everyKeyNamed, registryAs} from '../test/helpers/registry.ts';
import {
	recordIdentities,
	testState,
	testTmuxState,
	spacesNamedBy,
} from '../test/helpers/state.ts';
import {listOpenSpaces, type SettleDeps} from './space-registry.ts';
import {SqliteSpaceRegistryDao} from './space-registry-sqlite.ts';
import {tearDownSpace} from './space-utils.ts';
import {defaultInnerTmuxRunner, defaultOuterTmuxRunner} from './tmux.ts';
import {tmuxRuntime} from './tmux-runtime.ts';
import {openStateDb, stateDbPath} from './state-db.ts';
import {WorkspaceCloseTasks} from './workspace-close.ts';

const run = promisify(execFile);

const named = everyKeyNamed('repo');
const ME = 111;
const ALIVE = 222;
const DEAD = 333;

/** A registry that believes it is process ME, beside one that is ALIVE. */
async function fixture() {
	const {stateDir} = await testState();
	const dbPath = stateDbPath(stateDir);
	const registry = (pid: number) =>
		registryAs(dbPath, 'repo', pid, owner => owner !== DEAD);
	const states = () =>
		Object.fromEntries(
			openStateDb(dbPath)
				.db.query<{key: string; state: string}, []>(
					"SELECT key, state FROM spaces WHERE repo = 'repo' ORDER BY rowid",
				)
				.all()
				.map(row => [row.key, row.state]),
		);
	return {
		stateDir,
		dbPath,
		registry,
		mine: registry(ME),
		theirs: registry(ALIVE),
		states,
	};
}

const settle = (
	live: string[] | null,
	closing: string[] = [],
): SettleDeps & {asked: number} => {
	const deps = {
		asked: 0,
		closing: new Set(closing),
		async liveSpaces() {
			deps.asked++;
			return live
				? {kind: 'live' as const, keys: new Set(live)}
				: {kind: 'unavailable' as const, reason: 'tmux did not answer'};
		},
	};
	return deps;
};

// ============================================================================
// Starting: recorded before its sessions exist
// ============================================================================

test('a space being set up is not open, but it is there and its sessions are its own', async () => {
	const f = await fixture();
	await f.mine.add('OPEN-1');
	await f.mine.reserveStart('NEW-1', ALIVE);
	expect(f.mine.openSpaces()).toStrictEqual(['OPEN-1']);
	expect(f.mine.has('NEW-1')).toBe(true);
	expect(f.mine.protectedSpaces()).toStrictEqual({
		ok: true,
		keys: ['OPEN-1', 'NEW-1'],
	});
});

test('opening a space that was being set up lists it', async () => {
	const f = await fixture();
	await f.mine.reserveStart('NEW-1', ALIVE);
	await f.mine.add('NEW-1');
	expect(f.mine.openSpaces()).toStrictEqual(['NEW-1']);
});

test('setting up a space that is already open leaves it open', async () => {
	const f = await fixture();
	await f.mine.add('OPEN-1');
	await f.mine.reserveStart('OPEN-1', ALIVE);
	expect(f.states()).toStrictEqual({'OPEN-1': 'open'});
});

// A retry after an interrupted open: settling the dead start would leave the
// new one with no row.
test("a start takes over one whose process died, and never a live process's", async () => {
	const f = await fixture();
	await f.mine.reserveStart('NEW-1', DEAD);
	await f.mine.reserveStart('NEW-1', ALIVE);
	await f.mine.settle(settle([]));
	expect(f.states()).toStrictEqual({'NEW-1': 'starting'});

	await f.mine.reserveStart('NEW-1', DEAD);
	await f.mine.settle(settle([]));
	expect(f.states()).toStrictEqual({'NEW-1': 'starting'});
});

// ============================================================================
// Closing: recorded before its sessions are killed
// ============================================================================

test('a space being closed leaves the list, and is still there', async () => {
	const f = await fixture();
	await f.mine.add('A');
	await f.mine.add('B');
	await f.mine.markClosing('A');
	expect(f.mine.openSpaces()).toStrictEqual(['B']);
	expect(f.mine.has('A')).toBe(true);
	expect(f.mine.protectedSpaces()).toStrictEqual({ok: true, keys: ['A', 'B']});
	await f.mine.remove('A');
	expect(f.states()).toStrictEqual({B: 'open'});
});

test('a close whose kill failed puts the space back', async () => {
	const f = await fixture();
	await f.mine.add('A');
	await f.mine.markClosing('A');
	await f.mine.reopen('A');
	expect(f.mine.openSpaces()).toStrictEqual(['A']);
});

// ============================================================================
// Settling what a process started and did not finish
// ============================================================================

test('a start or close whose owner died follows its sessions: alive is open, gone is removed', async () => {
	const f = await fixture();
	await f.mine.reserveStart('STARTED', DEAD);
	await f.mine.reserveStart('NEVER-STARTED', DEAD);
	for (const key of ['KILLED', 'NOT-KILLED']) {
		await f.mine.add(key);
	}

	const dead = f.registry(DEAD);
	await dead.markClosing('KILLED');
	await dead.markClosing('NOT-KILLED');

	await f.mine.settle(settle(['STARTED', 'NOT-KILLED']));
	expect(f.states()).toStrictEqual({STARTED: 'open', 'NOT-KILLED': 'open'});
});

test("a live process's start or close is left to it", async () => {
	const f = await fixture();
	await f.mine.reserveStart('STARTING', ALIVE);
	await f.mine.add('CLOSING');
	await f.theirs.markClosing('CLOSING');
	const deps = settle([]);
	await f.mine.settle(deps);
	expect(f.states()).toStrictEqual({STARTING: 'starting', CLOSING: 'closing'});
	expect(
		deps.asked,
		'tmux is only asked when there is something to settle',
	).toBe(0);
});

test('this process finishes its own close once it is no longer running it', async () => {
	const f = await fixture();
	await f.mine.add('A');
	await f.mine.markClosing('A');
	await f.mine.settle(settle([], ['A']));
	expect(f.states()).toStrictEqual({A: 'closing'});
	await f.mine.settle(settle([]));
	expect(f.states()).toStrictEqual({});
});

// The rail refreshes while a close waits for tmux, and the space being closed
// has already left the rail's list by then.
test('a close this process is still running is left alone while its sessions are alive', async () => {
	const f = await fixture();
	const closes = new WorkspaceCloseTasks();
	await f.mine.add('A');
	let marked = () => {};
	const closing = new Promise<void>(resolve => {
		marked = resolve;
	});
	let sessionsKilled = () => {};
	const close = closes.run('A', async () => {
		await f.mine.markClosing('A');
		marked();
		await new Promise<void>(resolve => {
			sessionsKilled = resolve;
		});
		await f.mine.remove('A');
		return true;
	});
	await closing;
	await f.mine.settle({
		closing: closes,
		liveSpaces: async () => ({kind: 'live', keys: new Set(['A'])}),
	});
	expect(f.states()).toStrictEqual({A: 'closing'});
	sessionsKilled();
	await close;
	expect(f.states()).toStrictEqual({});
});

test('settle opens a starting space whose stored session is live and drops one whose sessions are gone', async () => {
	const state = await testState();
	const {registry, spaceIdentities} = state.daos;
	for (const key of ['LIVE-1', 'GONE-1']) {
		await spaceIdentities.record({
			repo: 'repo',
			key,
			worktreePath: `/w/${key}`,
			tmux: {
				socket: 'pappardelle_inner',
				agentSession: `hand-named-${key}`,
				companionSession: `hand-named-companion-${key}`,
			},
		});
		// Above any pid_max, so no process has it.
		await registry.reserveStart(key, 99_999_999);
	}

	const runtime = tmuxRuntime({
		spaces: spacesNamedBy(spaceIdentities),
		runners: {
			inner: () => unreachable('the rail settles without blocking on tmux'),
			send: async () => ({
				status: 0,
				stdout: 'hand-named-LIVE-1\nagent-repo-GONE-1\n',
			}),
			outer: () => unreachable('settle reads only the inner server'),
		},
		place: OUTSIDE_TMUX,
		status: readStatus(),
	});
	await registry.settle({
		closing: new Set(),
		liveSpaces: async () => runtime.liveSpaces('repo'),
	});
	expect(registry.phase('LIVE-1')).toStrictEqual({
		kind: 'phase',
		phase: 'open',
	});
	expect(registry.phase('GONE-1')).toStrictEqual({kind: 'unknown'});
});

// The rename that startup runs first keeps a conversation that started
// before agent sessions had their current names.
tmuxTest(
	'a space whose setup died, with only a legacy-named agent running, stays open across startup',
	async () => {
		const socket = path.join(tempDir('legacy-'), 's');
		setTestEnv('PAPPARDELLE_TMUX_SOCKET', socket);
		teardown(() => {
			spawnSync('tmux', ['-S', socket, 'kill-server']);
		});
		const state = await testTmuxState();
		await recordIdentities(state, ['OLD-1']);
		await state.daos.registry.reserveStart('OLD-1', 99_999_999);
		spawnSync(
			'tmux',
			[
				'-S',
				socket,
				'-f',
				'/dev/null',
				'new-session',
				'-d',
				'-s',
				`claude-${state.repo}-OLD-1`,
				'sleep 600',
			],
			{stdio: 'ignore'},
		);
		const runtime = tmuxRuntime({
			spaces: state.spaces,
			runners: {inner: defaultInnerTmuxRunner, outer: defaultOuterTmuxRunner},
			place: OUTSIDE_TMUX,
			status: readStatus(),
		});

		await runtime.migrate(state.repo);
		await state.daos.registry.settle({
			closing: new Set(),
			liveSpaces: async () => runtime.liveSpaces(state.repo),
		});

		expect(state.daos.registry.phase('OLD-1')).toStrictEqual({
			kind: 'phase',
			phase: 'open',
		});
	},
);

test('nothing is settled while a space being torn down has no stored names', async () => {
	const state = await testState();
	const {registry, spaceIdentities} = state.daos;
	await spaceIdentities.record({
		repo: 'repo',
		key: 'NAMED-1',
		worktreePath: '/w/NAMED-1',
		tmux: {
			socket: 'pappardelle_inner',
			agentSession: 'agent-repo-NAMED-1',
			companionSession: 'companion-repo-NAMED-1',
		},
	});
	// Above any pid_max, so no process has it.
	await registry.reserveStart('NAMED-1', 99_999_999);
	await registry.add('UNNAMED-1');
	await registry.markClosing('UNNAMED-1');
	await registry.settle({
		closing: new Set(),
		liveSpaces: async () => ({kind: 'live', keys: new Set()}),
	});
	expect(registry.phase('NAMED-1')).toStrictEqual({
		kind: 'phase',
		phase: 'starting',
	});
	expect(registry.phase('UNNAMED-1')).toStrictEqual({
		kind: 'phase',
		phase: 'closing',
	});
});

// A child's start is recorded as its idow begins, before it has any names.
// It has no sessions, so it goes even when tmux can't say what runs.
test('a start that died before its names were stored is dropped, and holds up nothing else', async () => {
	const state = await testState();
	const {registry} = state.daos;
	await recordIdentities(state, ['NAMED-1']);
	// Above any pid_max, so no process has it.
	await registry.reserveStart('NAMED-1', 99_999_999);
	await registry.reserveStart('UNNAMED-1', 99_999_999);
	await registry.settle({
		closing: new Set(),
		liveSpaces: async () => ({kind: 'unavailable', reason: 'no tmux'}),
	});
	expect(registry.phase('UNNAMED-1')).toStrictEqual({kind: 'unknown'});
	expect(registry.phase('NAMED-1')).toStrictEqual({
		kind: 'phase',
		phase: 'starting',
	});

	await registry.settle({
		closing: new Set(),
		liveSpaces: async () => ({kind: 'live', keys: new Set(['NAMED-1'])}),
	});
	expect(registry.openSpaces()).toStrictEqual(['NAMED-1']);
});

test('nothing is settled when tmux cannot say which sessions are alive', async () => {
	const f = await fixture();
	await f.mine.reserveStart('STARTED', DEAD);
	await f.mine.settle(settle(null));
	expect(f.states()).toStrictEqual({STARTED: 'starting'});
});

// ============================================================================
// Watchlist reservations: rows, changed with the spaces they count against
// ============================================================================

async function reservationFixture() {
	const f = await fixture();
	return {
		...f,
		reservations: () =>
			Object.fromEntries(
				openStateDb(f.dbPath)
					.db.query<{key: string; source: string; owner_pid: number}, []>(
						`SELECT key, source, owner_pid FROM watchlist_reservations
						WHERE repo = 'repo' ORDER BY rowid`,
					)
					.all()
					.map(row => [row.key, `${row.source}:${row.owner_pid}`]),
			),
	};
}

// Slots are counted against the spaces that exist. If a space could be added
// between the count and the reservation, two instances could pass the cap.
test('no other connection can change the registry while slots are being decided', async () => {
	const f = await reservationFixture();
	await f.registry(DEAD).tryReserveWatchlistSlots('top-level', ['STE-1'], 1);
	const other = new Database(f.dbPath);
	teardown(() => {
		other.close();
	});
	other.run('PRAGMA busy_timeout = 0');
	const addSpace = () =>
		other.run(
			"INSERT INTO spaces (repo, key, state) VALUES ('repo', 'STE-1', 'open')",
		);
	let refused: unknown;
	// Asked about STE-1's owner after the spaces were read and before the
	// reservations are written.
	const asking = registryAs(f.dbPath, 'repo', ME, () => {
		refused = thrownBy(addSpace);
		return false;
	});
	const slots = await asking.tryReserveWatchlistSlots(
		'top-level',
		['STE-2'],
		1,
	);
	expect(refused).toMatchObject({code: 'SQLITE_BUSY'});
	expect(slots).toStrictEqual({
		reserved: ['STE-2'],
		occupied: 0,
		claimedElsewhere: [],
	});
	expect(addSpace).not.toThrow();
});

test('a space settled away frees the watchlist slot it reserved', async () => {
	const f = await reservationFixture();
	await f
		.registry(ME)
		.tryReserveWatchlistSlots('top-level', ['GONE', 'KEPT'], 2);
	await f.mine.reserveStart('GONE', DEAD);
	await f.mine.reserveStart('KEPT', DEAD);
	await f.mine.settle(settle(['KEPT']));
	expect(f.states()).toStrictEqual({KEPT: 'open'});
	expect(f.reservations()).toStrictEqual({KEPT: `top-level:${ME}`});
	expect(
		await f.registry(ME).tryReserveWatchlistSlots('top-level', ['NEXT'], 2),
	).toStrictEqual({reserved: ['NEXT'], occupied: 1, claimedElsewhere: []});
});

test('a space whose reservation cannot be released stays registered', async () => {
	const f = await reservationFixture();
	await f.registry(ME).tryReserveWatchlistSlots('top-level', ['STE-1'], 1);
	await f.mine.add('STE-1');
	openStateDb(f.dbPath).db.run(
		`CREATE TRIGGER reservations_are_stuck BEFORE DELETE ON watchlist_reservations
		BEGIN SELECT RAISE(ABORT, 'reservations are stuck'); END`,
	);
	expect(await rejectionOf(f.mine.remove('STE-1'))).toHaveProperty(
		'message',
		expect.stringMatching(/reservations are stuck/),
	);
	expect(f.states()).toStrictEqual({'STE-1': 'open'});
	expect(f.reservations()).toStrictEqual({'STE-1': `top-level:${ME}`});
});

// ============================================================================
// When the database cannot be used
// ============================================================================

test('a database that cannot be opened is a failed read, never an empty registry', async () => {
	const {stateDir} = await testState();
	const dbPath = path.join(stateDir, 'not-a-database.db');
	fs.writeFileSync(dbPath, 'this is not a database');
	const registry = new SqliteSpaceRegistryDao(
		() => openStateDb(dbPath),
		'repo',
		named,
	);
	expect(registry.protectedSpaces().ok).toBe(false);
	expect(() => registry.openSpaces()).toThrow();
	expect(listOpenSpaces(registry)).toStrictEqual([]);
	expect(registry.phase('ANY').kind).toBe('unreadable');
	expect(
		registry.has('ANY'),
		'a space that cannot be looked up is assumed open',
	).toBe(true);
});

test('a removal that cannot be written leaves the space closing, and the next settle removes it', async () => {
	const f = await fixture();
	await f.mine.add('A');
	const other = new Database(f.dbPath);
	const result = await tearDownSpace('A', {
		markClosing: async key => f.mine.markClosing(key),
		reopen: async key => f.mine.reopen(key),
		async killSpaceSessions() {
			// From here another process holds the write lock past the deadline.
			other.run('BEGIN IMMEDIATE');
			return {kind: 'killed'};
		},
		removeSpace: async key => f.mine.remove(key),
		onKillFailure() {
			unreachable('the kill succeeded');
		},
	});
	other.run('COMMIT');
	other.close();

	expect(result.outcome).toBe('unregister-failed');
	expect(f.states()).toStrictEqual({A: 'closing'});
	expect(f.mine.openSpaces()).toStrictEqual([]);
	await f.mine.settle(settle([]));
	expect(f.states()).toStrictEqual({});
});

test('a space that cannot be recorded fails the script that asked, before it starts sessions', async () => {
	const f = await fixture();
	f.mine.openSpaces();
	const other = new Database(f.dbPath);
	other.run('BEGIN IMMEDIATE');
	const failure = await rejectionOf(
		run(
			process.execPath,
			[
				new URL('state-cli.ts', import.meta.url).pathname,
				'prepare-space',
				'--repo',
				'repo',
				'--worktree',
				'/w/NEW-1',
				'--main-root',
				'/w/repo',
				'--register',
				'--owner',
				String(process.pid),
				'NEW-1',
			],
			{
				env: {
					...process.env,
					PAPPARDELLE_STATE_DB: f.dbPath,
				},
			},
		),
	);
	other.run('COMMIT');
	other.close();
	expect((failure as {code?: number} | undefined)?.code).toBe(3);
	expect(f.states()).toStrictEqual({});
});

test('a watch hears the open spaces change, and nothing for a space still being set up', async () => {
	const {stateDir} = await testState();
	const dbPath = stateDbPath(stateDir);
	const rail = registryAs(dbPath, 'repo', ME, () => true);
	const cli = registryAs(dbPath, 'repo', ALIVE, () => true);
	await rail.add('STA-1');
	let heard = 0;
	const stop = rail.watch(() => {
		heard++;
	});
	teardown(stop);

	await cli.reserveStart('STA-2', ALIVE);
	await Bun.sleep(300);
	expect(heard).toBe(0);
	await cli.add('STA-2');
	await until(() => heard === 1, {timeoutMs: 1000});
	await cli.remove('STA-1');
	await until(() => heard === 2, {timeoutMs: 1000});
});
