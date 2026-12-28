import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {stopPids} from '../test/helpers/processes.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {untilValue} from '../test/helpers/wait.ts';
import {
	depthBelow,
	endProcessTree,
	endSession,
	parsePsListing,
	shareNextRun,
	systemProcesses,
	parseChildForeground,
	terminalFront,
} from './process-tree.ts';
import {isPidAlive} from './file-lock.ts';

/** A directory with one command, a shell script of `body`. */
function stubBin(name: string, body: string): string {
	const dir = tempDir('process-tree-bin-');
	writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, {mode: 0o755});
	return dir;
}

test('a child process is found with its parent, user, start time and directory', async () => {
	const dir = tempDir('process-tree-');
	const child = spawn('sleep', ['30'], {cwd: dir});
	teardown(() => child.kill());
	await new Promise(resolve => {
		child.once('spawn', resolve);
	});
	const info = systemProcesses.processes()!.get(child.pid!);
	expect(info).toMatchObject({
		pid: child.pid,
		ppid: process.pid,
		uid: process.getuid!(),
	});
	expect(info!.started).toMatch(/\d{2}:\d{2}:\d{2}/);
	expect(await systemProcesses.cwd(child.pid!)).toBe(dir);
	expect(
		depthBelow(systemProcesses.processes()!, child.pid!, process.pid),
	).toBe(1);
});

test('a process without a terminal has nothing in front', async () => {
	const child = spawn('sleep', ['30'], {detached: true});
	teardown(() => child.kill());
	await new Promise(resolve => {
		child.once('spawn', resolve);
	});
	expect(await terminalFront(child.pid!)).toBeUndefined();
	expect(await terminalFront(2 ** 22 + 7)).toBeUndefined();
});

test('a listing of some processes holds those alone, and none for one that is gone', async () => {
	const child = spawn('true');
	const gone = child.pid!;
	await new Promise(resolve => {
		child.once('exit', resolve);
	});
	const listed = systemProcesses.processes([process.pid, gone])!;
	expect([...listed.keys()]).toStrictEqual([process.pid]);
	expect(listed.get(process.pid)).toStrictEqual(
		systemProcesses.processes()!.get(process.pid),
	);
	expect(systemProcesses.processes([gone])!.size).toBe(0);
	expect(systemProcesses.processes([])!.size).toBe(0);
});

test('callers that come while a listing runs share the one after it', async () => {
	const runs: Array<PromiseWithResolvers<string>> = [];
	const list = shareNextRun(async () => {
		const run = Promise.withResolvers<string>();
		runs.push(run);
		return run.promise;
	});
	const first = list();
	const waiting = [list(), list(), list()];
	expect(runs).toHaveLength(1);
	runs[0]!.resolve('old');
	expect(await first).toBe('old');
	await Bun.sleep(0);
	// What the first run read may predate these calls, so they get a new one.
	expect(runs).toHaveLength(2);
	runs[1]!.resolve('new');
	expect(await Promise.all(waiting)).toStrictEqual(['new', 'new', 'new']);
	void list();
	expect(runs).toHaveLength(3);
});

test('a listing that fails does not stop the next one', async () => {
	let calls = 0;
	const list = shareNextRun(async () => {
		calls++;
		if (calls === 1) throw new Error('ps');
		return calls;
	});
	const first = list();
	const second = list();
	await expect(first).rejects.toThrow('ps');
	expect(await second).toBe(2);
});

test('a process that is gone has no directory', async () => {
	expect(await systemProcesses.cwd(2 ** 22 + 7)).toBeUndefined();
});

test('a listing that failed is not an empty one', () => {
	const {PATH} = process.env;
	teardown(() => {
		process.env['PATH'] = PATH;
	});
	process.env['PATH'] = stubBin('ps', 'exit 1');
	expect(systemProcesses.processes()).toBeUndefined();
});

test('ending a session goes on after a listing that failed', async () => {
	const leader = spawn('sleep', ['30'], {detached: true, stdio: 'ignore'});
	teardown(() => leader.kill('SIGKILL'));
	const ended = once(leader, 'exit');
	await once(leader, 'spawn');
	let listings = 0;
	await endSession(leader.pid!, 'SIGHUP', {
		...systemProcesses,
		processes: () =>
			listings++ === 0 ? undefined : systemProcesses.processes(),
	});
	const [, signal] = (await ended) as [number | null, NodeJS.Signals | null];
	expect(signal).toBe('SIGHUP');
});

test("ending a process tree ends what ignores SIGTERM and what left the leader's session, and nothing else", async () => {
	const dir = tempDir('process-tree-');
	// One in the leader's session that ignores the signals, and one started
	// in a session of its own, as claude's shell commands are.
	const detached = path.join(dir, 'detached.ts');
	writeFileSync(
		detached,
		`const child = Bun.spawn(['sleep', '60'], {detached: true, stdio: ['ignore', 'ignore', 'ignore']});
await Bun.write(${JSON.stringify(path.join(dir, 'detached'))}, String(child.pid));
await child.exited;`,
	);
	const leader = spawn(
		'/bin/sh',
		[
			'-c',
			`(trap '' HUP TERM; sh -c 'echo $$ > "$0"; exec sleep 60' '${dir}/stubborn') & '${process.execPath}' '${detached}'; wait`,
		],
		{detached: true, stdio: 'ignore'},
	);
	const bystander = spawn('sleep', ['60'], {stdio: 'ignore'});
	const ended = once(leader, 'exit');
	const readPid = async (name: string) =>
		untilValue(
			async () => {
				const file = Bun.file(path.join(dir, name));
				return (await file.exists()) ? Number(await file.text()) : 0;
			},
			pid => pid > 0,
			{what: `the pid of ${name}`},
		);
	const pids = await Promise.all(
		['stubborn', 'detached'].map(async name => readPid(name)),
	);
	teardown(async () => {
		bystander.kill();
		leader.kill('SIGKILL');
		await stopPids(pids, 0);
	});
	expect(systemProcesses.session(pids[1]!)).not.toBe(leader.pid);

	await endProcessTree(leader.pid!);
	await ended;
	expect(pids.map(pid => isPidAlive(pid))).toStrictEqual([false, false]);
	expect(isPidAlive(bystander.pid!)).toBe(true);
});

test('ps lines parse with the start time kept whole', () => {
	const listing = parsePsListing(
		'    1     0     0 Thu Nov 26 18:43:17 2026\n  812     1  1000 Fri Nov 27 03:07:41 2026\n',
	);
	expect(listing.get(812)).toStrictEqual({
		pid: 812,
		ppid: 1,
		uid: 1000,
		started: 'Fri Nov 27 03:07:41 2026',
	});
});

test('depth counts the parents up to the pane process and stops outside it', () => {
	const tree = parsePsListing(
		['1 0 0 a', '10 1 5 a', '11 10 5 a', '12 11 5 a', '20 1 5 a'].join('\n'),
	);
	expect(depthBelow(tree, 10, 10)).toBe(0);
	expect(depthBelow(tree, 12, 10)).toBe(2);
	expect(depthBelow(tree, 20, 10)).toBeUndefined();
	expect(depthBelow(tree, 99, 10)).toBeUndefined();
});

test("a process's session is its own when it leads one, and its parent's otherwise", async () => {
	const leader = spawn('sleep', ['30'], {detached: true});
	const child = spawn('sleep', ['30']);
	teardown(() => {
		leader.kill();
		child.kill();
	});
	await Promise.all(
		[leader, child].map(
			async each =>
				new Promise(resolve => {
					each.once('spawn', resolve);
				}),
		),
	);
	expect(systemProcesses.session(leader.pid!)).toBe(leader.pid);
	expect(systemProcesses.session(child.pid!)).toBe(
		systemProcesses.session(process.pid),
	);
	expect(systemProcesses.session(2 ** 22 + 7)).toBeUndefined();
});

test('the foreground of the program under a filter is read from its own terminal', () => {
	const listing = [
		'  100     1   100 pappardelle',
		'  200   100   300 sh',
		'  300   200   300 /usr/local/bin/codex',
		'  400     1   400 zsh',
	].join('\n');
	expect(parseChildForeground(listing, 100)).toBe('codex');
	const backAtShell = [
		'  100     1   100 pappardelle',
		'  200   100   200 zsh',
	];
	expect(parseChildForeground(backAtShell.join('\n'), 100)).toBe('zsh');
	expect(parseChildForeground(listing, 999)).toBe(undefined);
});
