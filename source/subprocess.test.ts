import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {processFailure, runProcess} from './subprocess.ts';

const moduleUrl = new URL('subprocess.ts', import.meta.url).href;

function executable(dir: string, name: string, script: string): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, {mode: 0o755});
	return file;
}

/** Runs `script` in a bun of its own, which starts with `env`. */
function inFreshProcess(script: string, env: NodeJS.ProcessEnv = {}) {
	return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
		encoding: 'utf8',
		env: {...process.env, ...env},
	});
}

test('a child gets the environment as it is now, and is found on the PATH as it is now', () => {
	const dir = tempDir('pappardelle-subprocess-env-');
	executable(
		dir,
		'only-on-the-new-path',
		'printf "%s|%s" "$SET_LATER" "$STARTED_WITH"',
	);
	const result = inFreshProcess(
		`import {runProcess} from ${JSON.stringify(moduleUrl)};
process.env.SET_LATER = 'set';
delete process.env.STARTED_WITH;
process.env.PATH = ${JSON.stringify(dir)} + ':' + process.env.PATH;
console.log(JSON.stringify(await runProcess('only-on-the-new-path', [])));`,
		{STARTED_WITH: 'set'},
	);
	expect(JSON.parse(result.stdout)).toStrictEqual({
		kind: 'exited',
		code: 0,
		stdout: 'set|',
		stderr: '',
	});
});

test("a caller's environment replaces the process's", async () => {
	process.env['FROM_THE_PROCESS'] = 'set';
	try {
		expect(
			await runProcess(
				'/bin/sh',
				['-c', 'printf "%s|%s" "$GIVEN" "$FROM_THE_PROCESS"'],
				{env: {GIVEN: 'set'}},
			),
		).toMatchObject({kind: 'exited', code: 0, stdout: 'set|'});
	} finally {
		delete process.env['FROM_THE_PROCESS'];
	}
});

test('an unawaited command still runs when the process exits at once', async () => {
	const marker = path.join(tempDir('pappardelle-subprocess-exit-'), 'ran');
	const result = inFreshProcess(
		`import {runProcess} from ${JSON.stringify(moduleUrl)};
void runProcess('/bin/sh', ['-c', 'sleep 0.1; touch "$1"', 'sh', ${JSON.stringify(marker)}]);
process.exit(0);`,
	);
	expect(result.status).toBe(0);
	await until(() => fs.existsSync(marker), {what: 'the command to run'});
});

test('a command that exits reports its code with what it wrote', async () => {
	expect(
		await runProcess('/bin/sh', ['-c', 'printf out; printf err >&2']),
	).toStrictEqual({kind: 'exited', code: 0, stdout: 'out', stderr: 'err'});
	expect(
		await runProcess('/bin/sh', ['-c', 'printf out; printf err >&2; exit 3']),
	).toStrictEqual({kind: 'exited', code: 3, stdout: 'out', stderr: 'err'});
});

test('a command runs in the directory it is given', async () => {
	const dir = tempDir('pappardelle-subprocess-cwd-');
	expect(await runProcess('pwd', [], {cwd: dir})).toMatchObject({
		kind: 'exited',
		stdout: `${dir}\n`,
	});
});

test('a command ended by a signal from elsewhere is signaled', async () => {
	expect(
		await runProcess('/bin/sh', ['-c', 'printf out; kill -KILL $$']),
	).toStrictEqual({
		kind: 'signaled',
		signal: 'SIGKILL',
		stdout: 'out',
		stderr: '',
	});
});

test('a command that is not installed is told from one that could not start', async () => {
	expect(await runProcess('pappardelle-no-such-command', [])).toStrictEqual({
		kind: 'not-found',
	});
	const dir = tempDir('pappardelle-subprocess-start-');
	const gone = await runProcess('true', [], {cwd: path.join(dir, 'gone')});
	expect(gone.kind).toBe('spawn-failed');
	const plain = path.join(dir, 'not-executable');
	fs.writeFileSync(plain, '', {mode: 0o644});
	const unstartable = await runProcess(plain, []);
	expect(unstartable.kind).toBe('spawn-failed');
});

test('a command is looked up on the PATH of the environment it is given', async () => {
	const dir = tempDir('pappardelle-subprocess-path-');
	executable(dir, 'only-here', 'printf found');
	expect(await runProcess('only-here', [])).toStrictEqual({kind: 'not-found'});
	expect(await runProcess('only-here', [], {env: {PATH: dir}})).toMatchObject({
		kind: 'exited',
		stdout: 'found',
	});
});

test('a command past its timeout is ended, even one that ignores SIGTERM', async () => {
	const dir = tempDir('pappardelle-subprocess-timeout-');
	const pidFile = path.join(dir, 'pid');
	const started = performance.now();
	const outcome = await runProcess(
		'/bin/sh',
		['-c', `trap "" TERM; echo $$ > ${pidFile}; printf out; sleep 5`],
		{timeoutMs: 200},
	);
	expect(outcome).toStrictEqual({kind: 'timed-out', stdout: 'out', stderr: ''});
	expect(performance.now() - started).toBeLessThan(5000);
	const pid = Number(fs.readFileSync(pidFile, 'utf8'));
	expect(() => process.kill(pid, 0)).toThrow();
});

test('a timed-out command does not wait for what it left holding its output', async () => {
	const started = performance.now();
	const outcome = await runProcess(
		'/bin/sh',
		['-c', 'sleep 5 & printf out; wait'],
		{timeoutMs: 200},
	);
	expect(outcome).toStrictEqual({kind: 'timed-out', stdout: 'out', stderr: ''});
	expect(performance.now() - started).toBeLessThan(3000);
});

test('a command that exited in time is not timed out by what it left running', async () => {
	const started = performance.now();
	const outcome = await runProcess(
		'/bin/sh',
		['-c', 'sleep 5 & printf out; exit 4'],
		{timeoutMs: 300},
	);
	expect(outcome).toStrictEqual({
		kind: 'exited',
		code: 4,
		stdout: 'out',
		stderr: '',
	});
	expect(performance.now() - started).toBeLessThan(3000);
});

test('a command that writes more than it may is ended', async () => {
	const outcome = await runProcess(
		'/bin/sh',
		['-c', 'head -c 300000 /dev/zero; sleep 5'],
		{maxOutputBytes: 1000},
	);
	expect(outcome.kind).toBe('output-too-large');
	expect(
		await runProcess('/bin/sh', ['-c', 'printf 12345'], {maxOutputBytes: 5}),
	).toMatchObject({kind: 'exited', stdout: '12345'});
});

test('timers keep running while a command runs', async () => {
	let ticks = 0;
	const timer = setInterval(() => ticks++, 10);
	try {
		await runProcess('sleep', ['0.3']);
	} finally {
		clearInterval(timer);
	}

	expect(ticks).toBeGreaterThanOrEqual(10);
});

test('a failure reads as what the command said, else what happened to it', async () => {
	expect(
		processFailure(
			await runProcess('/bin/sh', ['-c', 'echo "no such thing" >&2; exit 1']),
		),
	).toBe('no such thing');
	expect(processFailure(await runProcess('/bin/sh', ['-c', 'exit 2']))).toBe(
		'exited 2',
	);
	expect(
		processFailure(await runProcess('pappardelle-no-such-command', [])),
	).toBe('not installed');
	expect(
		processFailure(await runProcess('sleep', ['30'], {timeoutMs: 50})),
	).toBe('timed out');
});

const SOURCE_DIR = import.meta.dir;
const sourceFiles = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(SOURCE_DIR)]
	.filter(file => !/\.test\.tsx?$/.test(file))
	.sort();
const sourceOf = (file: string) =>
	fs.readFileSync(path.join(SOURCE_DIR, file), 'utf8');

test('nothing outside this module calls Bun.spawn, which would not pass the environment', () => {
	const bare = /\bBun\s*\.\s*spawn(?:Sync)?\s*\(/;
	expect('Bun.spawn(["tmux"])').toMatch(bare);
	expect("Bun.spawnSync(['tmux'])").toMatch(bare);
	expect(
		sourceFiles.filter(
			file => file !== 'subprocess.ts' && bare.test(sourceOf(file)),
		),
	).toStrictEqual([]);
});

// A blocking child process stops the rail drawing and taking keys for as long
// as it runs, so one is allowed only where nothing is drawn or the child has
// the terminal. A new one belongs here with its reason, or on runProcess.
const BLOCKING_CALLS: Record<string, number> = {
	// Read once by checkConfig, before any verb or the renderer starts.
	'config.ts': 3,
	// The proxy's tty must be raw before its program starts and sane before it exits.
	'graphics-proxy-cli.ts': 1,
	// Hands the terminal to the herdr client and waits for it.
	'herdr/launch.ts': 1,
	// `pappardelle mcp install`: a verb that prints and exits.
	'mcp-install.ts': 1,
	// `pappardelle plugin install`: a verb that prints and exits.
	'plugin-install.ts': 2,
	// The pane monitor's process, which draws nothing.
	'process-tree.ts': 2,
	'resume-monitor.ts': 1,
	// The approval policy of the supervise verbs.
	'supervise-runtime.ts': 1,
	// Hands the terminal to tmux, or waits on a key with the renderer suspended.
	'tmux-host.ts': 2,
	// The runner of the CLI verbs, startup maintenance and the layout's close,
	// and the attach that hands the terminal to tmux.
	'tmux.ts': 2,
	// The installer runs in the foreground with the renderer suspended.
	'update-check.ts': 1,
};

test('a child process blocks only where nothing is drawn or it has the terminal', () => {
	const blocking = /\b(?:spawnSync|execFileSync|execSync)\s*\(/g;
	expect("spawnSync('tmux', [])".match(blocking)).toHaveLength(1);
	const found = Object.fromEntries(
		sourceFiles
			.map(file => [file, sourceOf(file).match(blocking)?.length ?? 0] as const)
			.filter(([, count]) => count > 0),
	);
	expect(found).toStrictEqual(BLOCKING_CALLS);
});
