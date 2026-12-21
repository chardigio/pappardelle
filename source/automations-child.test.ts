import {afterEach, expect, test} from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	fileLastRuns,
	runAutomations,
	startLongLivedScript,
	takeOverScriptGroups,
	type ScriptGroups,
	type AutomationsChildDeps,
} from './automations-child.ts';
import type {ScriptSpec} from './automation-runner.ts';
import type {PappardelleConfig} from './config.ts';
import type {PidLock} from './tui-marker.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		fs.rmSync(dir, {recursive: true, force: true});
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automations-child-'));
	dirs.push(dir);
	return dir;
}

const noGroups: ScriptGroups = {started() {}, ended() {}};

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function until(check: () => boolean, what: string) {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await Bun.sleep(25);
	}

	throw new Error(`timed out waiting for ${what}`);
}

test('last runs survive a restart of the child', async () => {
	const file = path.join(tempDir(), 'repo', 'automations.json');
	const first = await fileLastRuns(file);
	first.set('reviewer', 'poll', 1234);
	await until(() => fs.existsSync(file), 'the file');
	const reread = await fileLastRuns(file);
	expect(reread.get('reviewer', 'poll')).toBe(1234);
});

test('a long-lived script sends its lines, and stopping it ends what it started too', async () => {
	const dir = tempDir();
	const pidFile = path.join(dir, 'grandchild');
	const lines: string[] = [];
	const spec: ScriptSpec = {
		partner: 'reviewer',
		automation: {
			name: 'inbox',
			run: `sleep 30 & echo $! > ${pidFile}; echo one; echo two; wait`,
			schedule: {kind: 'long-lived'},
		},
		cwd: dir,
		env: {PATH: process.env['PATH']},
	};
	const run = startLongLivedScript(spec, line => lines.push(line), noGroups);
	if (!('ended' in run)) throw new Error('did not start');
	await until(() => lines.length === 2 && fs.existsSync(pidFile), 'the lines');
	expect(lines).toEqual(['one', 'two']);
	const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
	await run.stop();
	const ended = await run.ended;
	expect(ended.outcome.kind).toBe('signaled');
	await until(() => !alive(grandchild), 'the grandchild to end');
});

function childDeps(
	locks: PidLock[],
	overrides: Partial<AutomationsChildDeps> = {},
): {
	deps: AutomationsChildDeps;
	stop: () => void;
	released: () => boolean;
	tries: () => number;
} {
	let stopListener: (() => void) | undefined;
	let released = false;
	let tries = 0;
	const deps: AutomationsChildDeps = {
		async tryLock() {
			tries++;
			const lock = locks.shift() ?? {held: false, holder: 1};
			return lock.held
				? {
						held: true,
						async release() {
							released = true;
						},
					}
				: lock;
		},
		config: () => ({agents: {}}) as unknown as PappardelleConfig,
		observeConfig: () => () => {},
		onStop(listener) {
			stopListener = listener;
		},
		runner: {
			repoName: 'repo',
			mainRoot: '/main',
			now: () => 0,
			baseEnv: {},
		},
		delivery: {
			readState: async () => ({kind: 'unavailable', reason: 'none'}),
			channel: async () => null,
			send: async () => 'sent',
			log() {},
		},
		lastRunsFile: path.join(tempDir(), 'automations.json'),
		groupsFile: path.join(tempDir(), 'automation-groups.json'),
		emit() {},
		sleep: async () => Bun.sleep(1),
		waitForChange: async () => Bun.sleep(1),
		...overrides,
	};
	return {
		deps,
		stop: () => stopListener?.(),
		released: () => released,
		tries: () => tries,
	};
}

test('a child waits while another holds the lock, runs once it has it, and lets it go when stopped', async () => {
	const child = childDeps([
		{held: false, holder: 99},
		{held: true, async release() {}},
	]);

	const running = runAutomations(child.deps);
	await until(() => child.tries() === 2, 'the second try');
	child.stop();
	await running;
	expect(child.released()).toBe(true);
});

test('a child stopped while it waits for the lock ends without it', async () => {
	const child = childDeps([]);
	const running = runAutomations(child.deps);
	await Bun.sleep(5);
	child.stop();
	await running;
	expect(child.released()).toBe(false);
});

test('a child that takes over ends the script groups a killed one left, and only those', async () => {
	const dir = tempDir();
	const file = path.join(dir, 'automation-groups.json');
	const pidFile = path.join(dir, 'grandchild');
	const left = Bun.spawn(
		['sh', '-c', `sleep 30 & echo $! > ${pidFile}; wait`],
		{detached: true},
	);
	const reused = Bun.spawn(['sleep', '30'], {detached: true});
	await until(() => fs.existsSync(pidFile), 'the grandchild');
	const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
	const killedChild = await takeOverScriptGroups(file);
	killedChild.started(left.pid);
	await until(
		() =>
			fs.existsSync(file) &&
			fs.readFileSync(file, 'utf8').includes(String(left.pid)),
		'the record',
	);
	const record = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
		string,
		string
	>;
	// A pid now run by another process than the one recorded.
	record[reused.pid] = 'a start time from before a reboot';
	fs.writeFileSync(file, JSON.stringify(record));

	await takeOverScriptGroups(file);
	await until(
		() => !alive(left.pid) && !alive(grandchild),
		'the left group to end',
	);
	expect(alive(reused.pid)).toBe(true);
	reused.kill();
});
