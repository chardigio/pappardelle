import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {test, expect} from 'bun:test';
import {storeTest} from '../test/helpers/store-test.ts';
import {testState} from '../test/helpers/state.ts';
import {
	clearDeadRestartLock,
	isTuiDead,
	pidLockHeld,
	restartLockPath,
	tryPidLock,
	tryRestartLock,
	wakeLockPath,
	wakeLoopLockPath,
} from './tui-marker.ts';
import {createStateDaos} from './state-daos.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {untilValue} from '../test/helpers/wait.ts';
import {runProcess} from './subprocess.ts';

const exec = promisify(execFile);
const daosUrl = new URL('state-daos.ts', import.meta.url).href;

const marker = {
	pid: 4242,
	cliPath: '/build/dist/cli.js',
	sha: 'abc1234',
	paneId: '%3',
	startedAt: 1_700_000_000_000,
	backendEnv: {REX_SERVER: 'unix:///tmp/rex.sock'},
};

storeTest(
	'a written marker reads back, and the later of two replaces the first',
	async state => {
		const {tuiMarker} = state.daos;
		expect(tuiMarker.read()).toBe(null);

		await tuiMarker.write(marker);
		expect(tuiMarker.read()).toStrictEqual(marker);

		const restarted = {
			...marker,
			pid: 4343,
			sha: 'def5678',
			startedAt: 1_700_000_005_000,
			backendEnv: null,
		};
		await tuiMarker.write(restarted);
		expect(tuiMarker.read()).toStrictEqual(restarted);
	},
);

storeTest(
	'a TUI is dead once the pid in its marker has exited',
	async state => {
		const {tuiMarker} = state.daos;
		expect(isTuiDead(tuiMarker, () => false)).toBe(false);

		await tuiMarker.write(marker);
		expect(isTuiDead(tuiMarker, pid => pid === 4242)).toBe(false);
		expect(isTuiDead(tuiMarker, () => false)).toBe(true);
	},
);

storeTest("one repo's marker is not another's", async state => {
	await state.daos.tuiMarker.write(marker);
	const other = createStateDaos({repo: 'other', stateDir: state.stateDir});
	expect(other.tuiMarker.read()).toBe(null);
	expect(state.daos.tuiMarker.read()).toStrictEqual(marker);
});

// `pappardelle restart` waits in one process for the marker the TUI writes
// in another.
test('a marker written by another process is read here', async () => {
	const state = await testState();
	await exec(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`
import {createStateDaos} from ${JSON.stringify(daosUrl)};
import {prepareStateDb} from ${JSON.stringify(new URL('state-prepare.ts', import.meta.url).href)};
await prepareStateDb({stateDir: ${JSON.stringify(state.stateDir)}});
await createStateDaos({repo: 'repo', stateDir: ${JSON.stringify(state.stateDir)}}).tuiMarker.write(${JSON.stringify(marker)});
`,
		],
		{timeout: 30_000},
	);
	expect(state.daos.tuiMarker.read()).toStrictEqual(marker);
});

test('the restart lock is exclusive until released', async () => {
	const dir = tempDir('tui-marker-test-');
	const first = await tryRestartLock(dir, 'app');
	expect(first.held).toBe(true);

	const second = await tryRestartLock(dir, 'app');
	expect(second).toStrictEqual({held: false, holder: process.pid});

	if (first.held) await first.release();
	expect(await tryRestartLock(dir, 'app')).toMatchObject({held: true});
});

test('locks are per repo', async () => {
	const dir = tempDir('tui-marker-test-');
	expect(await tryRestartLock(dir, 'app')).toMatchObject({held: true});
	expect(await tryRestartLock(dir, 'web')).toMatchObject({held: true});
});

test('a lock held by a dead process, or unreadable, is taken over', async () => {
	const dir = tempDir('tui-marker-test-');
	fs.mkdirSync(path.join(dir, 'app'));

	fs.writeFileSync(restartLockPath(dir, 'app'), '777\n');
	expect(await tryRestartLock(dir, 'app', async () => false)).toMatchObject({
		held: true,
	});
	expect(
		fs.readFileSync(restartLockPath(dir, 'app'), 'utf8').split('\n')[0],
	).toBe(String(process.pid));

	fs.writeFileSync(restartLockPath(dir, 'app'), 'garbage');
	expect(await tryRestartLock(dir, 'app', async () => true)).toMatchObject({
		held: true,
	});
});

// A reboot gives pids out again, so the one a lock names may be some other
// process by now.
test('a lock whose pid now belongs to a process started later is taken over', async () => {
	const dir = tempDir('tui-marker-test-');
	fs.mkdirSync(path.join(dir, 'app'));
	const file = restartLockPath(dir, 'app');
	const beforeReboot = `${process.pid}\nMon Jan  1 00:00:00 2024\n`;

	fs.writeFileSync(file, beforeReboot);
	expect(await tryRestartLock(dir, 'app')).toMatchObject({held: true});

	fs.writeFileSync(file, beforeReboot);
	await clearDeadRestartLock(dir, 'app');
	expect(fs.existsSync(file)).toBe(false);
});

test('a starting TUI leaves the lock of a restart still running', async () => {
	const dir = tempDir('tui-marker-test-');
	expect(await tryRestartLock(dir, 'app')).toMatchObject({held: true});

	await clearDeadRestartLock(dir, 'app');
	expect(fs.existsSync(restartLockPath(dir, 'app'))).toBe(true);
});

test('a lock that cannot be created says why instead of throwing', async () => {
	const dir = tempDir('tui-marker-test-');
	fs.writeFileSync(path.join(dir, 'app'), 'not a directory');

	const lock = await tryRestartLock(dir, 'app');

	expect(lock.held).toBe(false);
	expect(lock.held ? '' : (lock.error ?? '')).toMatch(/^E(EXIST|NOTDIR)/);
});

test("a starting TUI clears its predecessor's lock but not a live restart's", async () => {
	const dir = tempDir('tui-marker-test-');
	fs.mkdirSync(path.join(dir, 'app'));
	const file = restartLockPath(dir, 'app');

	fs.writeFileSync(file, '777\n');
	await clearDeadRestartLock(dir, 'app', async () => true);
	expect(fs.existsSync(file)).toBe(true);

	await clearDeadRestartLock(dir, 'app', async () => false);
	expect(fs.existsSync(file)).toBe(false);

	expect(await clearDeadRestartLock(dir, 'app')).toBeUndefined();
});

test('a lock being taken is never there without its holder', async () => {
	const file = path.join(tempDir('tui-marker-test-'), 'x.lock');
	for (let run = 0; run < 50; run++) {
		let taken = false;
		const taking = tryPidLock(file).then(lock => {
			taken = true;
			return lock;
		});
		for (;;) {
			const text = await fs.promises
				.readFile(file, 'utf8')
				.catch(() => undefined);
			expect(text).not.toBe('');
			if (taken) break;
		}

		const lock = await taking;
		if (lock.held) await lock.release();
	}
});

// Each of them read the same dead holder. Taking over by removing it would
// let a later one remove the lock an earlier one had just taken.
test('of many processes taking over one stale lock at once, only one holds it', async () => {
	const dir = tempDir('tui-marker-test-');
	const file = path.join(dir, 'x.lock');
	fs.writeFileSync(file, `${process.pid}\nMon Jan  1 00:00:00 2024\n`);
	const script = path.join(dir, 'take.ts');
	fs.writeFileSync(
		script,
		[
			`import {tryPidLock} from ${JSON.stringify(path.join(import.meta.dir, 'tui-marker.ts'))};`,
			'const [file, dir] = process.argv.slice(2);',
			'const exists = (name: string) => Bun.file(`${dir}/${name}`).exists();',
			"await Bun.write(`${dir}/ready-${process.pid}`, '');",
			"while (!(await exists('go'))) await Bun.sleep(1);",
			'const lock = await tryPidLock(file);',
			'await Bun.write(`${dir}/took-${process.pid}`, String(lock.held));',
			// A holder that exited would leave a stale lock for the next to take.
			"while (!(await exists('done'))) await Bun.sleep(5);",
		].join('\n'),
	);
	const takers = 16;
	const named = async (prefix: string) => {
		const names = await fs.promises.readdir(dir);
		return names.filter(name => name.startsWith(prefix));
	};

	const ran = Array.from({length: takers}, async () =>
		runProcess(process.execPath, [script, file, dir], {timeoutMs: 30_000}),
	);
	await untilValue(
		async () => named('ready-'),
		ready => ready.length === takers,
		{what: 'every taker to start', timeoutMs: 20_000},
	);
	fs.writeFileSync(path.join(dir, 'go'), '');
	const took = await untilValue(
		async () => named('took-'),
		names => names.length === takers,
		{what: 'every taker to try the lock', timeoutMs: 20_000},
	);
	const held = took.filter(
		name => fs.readFileSync(path.join(dir, name), 'utf8') === 'true',
	);
	fs.writeFileSync(path.join(dir, 'done'), '');

	for (const outcome of await Promise.all(ran))
		expect(outcome).toMatchObject({kind: 'exited', code: 0});
	expect(held).toHaveLength(1);
	expect(fs.readFileSync(file, 'utf8').split('\n')[0]).toBe(
		held[0]!.slice('took-'.length),
	);
}, 60_000);

test("each supervisor's wake lock is its own file, whatever its key holds", async () => {
	const dir = tempDir('tui-marker-test-');
	expect(wakeLockPath(dir, 'app', 'main')).toBe(
		path.join(dir, 'app', 'wake', 'main.lock'),
	);

	const branch = wakeLockPath(dir, 'app', 'feat/login');
	const escape = wakeLockPath(dir, 'app', '../main');
	for (const file of [branch, escape])
		expect(path.dirname(file)).toBe(path.join(dir, 'app', 'wake'));
	// A session holds its lock before any loop runs, and beads keys have dots.
	const locks = await Promise.all(
		[
			branch,
			escape,
			wakeLockPath(dir, 'app', 'main'),
			wakeLoopLockPath(dir, 'app', 'main'),
			wakeLockPath(dir, 'app', 'main.loop'),
		].map(async file => tryPidLock(file)),
	);
	expect(locks.map(lock => lock.held)).toStrictEqual([
		true,
		true,
		true,
		true,
		true,
	]);
});

test('a lock is held while the process that took it lives', async () => {
	const file = wakeLockPath(tempDir('tui-marker-test-'), 'app', 'STA-1');
	expect(await pidLockHeld(file)).toBe(false);

	const lock = await tryPidLock(file);
	expect(await pidLockHeld(file)).toBe(true);
	expect(await pidLockHeld(file, async () => false)).toBe(false);

	if (lock.held) await lock.release();
	expect(await pidLockHeld(file)).toBe(false);
});
