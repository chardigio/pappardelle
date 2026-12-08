import {Buffer} from 'node:buffer';
import {execFileSync, spawnSync} from 'node:child_process';
import {
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect, beforeEach} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {
	createLogSink,
	type LogEntry,
	createLogger,
	pruneExpiredErrors,
	getRecentErrors,
	clearRecentErrors,
	subscribeToErrors,
	makeStderrInterceptor,
	makeConsoleError,
	setStderrTerminalPassthrough,
	getStderrTerminalPassthrough,
} from './logger.ts';

const log = createLogger('test');

beforeEach(() => {
	clearRecentErrors();
});

test('recent errors drop the color codes of script output', () => {
	log.error(
		'Failed: \u001B[0;36mSelect a project profile:\u001B[0m',
		new Error('\u001B[31mexit 1\u001B[0m'),
	);
	const [entry] = getRecentErrors();
	expect(entry?.message).toBe('Failed: Select a project profile:');
	expect(entry?.error).toBe('exit 1');
});

// ============================================================================
// Pruning Tests
// ============================================================================

test('pruneExpiredErrors removes all errors when time passes', () => {
	log.error('transient failure');
	log.error('another failure');
	expect(getRecentErrors().length).toBe(2);

	// Simulate 6 minutes passing
	pruneExpiredErrors(Date.now() + 6 * 60 * 1000);
	expect(getRecentErrors().length).toBe(0);
});

test('pruneExpiredErrors keeps errors younger than 5 minutes', () => {
	log.error('recent error 1');
	log.error('recent error 2');
	log.error('recent error 3');

	// Simulate only 3 minutes passing — all still fresh
	pruneExpiredErrors(Date.now() + 3 * 60 * 1000);
	expect(getRecentErrors().length).toBe(3);
});

test('pruneExpiredErrors is a no-op on empty buffer', () => {
	pruneExpiredErrors(Date.now() + 10 * 60 * 1000);
	expect(getRecentErrors().length).toBe(0);
});

test('pruneExpiredErrors notifies listeners when errors are removed', () => {
	let notifiedCount = 0;
	const unsubscribe = subscribeToErrors(() => {
		notifiedCount++;
	});

	const baseline = notifiedCount; // subscription fires immediately

	log.error('will be pruned');
	expect(notifiedCount).toBe(baseline + 1);

	pruneExpiredErrors(Date.now() + 6 * 60 * 1000);
	expect(notifiedCount).toBe(baseline + 2); // notified on prune
	expect(getRecentErrors().length).toBe(0);

	unsubscribe();
});

test('pruneExpiredErrors does not notify if nothing was pruned', () => {
	let notifyCount = 0;
	const unsubscribe = subscribeToErrors(() => {
		notifyCount++;
	});

	const baseline = notifyCount;

	log.error('fresh error');
	// Only 3 minutes — nothing to prune
	pruneExpiredErrors(Date.now() + 3 * 60 * 1000);

	// Notified once for the add, but not for the no-op prune
	expect(notifyCount).toBe(baseline + 1);

	unsubscribe();
});

test('pruneExpiredErrors prunes at exactly 5 minutes', () => {
	log.error('boundary error');

	// Exactly 5 minutes later — should be pruned (cutoff uses <=)
	pruneExpiredErrors(Date.now() + 5 * 60 * 1000);
	expect(getRecentErrors().length).toBe(0);
});

// ============================================================================
// stderr interceptor / terminal passthrough (STA-1496)
//
// While the TUI owns the alternate screen, stray stderr bytes (e.g. a failing
// `gh`/`git` subprocess whose stderr we inherit) must NOT reach the terminal —
// they land mid-frame inside the renderer's output and shift it down a row,
// leaving a ghost (a duplicated top status-header line was the reported symptom).
// They must still be logged. These tests pin both halves of that contract.
// ============================================================================

type Captured = {written: string[]; logged: string[]};

function buildInterceptor(passthrough: () => boolean): {
	interceptor: ReturnType<typeof makeStderrInterceptor>;
	captured: Captured;
} {
	const captured: Captured = {written: [], logged: []};
	const interceptor = makeStderrInterceptor(
		(chunk: Uint8Array | string) => {
			captured.written.push(
				typeof chunk === 'string'
					? chunk
					: Buffer.from(chunk).toString('utf-8'),
			);
			return true;
		},
		text => captured.logged.push(text),
		passthrough,
	);
	return {interceptor, captured};
}

test('stderr interceptor forwards to the terminal when passthrough is enabled', () => {
	const {interceptor, captured} = buildInterceptor(() => true);
	const result = interceptor('boom\n');
	expect(result).toBe(true);
	expect(captured.written).toStrictEqual(['boom\n']); // reached the terminal
	expect(captured.logged).toStrictEqual(['boom']); // and the log file
});

test('stderr interceptor suppresses the terminal write while the TUI is active', () => {
	const {interceptor, captured} = buildInterceptor(() => false);
	const result = interceptor('no git remotes found\n');
	expect(result).toBe(true); // honors the stream contract
	expect(captured.written).toStrictEqual([]); // NOT forwarded → frame untouched
	expect(captured.logged).toStrictEqual(['no git remotes found']); // still logged
});

test('stderr interceptor invokes the completion callback even when suppressed', () => {
	const {interceptor} = buildInterceptor(() => false);
	let called = false;
	const result = interceptor('x\n', () => {
		called = true;
	});
	expect(result).toBe(true);
	expect(called).toBe(true); // awaiting writers must not hang
});

test('stderr interceptor treats the callback-as-second-arg form when suppressed', () => {
	const {interceptor, captured} = buildInterceptor(() => false);
	let called = false;
	// Node's signature allows write(chunk, cb) with no encoding.
	const result = interceptor('y\n', () => {
		called = true;
	});
	expect(result).toBe(true);
	expect(called).toBe(true);
	expect(captured.written).toStrictEqual([]);
});

test('stderr interceptor skips pure-ANSI noise (logs nothing, forwards nothing) while suppressed', () => {
	const {interceptor, captured} = buildInterceptor(() => false);
	// '\x1b[?25h' is a pure ANSI control sequence (ESC + CSI ?25h,
	// cursor-show). isStderrNoise() classifies it as noise, so it is
	// neither logged nor forwarded. (Written with the readable \x1b escape
	// rather than a raw control byte so it survives diffs/formatters.)
	interceptor('\u001b[?25h');
	expect(captured.logged).toStrictEqual([]);
	expect(captured.written).toStrictEqual([]);

	// Contrast: text that merely looks like a CSI tail but lacks the leading
	// ESC is NOT noise — it must still be logged (just never forwarded).
	interceptor('[?25h not an escape');
	expect(captured.logged).toStrictEqual(['[?25h not an escape']);
	expect(captured.written).toStrictEqual([]);
});

test('setStderrTerminalPassthrough toggles whether the interceptor forwards', () => {
	const initial = getStderrTerminalPassthrough();
	try {
		const captured: Captured = {written: [], logged: []};
		const interceptor = makeStderrInterceptor(
			(chunk: Uint8Array | string) => {
				captured.written.push(String(chunk));
				return true;
			},
			text => captured.logged.push(text),
			getStderrTerminalPassthrough,
		);

		setStderrTerminalPassthrough(false);
		expect(getStderrTerminalPassthrough()).toBe(false);
		interceptor('suppressed\n');

		setStderrTerminalPassthrough(true);
		expect(getStderrTerminalPassthrough()).toBe(true);
		interceptor('forwarded\n');

		expect(captured.written).toStrictEqual(['forwarded\n']);
	} finally {
		setStderrTerminalPassthrough(initial);
	}
});

test('stderr terminal passthrough defaults to enabled', () => {
	// Default must be "forward" so diagnostics print normally before the TUI
	// mounts and after it tears down; cli.tsx only disables it while the alt
	// screen is owned.
	expect(getStderrTerminalPassthrough()).toBe(true);
});

test('console.error reaches the log, except React reports of an error a boundary already caught', () => {
	const written: string[] = [];
	const consoleError = makeConsoleError(text => written.push(text));
	const failure = new Error('render failed');

	consoleError(failure, {componentStack: '\n    at Broken', errorBoundary: {}});
	expect(written).toStrictEqual([]);

	consoleError(
		'Warning: Each child in a list should have a unique "key" prop.',
	);
	consoleError(failure, {componentStack: '\n    at Broken'});
	expect(written.length).toBe(2);
	expect(written[0]!.includes('unique "key" prop')).toBe(true);
	expect(written[1]!.includes('render failed')).toBe(true);
});

// ============================================================================
// Log file sink
// ============================================================================

function makeLogDir(): string {
	return tempDir('pappardelle-logs-');
}

function entry(message: string, date = '2026-10-05'): LogEntry {
	return {
		timestamp: `${date}T12:00:00.000Z`,
		level: 'info',
		component: 'test',
		message,
	};
}

function readLogLines(dir: string, date = '2026-10-05'): string[] {
	return readFileSync(path.join(dir, `pappardelle-${date}.log`), 'utf8')
		.split('\n')
		.filter(Boolean);
}

function messages(lines: string[]): string[] {
	return lines.map(line => line.replace(/^.*?\[test\] /, ''));
}

test('log sink keeps the event loop free while a pipe it writes to is full', async () => {
	const dir = makeLogDir();
	// Once the kernel buffer of a FIFO nobody reads fills, a write to it has to
	// wait until the reader drains it.
	const fifo = path.join(dir, 'pappardelle-2026-10-05.log');
	execFileSync('mkfifo', [fifo]);
	// eslint-disable-next-line no-bitwise
	const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
	teardown(() => {
		closeSync(reader);
	});
	const sink = createLogSink({dir});
	const expected = Array.from(
		{length: 300},
		(_, i) => `line ${i} ${'x'.repeat(1000)}`,
	);

	for (const message of expected) sink.write(entry(message));
	let settled = false;
	const settling = sink.settle().then(() => {
		settled = true;
	});
	await delay(50);
	expect(settled).toBe(false);

	const chunks: Buffer[] = [];
	const chunk = Buffer.alloc(64 * 1024);
	const drain = () => {
		for (;;) {
			try {
				const n = readSync(reader, chunk);
				if (n === 0) return;
				chunks.push(Buffer.from(chunk.subarray(0, n)));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'EAGAIN') return;
				throw error;
			}
		}
	};

	const draining = setInterval(drain, 5);
	await settling;
	clearInterval(draining);
	drain();
	expect(
		messages(
			Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean),
		),
	).toStrictEqual(expected);
});

test('log sink keeps lines in order across batched writes', async () => {
	const dir = makeLogDir();
	const sink = createLogSink({dir});
	const expected = Array.from({length: 2000}, (_, i) => `line ${i}`);

	for (const message of expected) sink.write(entry(message));
	await sink.settle();

	expect(messages(readLogLines(dir))).toStrictEqual(expected);
});

test('log sink drops lines past the queue cap and records how many', async () => {
	const dir = makeLogDir();
	const sink = createLogSink({dir, maxQueuedBytes: 200});

	for (let i = 0; i < 50; i++) sink.write(entry(`line ${i}`));
	await sink.settle();

	const lines = readLogLines(dir);
	const marker = lines.at(-1)!;
	const dropped = Number(
		/\[logger\] dropped (\d+) messages$/.exec(marker)?.[1],
	);
	const written = messages(lines.slice(0, -1));
	expect(dropped > 0).toBe(true);
	expect(written).toStrictEqual(
		Array.from({length: written.length}, (_, i) => `line ${i}`),
	);
	expect(written.length + dropped).toBe(50);
});

test('log sink writes each entry to the file for its own date', async () => {
	const dir = makeLogDir();
	const sink = createLogSink({dir});

	sink.write(entry('before midnight 1', '2026-10-05'));
	sink.write(entry('before midnight 2', '2026-10-05'));
	sink.write(entry('after midnight 1', '2026-10-06'));
	sink.write(entry('after midnight 2', '2026-10-06'));
	await sink.settle();

	expect(messages(readLogLines(dir, '2026-10-05'))).toStrictEqual([
		'before midnight 1',
		'before midnight 2',
	]);
	expect(messages(readLogLines(dir, '2026-10-06'))).toStrictEqual([
		'after midnight 1',
		'after midnight 2',
	]);
});

test('log sink keeps writing asynchronously after a flush that is not the exit flush', async () => {
	const dir = makeLogDir();
	const sink = createLogSink({dir});

	sink.write(entry('before flush'));
	sink.flushSync();
	sink.write(entry('after flush'));
	expect(messages(readLogLines(dir)).includes('after flush')).toBe(false);

	await sink.settle();
	expect(messages(readLogLines(dir)).includes('after flush')).toBe(true);
});

test('log sink flushSync writes queued lines before returning', async () => {
	const dir = makeLogDir();
	const sink = createLogSink({dir});

	const expected = Array.from({length: 5}, (_, i) => `line ${i}`);
	for (const message of expected) sink.write(entry(message));
	sink.flushSync();
	expect(messages(readLogLines(dir))).toStrictEqual(expected);

	// The pump scheduled for those lines finds nothing left to write.
	await sink.settle();
	expect(messages(readLogLines(dir))).toStrictEqual(expected);
});

test('log sink survives a failed write and retries it on the next write', async () => {
	const dir = makeLogDir();
	const fifo = path.join(dir, 'pappardelle-2026-10-05.log');
	execFileSync('mkfifo', [fifo]);
	// eslint-disable-next-line no-bitwise
	const nonBlockingRead = constants.O_RDONLY | constants.O_NONBLOCK;
	const firstReader = openSync(fifo, nonBlockingRead);
	const sink = createLogSink({dir});
	sink.write(entry('before outage'));
	await sink.settle();
	const chunk = Buffer.alloc(64 * 1024);
	readSync(firstReader, chunk);
	closeSync(firstReader);

	// With no reader left, the write fails with EPIPE.
	sink.write(entry('during outage'));
	await sink.settle();

	const reader = openSync(fifo, nonBlockingRead);
	teardown(() => {
		closeSync(reader);
	});
	sink.write(entry('after recovery'));
	await sink.settle();

	const n = readSync(reader, chunk);
	expect(
		messages(chunk.subarray(0, n).toString('utf8').split('\n').filter(Boolean)),
	).toStrictEqual(['during outage', 'after recovery']);
});

test('log sink drains a failed batch once storage recovers, even after the queue filled', async () => {
	const dir = makeLogDir();
	const fifo = path.join(dir, 'pappardelle-2026-10-05.log');
	execFileSync('mkfifo', [fifo]);
	// eslint-disable-next-line no-bitwise
	const nonBlockingRead = constants.O_RDONLY | constants.O_NONBLOCK;
	const firstReader = openSync(fifo, nonBlockingRead);
	const retries: Array<() => void> = [];
	const sink = createLogSink({
		dir,
		maxQueuedBytes: 300,
		scheduleRetry(retry) {
			retries.push(retry);
		},
	});
	sink.write(entry('before outage'));
	await sink.settle();
	const chunk = Buffer.alloc(64 * 1024);
	readSync(firstReader, chunk);
	closeSync(firstReader);

	// With no reader left the write fails with EPIPE, and later lines fill the
	// queue, so no further write would retry the failed batch.
	sink.write(entry('during outage'));
	await sink.settle();
	for (let i = 0; i < 10; i++) sink.write(entry(`overflow ${i}`));
	await sink.settle();

	const reader = openSync(fifo, nonBlockingRead);
	teardown(() => {
		closeSync(reader);
	});
	expect(retries.length > 0).toBe(true);
	retries.shift()!();
	await sink.settle();

	const n = readSync(reader, chunk);
	const recovered = messages(
		chunk.subarray(0, n).toString('utf8').split('\n').filter(Boolean),
	);
	expect(recovered[0]).toBe('during outage');
	expect(recovered.some(line => /dropped \d+ messages/.test(line))).toBe(true);
});

test('log sink appends to the file an earlier run wrote', async () => {
	const dir = makeLogDir();
	const earlier = createLogSink({dir});
	earlier.write(entry('earlier run'));
	await earlier.settle();

	const sink = createLogSink({dir});
	sink.write(entry('this run'));
	await sink.settle();

	expect(messages(readLogLines(dir))).toStrictEqual([
		'earlier run',
		'this run',
	]);
});

test('log sink writes a backlog a bounded piece per event-loop turn', async () => {
	const dir = makeLogDir();
	const sink = createLogSink({dir, maxWriteBytes: 1000});
	const expected = Array.from({length: 200}, (_, i) => `line ${i}`);

	for (const message of expected) sink.write(entry(message));
	const file = path.join(dir, 'pappardelle-2026-10-05.log');
	const growth: number[] = [];
	let size = 0;
	for (let turn = 0; turn < 30; turn++) {
		await new Promise(resolve => {
			setImmediate(resolve);
		});
		const grown = statSync(file).size;
		growth.push(grown - size);
		size = grown;
	}

	await sink.settle();
	expect(size).toBe(statSync(file).size);
	expect(Math.max(...growth)).toBeLessThanOrEqual(1000);
	expect(messages(readLogLines(dir))).toStrictEqual(expected);
});

test('log sink survives an unusable log dir and retries on the next date', async () => {
	const root = makeLogDir();
	const dir = path.join(root, 'logs');
	writeFileSync(dir, 'not a directory');
	const sink = createLogSink({dir});

	expect(() => {
		sink.write(entry('lost'));
	}).not.toThrow();
	expect(() => {
		sink.flushSync();
	}).not.toThrow();

	rmSync(dir);
	mkdirSync(dir);
	sink.write(entry('same date, not retried'));
	expect(readdirSync(dir)).toStrictEqual([]);

	sink.write(entry('next date', '2026-10-06'));
	await sink.settle();
	expect(messages(readLogLines(dir, '2026-10-06'))).toStrictEqual([
		'next date',
	]);
});

test('log sink prunes all but the newest seven log files', async () => {
	const dir = makeLogDir();
	const now = Date.now() / 1000;
	for (let day = 1; day <= 9; day++) {
		const file = path.join(dir, `pappardelle-2026-09-0${day}.log`);
		writeFileSync(file, '');
		const age = now - (10 - day) * 86_400;
		utimesSync(file, age, age);
	}

	const sink = createLogSink({dir});
	sink.write(entry('today'));
	await sink.settle();

	expect(readdirSync(dir).sort()).toStrictEqual([
		'pappardelle-2026-09-04.log',
		'pappardelle-2026-09-05.log',
		'pappardelle-2026-09-06.log',
		'pappardelle-2026-09-07.log',
		'pappardelle-2026-09-08.log',
		'pappardelle-2026-09-09.log',
		'pappardelle-2026-10-05.log',
	]);
});

test('log sink never prunes the file it has open', async () => {
	const dir = makeLogDir();
	const future = Date.now() / 1000 + 86_400;
	for (let day = 1; day <= 9; day++) {
		const file = path.join(dir, `pappardelle-2026-11-0${day}.log`);
		writeFileSync(file, '');
		utimesSync(file, future + day, future + day);
	}

	const sink = createLogSink({dir});
	sink.write(entry('today'));
	await sink.settle();

	const remaining = readdirSync(dir).sort();
	expect(remaining.length).toBe(7);
	expect(remaining.includes('pappardelle-2026-10-05.log')).toBe(true);
	expect(messages(readLogLines(dir))).toStrictEqual(['today']);
});

// ============================================================================
// Exit paths
// ============================================================================

function childArgv(script: string): string[] {
	const loggerUrl = Bun.pathToFileURL(path.resolve('source/logger.ts')).href;
	return [
		process.execPath,
		'-e',
		`const {createLogger, createLogSink, captureStderr} = await import(${JSON.stringify(loggerUrl)});
const log = createLogger('child');
${script}`,
	];
}

function readHomeLogs(home: string): string {
	const logDir = path.join(home, '.pappardelle', 'logs');
	return existsSync(logDir)
		? readdirSync(logDir)
				.map(file => readFileSync(path.join(logDir, file), 'utf8'))
				.join('')
		: '';
}

function runChild(script: string) {
	const home = tempDir('pappardelle-home-');
	const [command, ...args] = childArgv(script);
	const child = spawnSync(command!, args, {
		env: {...process.env, HOME: home},
		encoding: 'utf8',
	});
	const text = readHomeLogs(home);
	const lines: string[] = text.match(/\[child\] \S+/g) ?? [];
	return {
		status: child.status,
		signal: child.signal,
		stderr: child.stderr,
		text,
		lines,
		crashes: text.match(/\[crash\] .*/g) ?? [],
	};
}

test('lines logged right before process.exit land in the file', () => {
	const {status, lines} =
		runChild(`for (let i = 0; i < 50; i++) log.info('line-' + i);
process.exit(3);`);
	expect(status).toBe(3);
	expect(lines).toStrictEqual(
		Array.from({length: 50}, (_, index) => `[child] line-${index}`),
	);
});

test('lines queued when an uncaught error ends the process land in the file', () => {
	const {status, lines} =
		runChild(`for (let i = 0; i < 50; i++) log.info('line-' + i);
throw new Error('boom');`);
	expect(status).toBe(1);
	expect(lines).toStrictEqual(
		Array.from({length: 50}, (_, index) => `[child] line-${index}`),
	);
});

test('a line logged right before an uncaught crash lands in the file', () => {
	const {status, lines} = runChild(`log.error('before-crash');
setTimeout(() => { throw new Error('boom'); }, 0);`);
	expect(status).not.toBe(0);
	expect(lines).toStrictEqual(['[child] before-crash']);
});

test('an uncaught top-level error lands in the log with its stack', () => {
	const {status, text, stderr, crashes} = runChild(`captureStderr();
function throwAtTopLevel() { throw new Error('top-level-boom'); }
throwAtTopLevel();`);
	expect(status).toBe(1);
	expect(stderr.includes('top-level-boom')).toBe(true);
	expect(crashes).toStrictEqual(['[crash] Error: top-level-boom']);
	expect(text).toMatch(
		/\[crash\] Error: top-level-boom\n\s+at throwAtTopLevel/,
	);
});

test('unhandled rejections land in the log and still crash the process', () => {
	// Pending work must not keep a process alive past an unhandled rejection.
	const {status, text, stderr, crashes} = runChild(`captureStderr();
setInterval(() => {}, 1000);
void Promise.reject(new Error('first-rejection'));
void Promise.reject(new Error('second-rejection'));
void Promise.reject();
void Promise.reject();
void Promise.reject(new Error('after-duplicates'));`);
	expect(status).toBe(1);
	expect(stderr.includes('first-rejection')).toBe(true);
	expect(crashes).toStrictEqual([
		'[crash] Error: first-rejection',
		'[crash] Error: second-rejection',
		'[crash] undefined',
		'[crash] undefined',
		'[crash] Error: after-duplicates',
	]);
	expect(text).toMatch(/\[crash\] Error: first-rejection\n\s+at /);
});

test('a rejection raised after startup still crashes the process', () => {
	for (const script of [
		`setTimeout(() => { void Promise.reject(new Error('late-boom')); }, 0);`,
		`async function main() { await Bun.sleep(1); throw new Error('late-boom'); }
void main();`,
	]) {
		const {status, stderr, crashes} = runChild(`captureStderr();\n${script}`);
		expect(status, script).toBe(1);
		expect(stderr.includes('late-boom'), script).toBe(true);
		expect(crashes, script).toStrictEqual(['[crash] Error: late-boom']);
	}
});

test("Bun's crash report is unchanged by crash logging", () => {
	for (const script of [
		`await Promise.resolve();
function throwAtTopLevel() { throw new Error('report-boom'); }
throwAtTopLevel();`,
		`setTimeout(() => { void Promise.reject(new Error('report-boom')); }, 0);`,
	]) {
		// Bun's report quotes the lines above the throw; keep the call out of it.
		const padding = '\n'.repeat(6);
		const plain = runChild(`${padding}${script}`);
		const logged = runChild(`captureStderr();${padding}${script}`);
		expect(logged.crashes, script).toStrictEqual([
			'[crash] Error: report-boom',
		]);
		expect(logged.stderr, script).toBe(plain.stderr);
	}
});

test('a crash in a later exit listener lands in the log', () => {
	const {status, crashes} = runChild(`captureStderr();
process.on('exit', () => { throw new Error('exit-boom'); });
throw new Error('first-boom');`);
	expect(status).toBe(1);
	expect(crashes).toStrictEqual([
		'[crash] Error: first-boom',
		'[crash] Error: exit-boom',
	]);
});

test('errors another listener handles are not logged as crashes', () => {
	const {status, crashes} = runChild(`process.on('uncaughtException', () => {});
process.on('unhandledRejection', () => {});
captureStderr();
setTimeout(() => { throw new Error('handled-throw'); }, 0);
void Promise.reject(new Error('handled-rejection'));`);
	expect(status).toBe(0);
	expect(crashes).toStrictEqual([]);
});

test('a line logged by a later exit handler still lands in the file', () => {
	const {lines} = runChild(`log.info('before-exit');
process.on('exit', () => {
	for (let i = 0; i < 500; i++) log.info('during-exit-' + i);
});`);
	expect(lines).toStrictEqual([
		'[child] before-exit',
		...Array.from({length: 500}, (_, index) => `[child] during-exit-${index}`),
	]);
});

test('lines buffered when a signal kills the process land in the file', () => {
	const {signal, lines} = runChild(`setInterval(() => {}, 1000);
for (let i = 0; i < 5000; i++) log.info('line-' + i + ' ' + 'x'.repeat(40));
process.kill(process.pid, 'SIGTERM');`);
	expect(signal).toBe('SIGTERM');
	expect(new Set(lines).size).toBe(5000);
});

test('a process that exits past the queue cap still records how many lines it dropped', () => {
	const {text} =
		runChild(`for (let i = 0; i < 100000; i++) log.info('line-' + i + ' ' + 'x'.repeat(60));
process.exit(0);`);
	const kept = text.match(/\[child\] line-/g)?.length ?? 0;
	const dropped = Number(/dropped (\d+) messages/.exec(text)?.[1]);
	expect(kept > 0).toBe(true);
	expect(kept + dropped).toBe(100000);
});

test('processes logging to one file lose and tear no line', async () => {
	const home = tempDir('pappardelle-home-');
	const children = ['a', 'b', 'c'].map(writer =>
		Bun.spawn(
			childArgv(`console.log('ready');
await Bun.stdin.text();
for (let burst = 0; burst < 20; burst++) {
	for (let i = 0; i < 400; i++) {
		log.info('${writer}-' + (burst * 400 + i) + ' ' + 'x'.repeat(40 + (i % 150)));
	}
	await Bun.sleep(5);
}`),
			{
				env: {...process.env, HOME: home},
				stdin: 'pipe',
				stdout: 'pipe',
				stderr: 'ignore',
			},
		),
	);
	teardown(() => {
		for (const child of children) child.kill();
	});
	// Closing stdin starts every child once all of them are up, so they write
	// at the same time however long each took to start.
	await Promise.all(
		children.map(async child => child.stdout.getReader().read()),
	);
	for (const child of children) void child.stdin.end();
	expect(
		await Promise.all(children.map(async child => child.exited)),
	).toStrictEqual([0, 0, 0]);

	const written = readHomeLogs(home)
		.split('\n')
		.filter(Boolean)
		.map(line => /^\S+ \[INFO ] \[child] ([abc])-(\d+) x+$/.exec(line));
	expect(written.includes(null)).toBe(false);
	expect(written.length).toBe(24_000);
	expect(new Set(written.map(line => line?.[0])).size).toBe(24_000);
	const turns = written.filter(
		(line, index) => index > 0 && line?.[1] !== written[index - 1]?.[1],
	).length;
	expect(turns).toBeGreaterThan(2);
});

// ============================================================================
// Writes that fail on a regular file
// ============================================================================

const LINES_PER_WRITE = 10;

function limitLine(index: number): string {
	return `2026-10-05T12:00:00.000Z [INFO ] [test] line ${index} ${'x'.repeat(50)}`;
}

// Runs a sink in a child whose files cannot grow past a few KiB, which is how
// a write to a real file is made to fail. `fill(room)` pads the file up to
// `room` bytes short of the limit, whatever the limit comes to in this shell.
// Linux writes up to the limit and fails the rest, so a write can land in
// part. `makeRoom()` empties the file, as freed disk space would let it grow
// again, and keeps what it held as `atLimit`.
function runAtFileSizeLimit(script: string): {atLimit: string; after: string} {
	const dir = makeLogDir();
	const child = spawnSync(
		'sh',
		[
			'-c',
			'ulimit -f 16 && trap "" XFSZ && exec "$@"',
			'sh',
			...childArgv(`const {closeSync, openSync, readFileSync, statSync, truncateSync, writeSync} = await import('node:fs');
const file = ${JSON.stringify(path.join(dir, 'pappardelle-2026-10-05.log'))};
const retries = [];
const sink = createLogSink({
	dir: ${JSON.stringify(dir)},
	maxWriteBytes: ${LINES_PER_WRITE * (limitLine(0).length + 1)},
	scheduleRetry: retry => retries.push(retry),
});
const entry = (message, level = 'info') => ({timestamp: '2026-10-05T12:00:00.000Z', level, component: 'test', message});
const write = (from, to) => {
	for (let i = from; i < to; i++) sink.write(entry('line ' + i + ' ' + 'x'.repeat(50)));
};
const fill = (room = 0) => {
	const fd = openSync(file, 'a');
	for (const padding of ['\\n'.repeat(512), '\\n']) {
		for (;;) {
			try { writeSync(fd, padding); } catch { break; }
		}
	}
	closeSync(fd);
	truncateSync(file, statSync(file).size - room);
};
let atLimit;
const makeRoom = async () => {
	await sink.settle();
	atLimit = readFileSync(file, 'utf8');
	truncateSync(file, 0);
};
const retry = () => retries.shift()();
// Room for two lines and half of a third.
const ROOM = ${Math.floor(2.5 * (limitLine(0).length + 1))};
${script}
await sink.settle();
console.log(JSON.stringify({atLimit, after: readFileSync(file, 'utf8')}));`),
		],
		{encoding: 'utf8'},
	);
	expect(child.status, child.stderr).toBe(0);
	return JSON.parse(child.stdout) as {atLimit: string; after: string};
}

function sortPieces(text: string) {
	const whole: number[] = [];
	const fragments: string[] = [];
	let markers = 0;
	let dropped = 0;
	for (const piece of text.split('\n').filter(Boolean)) {
		const line = /^\S+ \[INFO ] \[test] line (\d+) x{50}$/.exec(piece);
		const marker = /\[logger] dropped (\d+) messages$/.exec(piece);
		if (line) whole.push(Number(line[1]));
		else if (marker) {
			markers++;
			dropped += Number(marker[1]);
		} else fragments.push(piece);
	}

	return {whole, fragments, markers, dropped};
}

function expectNoLineTwiceOrJoined(
	{whole, fragments}: ReturnType<typeof sortPieces>,
	total: number,
): number {
	expect(whole).toStrictEqual([...new Set(whole)].sort((a, b) => a - b));
	const missing = Array.from({length: total}, (_, i) => i).filter(
		i => !whole.includes(i),
	);
	expect(fragments.length).toBeLessThanOrEqual(1);
	for (const fragment of fragments) {
		expect(missing.some(i => limitLine(i).startsWith(fragment))).toBe(true);
	}

	return missing.length;
}

// Linux cuts a write at the limit; a kernel that refuses the whole write
// instead never cuts a line, and then nothing goes missing.
function expectOnlyTheCutLineMissing(
	{fragments}: ReturnType<typeof sortPieces>,
	missing: number,
): void {
	expect(missing).toBe(fragments.length);
	if (process.platform === 'linux') expect(fragments.length).toBe(1);
}

test('a queued write that fails partway writes no line twice and counts the lines it may have lost', () => {
	const {atLimit, after} = runAtFileSizeLimit(`fill(ROOM);
write(0, 30);
await makeRoom();
retry();
await sink.settle();
write(30, 40);`);
	const pieces = sortPieces(atLimit + after);
	const missing = expectNoLineTwiceOrJoined(pieces, 40);

	// The lines after the cut are written once there is room. The count takes
	// in the lines before it too: nothing says they landed.
	expectOnlyTheCutLineMissing(pieces, missing);
	expect(pieces.dropped).toBeGreaterThanOrEqual(missing);
	expect(pieces.dropped).toBeLessThanOrEqual(LINES_PER_WRITE);
	expect(pieces.markers).toBeLessThanOrEqual(1);
});

test('a queued write cut between two lines loses none', () => {
	const {atLimit, after} =
		runAtFileSizeLimit(`fill(${2 * (limitLine(0).length + 1)});
write(0, 30);
await makeRoom();
retry();`);
	const pieces = sortPieces(atLimit + after);

	expect(expectNoLineTwiceOrJoined(pieces, 30)).toBe(0);
	expect(pieces.fragments).toStrictEqual([]);
});

test('lines lost by the last queued write are reported once there is room, with nothing more logged', () => {
	const {atLimit, after} = runAtFileSizeLimit(`fill(ROOM);
write(0, 3);
await sink.settle();
retry();
await makeRoom();
retry();`);
	const pieces = sortPieces(atLimit + after);
	const missing = expectNoLineTwiceOrJoined(pieces, 3);

	expectOnlyTheCutLineMissing(pieces, missing);
	expect(pieces.dropped).toBeGreaterThanOrEqual(missing);
	expect(pieces.dropped).toBeLessThanOrEqual(LINES_PER_WRITE);
	expect(pieces.markers).toBeLessThanOrEqual(1);
});

test('a flush that fails partway keeps the lines that did not land and counts the one cut short', () => {
	const {atLimit, after} = runAtFileSizeLimit(`fill(ROOM);
write(0, 30);
sink.flushSync();
await makeRoom();
sink.flushSync();
write(30, 40);`);
	const pieces = sortPieces(atLimit + after);
	const missing = expectNoLineTwiceOrJoined(pieces, 40);

	expectOnlyTheCutLineMissing(pieces, missing);
	expect(pieces.dropped).toBe(missing);
});

test('a write that fails with nothing landed is retried, not dropped', () => {
	const {after} = runAtFileSizeLimit(`fill();
write(0, 5);
await makeRoom();
retry();`);

	expect(sortPieces(after)).toStrictEqual({
		whole: [0, 1, 2, 3, 4],
		fragments: [],
		markers: 0,
		dropped: 0,
	});
});

test('an error line that cannot be written is counted, and the lines queued before it are kept', () => {
	const {after} = runAtFileSizeLimit(`fill();
write(0, 3);
sink.write(entry('lost', 'error'));
await makeRoom();
retry();`);

	expect(sortPieces(after)).toStrictEqual({
		whole: [0, 1, 2],
		fragments: [],
		markers: 1,
		dropped: 1,
	});
});

// TEMPORARY (pappardelle-3yf4.2): prints what a FileSink and the sink do at a
// file size limit on the machine running the tests. Removed once macOS CI has
// printed it.
const PROBE =
	"const fs = await import('node:fs');\nconst os = await import('node:os');\nconst dir = fs.mkdtempSync(os.tmpdir() + '/fsprobe-');\nconst file = dir + '/pappardelle-2026-10-05.log';\nconst out = {platform: process.platform, bun: Bun.version, room: ROOM, mode: 'MODE'};\nconst err = e => String(e && e.code) + ':' + String(e && e.message);\nconst show = v => (v instanceof Promise ? 'promise' : typeof v + ':' + String(v));\nconst late = [];\nprocess.on('unhandledRejection', e => late.push('rejection ' + err(e)));\nprocess.on('uncaughtException', e => late.push('exception ' + err(e)));\nconst fill = () => {\n\tconst fd = fs.openSync(file, 'a');\n\tfor (const pad of ['\\n'.repeat(512), '\\n']) {\n\t\tfor (;;) {\n\t\t\ttry { fs.writeSync(fd, pad); } catch (e) { out.fillErr = err(e); break; }\n\t\t}\n\t}\n\tfs.closeSync(fd);\n\tout.limit = fs.statSync(file).size;\n\tfs.truncateSync(file, out.limit - ROOM);\n};\nconst summary = () => {\n\tconst t = fs.readFileSync(file, 'latin1');\n\treturn {len: t.length, nul: t.split('\\0').length - 1, nl: t.split('\\n').length - 1, lines: (t.match(/L\\d{3}|line \\d+/g) || []).join(',').replace(/line /g, '')};\n};\nif ('MODE' === 'logger') {\n\tconst retries = [];\n\tconst sink = createLogSink({dir, maxWriteBytes: 950, scheduleRetry: retry => retries.push(retry)});\n\tconst write = (from, to) => { for (let i = from; i < to; i++) sink.write({timestamp: '2026-10-05T12:00:00.000Z', level: 'info', component: 'test', message: 'line ' + i + ' ' + 'x'.repeat(50)}); };\n\tfill();\n\twrite(0, 30);\n\tawait sink.settle();\n\tout.retries1 = retries.length;\n\tout.atLimit = summary();\n\tfs.truncateSync(file, 0);\n\tif (retries.length > 0) retries.shift()();\n\tawait sink.settle();\n\tout.retries2 = retries.length;\n\tout.afterRoom = summary();\n\twrite(30, 40);\n\tawait sink.settle();\n\tout.final = summary();\n} else {\n\tfill();\n\tconst fd = fs.openSync(file, 'a');\n\tlet n = 0;\n\tconst text = () => Array.from({length: 10}, () => 'L' + String(n++).padStart(3, '0') + ' ' + 'x'.repeat(89) + '\\n').join('');\n\tconst size = () => fs.fstatSync(fd).size;\n\tif ('MODE' === 'sync') {\n\t\tfor (const key of ['sync0', 'sync1']) {\n\t\t\ttry { out[key] = fs.writeSync(fd, text()); } catch (e) { out[key] = err(e); }\n\t\t\tout[key + 'Size'] = size();\n\t\t}\n\t} else {\n\t\tconst w = Bun.file(fd).writer();\n\t\tconst step = async () => {\n\t\t\tconst s = {before: size()};\n\t\t\ttry { const r = w.write(text()); s.write = show(r); s.writeAwait = show(await r); } catch (e) { s.writeThrow = err(e); }\n\t\t\ts.afterWrite = size();\n\t\t\ttry { const r = w.flush(); s.flush = show(r); s.flushAwait = show(await r); } catch (e) { s.flushThrow = err(e); }\n\t\t\ts.after = size();\n\t\t\tawait Bun.sleep(20);\n\t\t\ts.later = size();\n\t\t\treturn s;\n\t\t};\n\t\tout.s0 = await step();\n\t\tout.s1 = await step();\n\t\tout.atLimit = summary();\n\t\tfs.truncateSync(file, 0);\n\t\tout.s2 = await step();\n\t\tout.s3 = await step();\n\t\tout.final = summary();\n\t}\n}\nawait Bun.sleep(20);\nout.late = late;\nconsole.log(JSON.stringify(out));";

test('prints what a FileSink does at the file size limit here', () => {
	const cases: Array<[number, string]> = [
		[0, 'sink'],
		[237, 'sink'],
		[237, 'sync'],
		[0, 'logger'],
		[237, 'logger'],
	];
	for (const [room, mode] of cases) {
		const child = spawnSync(
			'sh',
			[
				'-c',
				'ulimit -f 16 && trap "" XFSZ && exec "$@"',
				'sh',
				...childArgv(
					PROBE.replaceAll('ROOM', String(room)).replaceAll('MODE', mode),
				),
			],
			{encoding: 'utf8'},
		);
		expect(typeof child.stdout).toBe('string');
		process.stdout.write(
			`FSPROBE status=${String(child.status)} ${child.stdout.trim()} ${child.stderr.slice(0, 600)}\n`,
		);
	}
});
