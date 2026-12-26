import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {closeSync, createReadStream, openSync, writeSync} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until, untilValue} from '../test/helpers/wait.ts';
import {
	exitStatus,
	loadPty,
	openPty,
	PtyProcess,
	resizePty,
	spawnOnPty,
	windowSize,
	type Pty,
} from './pty.ts';

await loadPty();

const size = {rows: 40, cols: 120, xPixels: 1680, yPixels: 1280};

async function run(pty: Pty, argv: string[], input?: string) {
	let output = '';
	// The reader owns the master: Bun closes it on destroy whatever autoClose
	// says, and closing it again could close a descriptor opened since.
	const reader = createReadStream('', {fd: pty.master});
	reader.on('data', chunk => {
		output += Buffer.from(chunk).toString();
	});
	reader.on('error', () => undefined);
	try {
		const pid = spawnOnPty(pty, argv);
		if (input !== undefined) {
			await delay(300);
			writeSync(pty.master, input);
		}

		const status = await untilValue(
			() => exitStatus(pid),
			value => value !== undefined,
			{what: 'the program to exit', frame: () => output, intervalMs: 50},
		);
		await delay(100);
		return {output, status};
	} finally {
		reader.destroy();
		closeSync(pty.slave);
	}
}

test('a pty carries the pixel size it was opened with, and a resize', () => {
	const pty = openPty(size);
	expect(windowSize(pty.slave)).toStrictEqual(size);
	const smaller = {rows: 20, cols: 80, xPixels: 1120, yPixels: 640};
	resizePty(pty, smaller);
	expect(windowSize(pty.slave)).toStrictEqual(smaller);
	closeSync(pty.master);
	closeSync(pty.slave);
});

test('a program on the pty sees its size and reports its exit status', async () => {
	const {output, status} = await run(openPty(size), [
		'/bin/sh',
		'-c',
		'stty size; exit 3',
	]);
	expect(output).toContain('40 120');
	expect(status).toBe(3);
});

// Bun ignores SIGPIPE in a process it runs on its own, but not under the
// test runner, so the program starts from a bun of its own.
test('a program on the pty dies of a broken pipe, as in any terminal', () => {
	const script = `
		import {loadPty, PtyProcess} from ${JSON.stringify(new URL('pty.ts', import.meta.url).pathname)};
		await loadPty();
		let output = '';
		new PtyProcess(['/bin/sh', '-c', 'yes | head -1 >/dev/null; echo done; sleep 1'], {rows: 24, cols: 80, xPixels: 0, yPixels: 0}, bytes => {
			output += bytes.toString();
			if (output.includes('done')) { process.stdout.write(output); process.exit(0); }
		});
	`;
	const {stdout} = spawnSync(process.execPath, ['-e', script], {
		encoding: 'utf8',
		timeout: 10_000,
	});
	expect(stdout).toContain('done');
	expect(stdout).not.toContain('Broken pipe');
});

// A program in raw mode that isn't reading leaves its input to fill up; in
// cooked mode the pty drops what doesn't fit instead.
test("input a program isn't reading doesn't stop its output being read", () => {
	const script = `
		import {loadPty, PtyProcess} from ${JSON.stringify(new URL('pty.ts', import.meta.url).pathname)};
		await loadPty();
		let read = 0;
		let written = false;
		const program = new PtyProcess(['/bin/sh', '-c', 'stty raw -echo; yes'], {rows: 24, cols: 80, xPixels: 0, yPixels: 0}, bytes => {
			read += bytes.length;
			// yes writing means the pty is already raw.
			if (written) return;
			written = true;
			program.write('x'.repeat(200_000));
			const before = read;
			setTimeout(() => { process.stdout.write(String(read - before)); program.kill('SIGKILL'); process.exit(0); }, 300);
		});
	`;
	const {stdout} = spawnSync(process.execPath, ['-e', script], {
		encoding: 'utf8',
		timeout: 10_000,
		killSignal: 'SIGKILL',
	});
	expect(Number(stdout)).toBeGreaterThan(0);
});

/**
 * Starts a program in raw mode, so its output comes as it wrote it, and ends
 * it with the block it is used in: two open at once hang on 2 CPUs.
 */
function start(
	script: string,
	onData: (bytes: Buffer) => Promise<void> | void,
) {
	const program = new PtyProcess(
		['/bin/sh', '-c', `stty raw -echo; ${script}`],
		size,
		onData,
	);
	return Object.assign(program, {
		async [Symbol.asyncDispose]() {
			await program.kill('SIGKILL');
			await program.close();
		},
	});
}

test('a program that exits leaves none of its output behind, however slowly it is taken', async () => {
	let output = '';
	const take = (bytes: Buffer) => {
		output += bytes.toString();
	};

	// A write to a terminal blocks this process, one to a pipe is waited for.
	const terminals: Array<(bytes: Buffer) => Promise<void> | void> = [
		bytes => {
			Bun.sleepSync(60);
			take(bytes);
		},
		async bytes => {
			await delay(60);
			take(bytes);
		},
	];
	for (const terminal of terminals) {
		output = '';
		await using program = start(
			"head -c 60000 /dev/zero | tr '\\0' x; printf END; exit 3",
			terminal,
		);
		expect(await program.exited).toBe(3);
		expect(output).toHaveLength(60_003);
		expect(output.endsWith('END')).toBe(true);
	}
});

/**
 * Keeps every thread that reads files busy until the function it returns is
 * called, as a loaded machine does to a read that gets no turn.
 */
function blockFileThreads(): () => Promise<void> {
	const fifo = path.join(tempDir('pty-fifo-'), 'fifo');
	spawnSync('mkfifo', [fifo]);
	// Opening a fifo to read waits for something to open it to write.
	const opens = Array.from(
		{length: 2 * navigator.hardwareConcurrency},
		async () => open(fifo, 'r'),
	);
	return async () => {
		const writer = openSync(fifo, 'r+');
		for (const reader of await Promise.all(opens)) await reader.close();
		closeSync(writer);
	};
}

test('output still in the pty when a program exits is read, however late the reads get their turn', async () => {
	for (const leftRunning of ['', 'sleep 30 & ']) {
		let read = 0;
		const gone = Promise.withResolvers<void>();
		await using program = start(
			`${leftRunning}head -c 90000 /dev/zero; exit 3`,
			async bytes => {
				read += bytes.length;
				// Held, the stream reads on up to 64 KiB. The rest stays in the
				// pty, which on Linux has room for it, so the program exits.
				return gone.promise;
			},
		);
		const readAtExit = program.exited.then(() => read);
		await until(() => read > 0);
		await delay(300);
		const unblock = blockFileThreads();
		gone.resolve();
		await delay(300);
		await unblock();
		expect(await readAtExit).toBe(90_000);
	}
});

test('something left running in the background does not hold up the exit', async () => {
	for (const background of [
		'while :; do echo tick; sleep 0.02; done',
		'exec yes',
	]) {
		await using program = start(
			`(${background}) & sleep 0.3; exit 3`,
			async () => delay(5),
		);
		const startedAt = performance.now();
		expect(await program.exited).toBe(3);
		expect(performance.now() - startedAt).toBeLessThan(5000);
	}
});

test('no more output is read while what was read is still being taken', async () => {
	let read = 0;
	const taken = Promise.withResolvers<void>();
	await using _program = start('exec yes', async bytes => {
		read += bytes.length;
		return taken.promise;
	});
	await until(() => read > 0);
	const first = read;
	await delay(300);
	expect(read).toBe(first);
	taken.resolve();
	await until(() => read > first + 1_000_000);
});

test("the pty is the program's controlling terminal, so Ctrl-C interrupts it", async () => {
	const {status} = await run(
		openPty(size),
		['/bin/sh', '-c', 'trap "exit 42" INT; sleep 10 & wait'],
		'\u0003',
	);
	expect(status).toBe(42);
});

test('a hangup reaches every process of the program, an interactive shell in a job of its own included', async () => {
	const marker = `pty-loop-${process.pid}`;
	const loops = () =>
		spawnSync('pgrep', ['-f', marker], {encoding: 'utf8'}).stdout.trim();
	// The launch shell starts an interactive bash, which puts itself and its
	// loop in process groups of their own, as a companion pane's launch does.
	const program = new PtyProcess(
		[
			'/bin/sh',
			'-c',
			`bash -ic 'while true; do sleep 1; done # ${marker}'; exit 0`,
		],
		size,
		() => undefined,
	);
	await until(() => loops() !== '', {
		what: 'the loop to start',
		intervalMs: 50,
	});
	program.kill('SIGHUP');
	await program.exited;
	const left = await untilValue(loops, pids => pids === '', {
		what: 'the loop to end',
		intervalMs: 50,
	});
	expect(left).toBe('');
	await program.close();
});

// Bun keeps a variable deleted from process.env in the environment a
// program inherits, so the program starts from a bun of its own that has one.
test('a program on the pty gets the environment it is given, without what was deleted', () => {
	const script = `
		import {loadPty, PtyProcess} from ${JSON.stringify(new URL('pty.ts', import.meta.url).pathname)};
		await loadPty();
		delete process.env.PTY_TEST_SECRET;
		let output = '';
		new PtyProcess(['/bin/sh', '-c', 'echo "[\${PTY_TEST_SECRET-gone}] [$PTY_TEST_GIVEN]"; sleep 1'], {rows: 24, cols: 80, xPixels: 0, yPixels: 0}, bytes => {
			output += bytes.toString();
			if (output.includes(']\\n') || output.includes(']\\r')) { process.stdout.write(output); process.exit(0); }
		}, {...process.env, PTY_TEST_GIVEN: 'given'});
	`;
	const {stdout} = spawnSync(process.execPath, ['-e', script], {
		encoding: 'utf8',
		timeout: 10_000,
		env: {...process.env, PTY_TEST_SECRET: 'leaked'},
	});
	expect(stdout).toContain('[gone] [given]');
});

test('a program that exits with input it never read keeps nothing running', () => {
	const script = `
		import {loadPty, PtyProcess} from ${JSON.stringify(new URL('pty.ts', import.meta.url).pathname)};
		await loadPty();
		const raw = Promise.withResolvers();
		const program = new PtyProcess(['/bin/sh', '-c', 'stty raw -echo; echo raw; sleep 0.5; exit 7'], {rows: 24, cols: 80, xPixels: 0, yPixels: 0}, () => raw.resolve());
		await raw.promise;
		for (let paste = 0; paste < 3; paste++) void program.write('x'.repeat(200_000));
		const status = await program.exited;
		await program.close();
		process.exitCode = status;
	`;
	const {status} = spawnSync(process.execPath, ['-e', script], {
		timeout: 10_000,
		killSignal: 'SIGKILL',
	});
	expect(status).toBe(7);
});

test('a program that exits with its output stopped by Ctrl-S keeps nothing running', () => {
	const script = `
		import {loadPty, PtyProcess} from ${JSON.stringify(new URL('pty.ts', import.meta.url).pathname)};
		await loadPty();
		const ready = Promise.withResolvers();
		const program = new PtyProcess(['/bin/sh', '-c', 'stty -echo; echo ready; read _; exit 7'], {rows: 24, cols: 80, xPixels: 0, yPixels: 0}, () => ready.resolve());
		await ready.promise;
		await program.write('\\x13');
		await program.write('\\n');
		const status = await program.exited;
		await program.close();
		process.exitCode = status;
	`;
	const {status} = spawnSync(process.execPath, ['-e', script], {
		timeout: 10_000,
		killSignal: 'SIGKILL',
	});
	expect(status).toBe(7);
});

test('a closed program that outlived its hangup keeps nothing running', () => {
	// sleep ignores the hangup, as a shell that survives its own does, and
	// keeps the program's side of the pty open.
	const script = `
		import {loadPty, PtyProcess} from ${JSON.stringify(new URL('pty.ts', import.meta.url).pathname)};
		await loadPty();
		const program = new PtyProcess(['/bin/sh', '-c', "trap '' HUP; exec sleep 30"], {rows: 24, cols: 80, xPixels: 0, yPixels: 0}, () => undefined);
		console.log(program.pid);
		await Bun.sleep(200);
		await program.close();
		process.exitCode = 7;
	`;
	const result = spawnSync(process.execPath, ['-e', script], {
		encoding: 'utf8',
		timeout: 10_000,
	});
	const pid = Number(result.stdout.trim());
	if (pid > 0) process.kill(pid, 'SIGKILL');
	expect(result.status).toBe(7);
});
