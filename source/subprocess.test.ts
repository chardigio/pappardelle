import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {stopPids} from '../test/helpers/processes.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {isPidAlive} from './file-lock.ts';
import {
	commandFailedMessage,
	ProcessError,
	processFailure,
	readProcess,
	runProcess,
	runProcessSync,
	runTiedProcess,
	startDetached,
	startProcess,
	textChunks,
	writeStdin,
	type ProcessOutcome,
} from './subprocess.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {teardown} from '../test/helpers/teardown.ts';

const moduleUrl = new URL('subprocess.ts', import.meta.url).href;
// How ps marks a session leader in a process's state, on Linux and macOS
// alike. Only Linux's ps has a column for the session itself.
const SESSION_LEADER = 's';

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
	expect(outcome).toStrictEqual({
		kind: 'timed-out',
		timeoutMs: 200,
		stdout: 'out',
		stderr: '',
	});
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
	expect(outcome).toStrictEqual({
		kind: 'timed-out',
		timeoutMs: 200,
		stdout: 'out',
		stderr: '',
	});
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
	expect(outcome).toMatchObject({kind: 'output-too-large', stream: 'stdout'});
	expect(
		await runProcess(
			'/bin/sh',
			['-c', 'head -c 300000 /dev/zero >&2; sleep 5'],
			{maxOutputBytes: 1000},
		),
	).toMatchObject({kind: 'output-too-large', stream: 'stderr'});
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

test('input is written to the command, which may leave it unread', async () => {
	expect(await runProcess('cat', [], {input: 'héllo\n'})).toMatchObject({
		kind: 'exited',
		code: 0,
		stdout: 'héllo\n',
	});
	expect(
		await runProcess('/bin/sh', ['-c', 'exit 3'], {
			input: 'x'.repeat(3_000_000),
		}),
	).toMatchObject({kind: 'exited', code: 3});
	expect(await runProcess('cat', [])).toMatchObject({stdout: ''});
});

test('an aborted command reads as signaled, whether or not it had started', async () => {
	const marker = path.join(tempDir('pappardelle-subprocess-abort-'), 'ran');
	const aborted: ProcessOutcome = {
		kind: 'signaled',
		signal: 'SIGTERM',
		stdout: '',
		stderr: '',
	};
	expect(
		await runProcess('touch', [marker], {signal: AbortSignal.abort()}),
	).toStrictEqual(aborted);
	expect(fs.existsSync(marker)).toBe(false);

	const controller = new AbortController();
	const started = performance.now();
	const running = runProcess('sleep', ['30'], {signal: controller.signal});
	controller.abort();
	expect(await running).toStrictEqual(aborted);
	expect(performance.now() - started).toBeLessThan(5000);
});

test('a detached command that times out or is aborted takes what it started with it, even what ignores SIGTERM', async () => {
	for (const stop of ['timeout', 'abort'] as const) {
		const pidFile = path.join(
			tempDir('pappardelle-subprocess-group-'),
			'grandchild',
		);
		const abort = new AbortController();
		const outcome = runProcess(
			'sh',
			[
				'-c',
				`sh -c 'trap "" TERM; echo $$ > ${pidFile}; while :; do sleep 0.1; done' & wait`,
			],
			{
				detached: true,
				...(stop === 'timeout' ? {timeoutMs: 300} : {signal: abort.signal}),
			},
		);
		await until(
			() =>
				fs.existsSync(pidFile) &&
				fs.readFileSync(pidFile, 'utf8').trim() !== '',
			{
				what: 'the grandchild pid',
			},
		);
		const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim());
		teardown(async () => stopPids([grandchild], 0));
		if (stop === 'abort') abort.abort();
		const ended = await outcome;
		expect(ended.kind).toBe(stop === 'timeout' ? 'timed-out' : 'signaled');
		await until(() => !isPidAlive(grandchild), {what: 'the grandchild to end'});
	}
});

/** Starts `script` in a bun of its own, with `runTiedProcess` in scope. */
function startTying(script: string) {
	const child = spawn(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import {runTiedProcess} from ${JSON.stringify(moduleUrl)};\n${script}`,
		],
		{stdio: ['ignore', 'pipe', 'inherit']},
	);
	teardown(() => child.kill('SIGKILL'));
	const output = {stdout: ''};
	child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
		output.stdout += chunk;
	});
	return {child, output, closed: once(child, 'close')};
}

test('a process that dies of a signal ends its tied commands and what they started first, even what ignores SIGTERM', async () => {
	await Promise.all(
		(['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map(async signal => {
			const dir = tempDir('pappardelle-subprocess-tied-');
			const stubborn = executable(
				dir,
				'stubborn',
				`trap "" TERM; echo $$ > "$1.new"; mv "$1.new" "$1"; while :; do sleep 0.1; done`,
			);
			const wrapper = executable(dir, 'wrapper', `'${stubborn}' "$1" & wait`);
			const pidFiles = ['a', 'b'].map(name => path.join(dir, name));
			const {child, output, closed} = startTying(
				`await Promise.any(${JSON.stringify(pidFiles)}.map(async file => runTiedProcess(${JSON.stringify(wrapper)}, [file])));
console.log('returned');`,
			);
			await until(() => pidFiles.every(file => fs.existsSync(file)), {
				what: 'the pids of what the commands started',
			});
			const pids = pidFiles.map(file => Number(fs.readFileSync(file, 'utf8')));
			teardown(async () => stopPids(pids, 0));
			child.kill(signal);
			// An impatient second one must not kill it before it has ended them.
			await Bun.sleep(200);
			child.kill(signal);
			expect(await closed).toStrictEqual([null, signal]);
			await until(() => !pids.some(pid => isPidAlive(pid)), {
				what: 'what the commands started to end',
			});
			expect(output.stdout).toBe('');
		}),
	);
});

test('a process that handles the signal itself keeps its tied commands', async () => {
	const {child, output, closed} = startTying(`
process.on('SIGTERM', () => console.log('handled'));
const running = runTiedProcess('sh', ['-c', 'sleep 0.5; echo kept']);
console.log('ready');
const outcome = await running;
console.log(outcome.kind, outcome.stdout.trim());`);
	await until(() => output.stdout.includes('ready'), {what: 'the process'});
	child.kill('SIGTERM');
	expect(await closed).toStrictEqual([0, null]);
	expect(output.stdout).toBe('ready\nhandled\nexited kept\n');
});

test('a tied command is stopped at its limit with what it started', async () => {
	const {kind} = await runTiedProcess('sh', ['-c', 'sleep 60 & wait'], {
		timeoutMs: 200,
	});
	expect(kind).toBe('timed-out');
});

test('a tied command leaves no signal listener behind', async () => {
	const listeners = () => process.listenerCount('SIGTERM');
	const before = listeners();
	const running = Promise.all([
		runTiedProcess('sleep', ['0.1']),
		runTiedProcess('true', []),
	]);
	expect(listeners()).toBe(before + 1);
	await running;
	expect(listeners()).toBe(before);
});

test('a detached command leads a session of its own', async () => {
	const leads = async (detached: boolean) => {
		const result = await runProcess('/bin/sh', ['-c', 'ps -o stat= -p $$'], {
			detached,
		});
		if (result.kind !== 'exited') throw new Error(result.kind);
		return result.stdout.includes(SESSION_LEADER);
	};

	expect(await leads(true)).toBe(true);
	expect(await leads(false)).toBe(false);
});

test('ignored output is not waited for, however much there is and whoever holds it', async () => {
	const dir = tempDir('pappardelle-subprocess-ignore-');
	const pidFile = path.join(dir, 'pid');
	const started = performance.now();
	expect(
		await runProcess(
			'/bin/sh',
			[
				'-c',
				'head -c 3000000 /dev/zero; head -c 3000000 /dev/zero >&2; sleep 5 & echo $! > "$1"',
				'sh',
				pidFile,
			],
			{output: 'ignore'},
		),
	).toStrictEqual({kind: 'exited', code: 0, stdout: '', stderr: ''});
	expect(performance.now() - started).toBeLessThan(3000);
	const left = Number(fs.readFileSync(pidFile, 'utf8'));
	expect(() => process.kill(left, 0)).not.toThrow();
	process.kill(left, 'SIGKILL');
});

test('discarded output is read and dropped, so the command is never held up by it', async () => {
	expect(
		await runProcess(
			'/bin/sh',
			['-c', 'head -c 3000000 /dev/zero; head -c 3000000 /dev/zero >&2'],
			{output: 'discard'},
		),
	).toStrictEqual({kind: 'exited', code: 0, stdout: '', stderr: ''});
});

test('readProcess resolves the stdout of exit 0 and throws how anything else ended', async () => {
	expect(
		await readProcess('/bin/sh', ['-c', 'printf out; printf err >&2']),
	).toBe('out');

	const refused = await rejectionOf(
		readProcess('/bin/sh', [
			'-c',
			'printf out; printf "no such thing\n" >&2; exit 2',
		]),
		ProcessError,
	);
	expect(refused.name).toBe('Error');
	expect(refused.outcome).toStrictEqual({
		kind: 'exited',
		code: 2,
		stdout: 'out',
		stderr: 'no such thing\n',
	});

	const missing = await rejectionOf(
		readProcess('pappardelle-no-such-command', []),
		ProcessError,
	);
	expect(missing.outcome).toStrictEqual({kind: 'not-found'});

	const slow = await rejectionOf(
		readProcess('sleep', ['30'], {timeoutMs: 50}),
		ProcessError,
	);
	expect(slow.outcome.kind).toBe('timed-out');
});

// The rail's error list and the CLI print these, so the wording is pinned.
test('a failed command is worded as Bun words it, and a timeout says how long it was given', async () => {
	const output = {stdout: '', stderr: ''};
	expect(commandFailedMessage('bd', ['list'], {kind: 'not-found'})).toBe(
		'Executable not found in $PATH: "bd"',
	);
	expect(
		commandFailedMessage('/opt/bin/idow', ['STA-1'], {kind: 'not-found'}),
	).toBe("ENOENT: no such file or directory, posix_spawn '/opt/bin/idow'");
	expect(
		commandFailedMessage('gh', ['pr', 'view'], {
			kind: 'exited',
			code: 1,
			stdout: 'ignored',
			stderr: 'no pull requests found\n',
		}),
	).toBe('Command failed: gh pr view\nno pull requests found\n');
	expect(
		commandFailedMessage('gh', ['pr', 'view'], {
			kind: 'exited',
			code: 1,
			...output,
		}),
	).toBe('Command failed: gh pr view');
	expect(
		commandFailedMessage('bd', ['show', '--id=QA-1', '--json'], {
			kind: 'timed-out',
			timeoutMs: 10_000,
			...output,
		}),
	).toBe('bd show --id=QA-1 --json timed out after 10 s');
	expect(
		commandFailedMessage('tmux', ['wait-for', 'x'], {
			kind: 'signaled',
			signal: 'SIGTERM',
			...output,
		}),
	).toBe('Command failed: tmux wait-for x');
	expect(
		commandFailedMessage('gh', [], {
			kind: 'output-too-large',
			stream: 'stderr',
			...output,
		}),
	).toBe('stderr maxBuffer length exceeded');

	const dir = tempDir('pappardelle-subprocess-wording-');
	const gone = await rejectionOf(
		readProcess('true', [], {cwd: path.join(dir, 'gone')}),
	);
	expect(gone.message).toBe(
		"ENOENT: no such file or directory, posix_spawn 'true'",
	);
	const unknown = await rejectionOf(
		readProcess('pappardelle-no-such-command', []),
	);
	expect(unknown.message).toBe(
		'Executable not found in $PATH: "pappardelle-no-such-command"',
	);
	const missing = await rejectionOf(readProcess(path.join(dir, 'missing'), []));
	expect(missing.message).toBe(
		`ENOENT: no such file or directory, posix_spawn '${path.join(dir, 'missing')}'`,
	);
});

test('a started process hands back its streams, and one that could not start says why', async () => {
	const started = startProcess('/bin/sh', ['-c', 'cat; printf é'], {
		stdin: 'pipe',
		stdout: 'pipe',
	});
	if (started.kind !== 'started') throw new Error(started.kind);
	started.process.stdin.write('in ');
	await started.process.stdin.end();
	let read = '';
	for await (const chunk of textChunks(started.process.stdout)) read += chunk;
	expect(read).toBe('in é');
	expect(await started.process.exited).toBe(0);

	expect(startProcess('pappardelle-no-such-command', [])).toStrictEqual({
		kind: 'not-found',
	});
	const dir = tempDir('pappardelle-subprocess-started-');
	expect(startProcess('true', [], {cwd: path.join(dir, 'gone')}).kind).toBe(
		'spawn-failed',
	);
});

test('a started process writes to a descriptor it is handed', async () => {
	const file = path.join(tempDir('pappardelle-subprocess-fd-'), 'out');
	const fd = fs.openSync(file, 'w');
	try {
		const started = startProcess('/bin/sh', ['-c', 'printf out'], {
			stdout: fd,
		});
		if (started.kind !== 'started') throw new Error(started.kind);
		expect(await started.process.exited).toBe(0);
	} finally {
		fs.closeSync(fd);
	}

	expect(fs.readFileSync(file, 'utf8')).toBe('out');
});

test('a started process can run in a pseudo-terminal', async () => {
	let read = '';
	const decoder = new TextDecoder();
	const started = startProcess(
		'/bin/sh',
		['-c', 'test -t 0 && test -t 1 && test -t 2 && printf tty'],
		{
			terminal: {
				data(_terminal, data) {
					read += decoder.decode(data, {stream: true});
				},
			},
		},
	);
	if (started.kind !== 'started') throw new Error(started.kind);
	expect(await started.process.exited).toBe(0);
	await until(() => read === 'tty', {what: 'the terminal output'});
	started.process.terminal?.close();
});

test('a started bun hands what it sends to the ipc callback', async () => {
	const received: unknown[] = [];
	const started = startProcess(
		process.execPath,
		['-e', "process.send({hello: 'parent'}); process.disconnect();"],
		{
			ipc(message) {
				received.push(message);
			},
		},
	);
	if (started.kind !== 'started') throw new Error(started.kind);
	await until(() => received.length > 0, {what: 'the message'});
	expect(received).toStrictEqual([{hello: 'parent'}]);
	expect(await started.process.exited).toBe(0);
});

test('a character split between two writes is read whole', async () => {
	const started = startProcess(
		'/bin/sh',
		['-c', String.raw`printf '\303'; sleep 0.2; printf '\251'`],
		{stdout: 'pipe'},
	);
	if (started.kind !== 'started') throw new Error(started.kind);
	const chunks: string[] = [];
	for await (const chunk of textChunks(started.process.stdout))
		chunks.push(chunk);
	expect(chunks.join('')).toBe('é');
});

test("a write to a child's stdin reaches it", async () => {
	const reader = startProcess('/bin/sh', ['-c', 'head -n 1'], {
		stdin: 'pipe',
		stdout: 'pipe',
	});
	if (reader.kind !== 'started') throw new Error(reader.kind);
	expect(await writeStdin(reader.process.stdin, 'line\n')).toEqual({
		kind: 'written',
	});
	let read = '';
	for await (const chunk of textChunks(reader.process.stdout)) read += chunk;
	expect(read).toBe('line\n');
});

test('a write to a child that closed its stdin says so', async () => {
	const marker = path.join(tempDir('pappardelle-subprocess-stdin-'), 'closed');
	const closer = startProcess(
		'/bin/sh',
		['-c', 'exec 0<&-; : > "$1"; exec sleep 30', 'sh', marker],
		{stdin: 'pipe'},
	);
	if (closer.kind !== 'started') throw new Error(closer.kind);
	teardown(() => closer.process.kill());
	await until(() => fs.existsSync(marker), {what: 'the child to close stdin'});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on('unhandledRejection', onUnhandled);
	try {
		const {stdin} = closer.process;
		const writes = await Promise.all([
			writeStdin(stdin, 'a\n'),
			writeStdin(stdin, 'b\n'),
			// More than a pipe holds, which Bun leaves queued.
			writeStdin(stdin, 'x'.repeat(1_048_576)),
		]);
		expect(writes.map(written => written.kind)).toEqual([
			'closed',
			'closed',
			'closed',
		]);
		await Bun.sleep(20);
		expect(unhandled).toEqual([]);
	} finally {
		process.off('unhandledRejection', onUnhandled);
	}
});

test('a stream that fails is one failure, the one its reader is given', async () => {
	let pulls = 0;
	const failing = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('a'));
			else controller.error(new Error('read broke'));
		},
	});
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on('unhandledRejection', onUnhandled);
	try {
		const read = (async () => {
			for await (const _ of textChunks(failing));
		})();
		const failure = await rejectionOf(read, Error);
		expect(failure.message).toBe('read broke');
		await Bun.sleep(20);
		expect(unhandled).toEqual([]);
	} finally {
		process.off('unhandledRejection', onUnhandled);
	}
});

test('a detached start outlives the process that made it, with the environment as it is now', async () => {
	const marker = path.join(tempDir('pappardelle-subprocess-detached-'), 'ran');
	const result = inFreshProcess(
		`import {startDetached} from ${JSON.stringify(moduleUrl)};
process.env.SET_LATER = 'set';
const started = startDetached('/bin/sh', ['-c', 'sleep 0.3; echo "$SET_LATER" $(ps -o stat= -p $$) > "$1"', 'sh', ${JSON.stringify(marker)}]);
console.log(started.kind);`,
	);
	expect(result.stdout.trim()).toBe('started');
	expect(fs.existsSync(marker)).toBe(false);
	await until(() => fs.existsSync(marker), {what: 'the detached command'});
	const [fromEnv, state] = fs.readFileSync(marker, 'utf8').trim().split(/\s+/);
	expect(fromEnv).toBe('set');
	expect(state).toContain(SESSION_LEADER);

	expect(startDetached('pappardelle-no-such-command', [])).toStrictEqual({
		kind: 'not-found',
	});
});

test('a blocking command gets the environment as it is now, and is found on the PATH as it is now', () => {
	const dir = tempDir('pappardelle-subprocess-sync-env-');
	executable(
		dir,
		'only-on-the-new-path',
		'printf "%s|%s" "$SET_LATER" "$STARTED_WITH"',
	);
	const result = inFreshProcess(
		`import {runProcessSync} from ${JSON.stringify(moduleUrl)};
process.env.SET_LATER = 'set';
delete process.env.STARTED_WITH;
process.env.PATH = ${JSON.stringify(dir)} + ':' + process.env.PATH;
console.log(JSON.stringify(runProcessSync('only-on-the-new-path', [])));`,
		{STARTED_WITH: 'set'},
	);
	expect(JSON.parse(result.stdout)).toStrictEqual({
		kind: 'exited',
		code: 0,
		stdout: 'set|',
		stderr: '',
	});
});

test('a blocking command reports the same outcomes as one that is awaited', () => {
	expect(
		runProcessSync('/bin/sh', ['-c', 'printf out; printf err >&2; exit 3']),
	).toStrictEqual({kind: 'exited', code: 3, stdout: 'out', stderr: 'err'});
	expect(
		runProcessSync('/bin/sh', ['-c', 'printf "%s" "$GIVEN"; pwd'], {
			env: {GIVEN: 'set'},
			cwd: '/',
		}),
	).toMatchObject({kind: 'exited', code: 0, stdout: 'set/\n'});
	expect(
		runProcessSync('/bin/sh', ['-c', 'printf out; kill -KILL $$']),
	).toStrictEqual({
		kind: 'signaled',
		signal: 'SIGKILL',
		stdout: 'out',
		stderr: '',
	});
	expect(runProcessSync('cat', [], {input: 'héllo\n'})).toMatchObject({
		kind: 'exited',
		stdout: 'héllo\n',
	});
	expect(runProcessSync('cat', [])).toMatchObject({kind: 'exited', stdout: ''});
	expect(
		runProcessSync('/bin/sh', ['-c', 'printf out; printf err >&2'], {
			output: 'ignore',
		}),
	).toStrictEqual({kind: 'exited', code: 0, stdout: '', stderr: ''});

	const started = performance.now();
	expect(
		runProcessSync('/bin/sh', ['-c', 'printf out; sleep 30'], {timeoutMs: 200}),
	).toStrictEqual({
		kind: 'timed-out',
		timeoutMs: 200,
		stdout: 'out',
		stderr: '',
	});
	expect(performance.now() - started).toBeLessThan(5000);

	expect(runProcessSync('pappardelle-no-such-command', [])).toStrictEqual({
		kind: 'not-found',
	});
	const dir = tempDir('pappardelle-subprocess-sync-start-');
	expect(runProcessSync('true', [], {cwd: path.join(dir, 'gone')}).kind).toBe(
		'spawn-failed',
	);
});

test('a blocking command can be handed what this process reads and writes', () => {
	const result = spawnSync(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import {runProcessSync} from ${JSON.stringify(moduleUrl)};
const result = runProcessSync('/bin/sh', ['-c', 'cat; printf err >&2'], {stdin: 'inherit', output: 'inherit'});
console.log(JSON.stringify(result));`,
		],
		{encoding: 'utf8', input: 'typed\n'},
	);
	expect(result.stdout).toBe(
		`typed\n${JSON.stringify({kind: 'exited', code: 0, stdout: '', stderr: ''})}\n`,
	);
	expect(result.stderr).toBe('err');
});

const SOURCE_DIR = import.meta.dir;
const sourceFiles = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(SOURCE_DIR)]
	.filter(file => !/\.test\.tsx?$/.test(file))
	.sort();
const sourceOf = (file: string) =>
	fs.readFileSync(path.join(SOURCE_DIR, file), 'utf8');

// A blocking child process stops the rail drawing and taking keys for as long
// as it runs, so one is allowed only where nothing is drawn or the child has
// the terminal. A new one belongs here with its reason, or on runProcess.
const BLOCKING_CALLS: Record<string, number> = {
	// Hands the terminal to the herdr client and waits for it.
	'herdr/launch.ts': 1,
	// `pappardelle mcp install`: a verb that prints and exits.
	'mcp-install.ts': 1,
	// `pappardelle plugin install`: a verb that prints and exits.
	'plugin-install.ts': 2,
	// The pane monitor's process, which draws nothing, and a proxy hanging up
	// its program, whose first signal must go out before the proxy exits.
	'process-tree.ts': 1,
	// A proxy's tty must be raw before its program starts and sane before it exits.
	'pty.ts': 1,
	// Also the pane monitor's process, which draws nothing.
	'resume-monitor.ts': 1,
	// The approval policy of the supervise verbs.
	// git rev-parse for the checkout, read once by each entry point before any
	// verb or the renderer starts.
	'space-target.ts': 1,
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
	const imports = /^import\b[^;]*;$/gm;
	const blocking = /\brunProcessSync\b/g;
	const mentions = (source: string) =>
		source.replaceAll(imports, '').match(blocking)?.length ?? 0;
	expect(
		mentions(
			"import {\n\trunProcessSync,\n} from './subprocess.ts';\nconst run = runProcessSync;\nrunProcessSync('tmux', []);",
		),
	).toBe(2);
	const found = Object.fromEntries(
		sourceFiles
			.filter(file => file !== 'subprocess.ts')
			.map(file => [file, mentions(sourceOf(file))] as const)
			.filter(([, count]) => count > 0),
	);
	expect(found).toStrictEqual(BLOCKING_CALLS);
});
