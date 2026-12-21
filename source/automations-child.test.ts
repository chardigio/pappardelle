import {expect, test} from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {isAlive, stopPids} from '../test/helpers/processes.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {
	fileLastRuns,
	runAutomations,
	startLongLivedScript,
	takeOverScriptGroups,
	type AutomationsChildDeps,
} from './automations-child.ts';
import type {ScriptSpec} from './automation-runner.ts';
import type {PappardelleConfig} from './config.ts';
import type {PidLock} from './tui-marker.ts';

test('last runs survive a restart of the child', async () => {
	const file = path.join(
		tempDir('automations-child-'),
		'repo',
		'automations.json',
	);
	const first = await fileLastRuns(file);
	first.set('reviewer/poll', 1234);
	await until(() => fs.existsSync(file), {what: 'the file'});
	const reread = await fileLastRuns(file);
	expect(reread.get('reviewer/poll')).toBe(1234);
});

test('a long-lived script sends its lines, and stopping it ends what it started too, even what ignores SIGTERM', async () => {
	const dir = tempDir('automations-child-');
	const pidFile = path.join(dir, 'grandchild');
	const lines: string[] = [];
	const spec: ScriptSpec = {
		partner: 'reviewer',
		automation: {
			name: 'inbox',
			run: `sh -c 'trap "" TERM; echo $$ > ${pidFile}; while :; do sleep 0.1; done' & echo one; echo two; wait`,
			schedule: {kind: 'long-lived'},
		},
		cwd: dir,
		env: {PATH: process.env['PATH']},
	};
	const ended: number[] = [];
	const run = startLongLivedScript(spec, line => lines.push(line), {
		started() {},
		ended: pid => ended.push(pid),
	});
	if (!('ended' in run)) throw new Error('did not start');
	await until(
		() =>
			lines.length === 2 &&
			fs.existsSync(pidFile) &&
			fs.readFileSync(pidFile, 'utf8') !== '',
		{what: 'the lines'},
	);
	expect(lines).toEqual(['one', 'two']);
	const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
	teardown(async () => stopPids([grandchild], 0));
	expect(ended).toEqual([]);
	await run.stop();
	const outcome = await run.ended;
	expect(outcome.kind).toBe('signaled');
	expect(ended).toHaveLength(1);
	await until(() => !isAlive(grandchild), {what: 'the grandchild to end'});
});

test('stopping a long-lived script lets go of output something outside its group still holds', async () => {
	const dir = tempDir('automations-child-');
	const pidFile = path.join(dir, 'escaped');
	// A session of its own, so ending the script's group doesn't reach it.
	const script = path.join(dir, 'escape.ts');
	fs.writeFileSync(
		script,
		`const child = Bun.spawn(['sleep', '30'], {detached: true, stdio: ['ignore', 'inherit', 'inherit']});
await Bun.write('${pidFile}', String(child.pid));
child.unref();
`,
	);
	const run = startLongLivedScript(
		{
			partner: 'reviewer',
			automation: {
				name: 'inbox',
				run: `${process.execPath} ${script}; sleep 30`,
				schedule: {kind: 'long-lived'},
			},
			cwd: dir,
			env: {PATH: process.env['PATH']},
		},
		() => {},
		{started() {}, ended() {}},
	);
	if (!('ended' in run)) throw new Error('did not start');
	await until(
		() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '',
		{what: 'the escaped process'},
	);
	const escaped = Number(fs.readFileSync(pidFile, 'utf8'));
	teardown(async () => stopPids([escaped], 0));
	await run.stop();
	await run.ended;
	expect(isAlive(escaped)).toBe(true);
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
		lastRunsFile: path.join(tempDir('automations-child-'), 'automations.json'),
		groupsFile: path.join(
			tempDir('automations-child-'),
			'automation-groups.json',
		),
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
	await until(() => child.tries() === 2, {what: 'the second try'});
	child.stop();
	await running;
	expect(child.released()).toBe(true);
});

test('a child stopped in the middle of a delivery pass does not wait for the next one', async () => {
	let waits = 0;
	const child = childDeps([{held: true, async release() {}}], {
		async waitForChange() {
			waits++;
			// The stop lands before this wait is raced against it.
			child.stop();
			return new Promise<void>(() => {});
		},
	});
	await runAutomations(child.deps);
	expect(waits).toBe(1);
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
	const dir = tempDir('automations-child-');
	const file = path.join(dir, 'automation-groups.json');
	const pidFile = path.join(dir, 'grandchild');
	const left = Bun.spawn(
		['sh', '-c', `sleep 30 & echo $! > ${pidFile}; wait`],
		{detached: true},
	);
	const reused = Bun.spawn(['sleep', '30'], {detached: true});
	teardown(async () => stopPids([left.pid, reused.pid], 0));
	await until(() => fs.existsSync(pidFile), {what: 'the grandchild'});
	const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
	const killedChild = await takeOverScriptGroups(file);
	killedChild.started(left.pid);
	await until(
		() =>
			fs.existsSync(file) &&
			fs.readFileSync(file, 'utf8').includes(String(left.pid)),
		{what: 'the record'},
	);
	const record = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
		string,
		string
	>;
	// A pid now run by another process than the one recorded.
	record[reused.pid] = 'a start time from before a reboot';
	fs.writeFileSync(file, JSON.stringify(record));

	await takeOverScriptGroups(file);
	await until(() => !isAlive(left.pid) && !isAlive(grandchild), {
		what: 'the left group to end',
	});
	expect(isAlive(reused.pid)).toBe(true);
});
