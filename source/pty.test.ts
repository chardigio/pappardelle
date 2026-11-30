import {Buffer} from 'node:buffer';
import {
	closeSync,
	createReadStream,
	readdirSync,
	rmSync,
	writeSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect, afterAll} from 'bun:test';
import {
	exitStatus,
	openPty,
	resizePty,
	spawnOnPty,
	windowSize,
	type Pty,
} from './pty.ts';

// The compiled shim and Bun's compiler workspace are kept for the next run.
afterAll(() => {
	for (const name of readdirSync(tmpdir()))
		if (name.startsWith('pappardelle-pty-') || name.startsWith('bun-cc-'))
			rmSync(path.join(tmpdir(), name), {recursive: true, force: true});
});

const size = {rows: 40, cols: 120, xPixels: 1680, yPixels: 1280};

async function run(pty: Pty, argv: string[], input?: string) {
	let output = '';
	const reader = createReadStream('', {fd: pty.master, autoClose: false});
	reader.on('data', chunk => {
		output += Buffer.from(chunk).toString();
	});
	reader.on('error', () => undefined);
	const pid = spawnOnPty(pty, argv);
	if (input !== undefined) {
		await delay(300);
		writeSync(pty.master, input);
	}

	let status: number | undefined;
	for (let attempt = 0; attempt < 100 && status === undefined; attempt++) {
		await delay(50);
		status = exitStatus(pid);
	}

	await delay(100);
	reader.destroy();
	closeSync(pty.master);
	closeSync(pty.slave);
	return {output, status};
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

test("the pty is the program's controlling terminal, so Ctrl-C interrupts it", async () => {
	const {status} = await run(
		openPty(size),
		['/bin/sh', '-c', 'trap "exit 42" INT; sleep 10 & wait'],
		'\u0003',
	);
	expect(status).toBe(42);
});
