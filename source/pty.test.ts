import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {closeSync, createReadStream, writeSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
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
