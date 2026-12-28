// Logging system for Pappardelle
import {Buffer} from 'node:buffer';
import {close, fstat, mkdirSync, open, openSync, writeSync} from 'node:fs';
import {mkdir, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {format, promisify, stripVTControlCharacters} from 'node:util';
import type {FileSink} from 'bun';

/** `notice`: something the person should read that is not a fault. */
export type LogLevel = 'debug' | 'info' | 'notice' | 'warn' | 'error';

export interface LogEntry {
	timestamp: string;
	level: LogLevel;
	component: string;
	message: string;
	error?: string;
}

// Log directory: ~/.pappardelle/logs/
const LOG_DIR = path.join(homedir(), '.pappardelle', 'logs');
const MAX_LOG_FILES = 7; // Keep last 7 days of logs
const MAX_RECENT_ERRORS = 10; // Keep last 10 errors in memory for TUI display
const ERROR_TTL_MS = 5 * 60 * 1000; // Auto-clear errors from UI after 5 minutes
const MAX_QUEUED_LOG_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 64 * 1024;
const RETRY_AFTER_ERROR_MS = 1000;

// In-memory error buffer for TUI display
const recentErrors: LogEntry[] = [];
let errorListeners: Array<(errors: LogEntry[]) => void> = [];

function formatLogEntry(entry: LogEntry): string {
	const parts = [
		entry.timestamp,
		`[${entry.level.toUpperCase().padEnd(5)}]`,
		`[${entry.component}]`,
		entry.message,
	];
	if (entry.error) {
		parts.push(`\n  Error: ${entry.error}`);
	}
	return parts.join(' ');
}

async function pruneOldLogs(dir: string, openFile: string): Promise<void> {
	try {
		const names = await readdir(dir);
		const files = await Promise.all(
			names
				.filter(f => f.startsWith('pappardelle-') && f.endsWith('.log'))
				.map(name => path.join(dir, name))
				.filter(filePath => filePath !== openFile)
				.map(async filePath => {
					const {mtimeMs} = await Bun.file(filePath).stat();
					return {path: filePath, mtime: mtimeMs};
				}),
		);
		files.sort((a, b) => b.mtime - a.mtime); // Newest first

		await Promise.all(
			files.slice(MAX_LOG_FILES - 1).map(async file => {
				try {
					await Bun.file(file.path).unlink();
				} catch {
					// Ignore deletion errors
				}
			}),
		);
	} catch {
		// Ignore rotation errors
	}
}

const openAsync = promisify(open);
const fstatAsync = promisify(fstat);

type LogStream = {
	file: string;
	/** Undefined when the file could not be opened. */
	opened: Promise<{fd: number; writer: FileSink} | undefined>;
	fd?: number;
	failed: boolean;
	/** The descriptor an exit path opened while `opened` was still pending. */
	exitFd?: number;
	/** Lines not known to be in the file, oldest first. */
	queue: string[];
	queuedBytes: number;
	/** Lines at the head of the queue that the writer holds and has not confirmed. */
	inFlight: number;
	/** A write failed after part of it may have landed, so the file may end mid-line. */
	tornTail: boolean;
	pumpScheduled: boolean;
	pumping: boolean;
	ended: boolean;
	idle: boolean;
	idleWaiters: Array<() => void>;
};

// Persists log entries through a Bun FileSink over the day's append-opened
// descriptor.
//
// Failures are never reported through stderr or the logger: captureStderr
// routes stderr back into the logger, which would loop.
export function createLogSink({
	dir,
	maxQueuedBytes = MAX_QUEUED_LOG_BYTES,
	maxWriteBytes = MAX_WRITE_BYTES,
	scheduleRetry = retry => {
		setTimeout(retry, RETRY_AFTER_ERROR_MS).unref();
	},
}: {
	dir: string;
	maxQueuedBytes?: number;
	maxWriteBytes?: number;
	scheduleRetry?: (retry: () => void) => void;
}) {
	const openStreams = new Set<LogStream>();
	let current: LogStream | undefined;
	let currentDate: string | undefined;
	let dropped = 0;
	let prune: Promise<void> | undefined;
	let flushed = false;
	let retryPending = false;

	function droppedMarker(count: number): string {
		return (
			formatLogEntry({
				timestamp: new Date().toISOString(),
				level: 'warn',
				component: 'logger',
				message: `dropped ${count} messages`,
			}) + '\n'
		);
	}

	function markIdle(stream: LogStream): void {
		stream.idle = true;
		for (const resolve of stream.idleWaiters.splice(0)) resolve();
	}

	function remove(stream: LogStream, start: number, count: number): void {
		for (const line of stream.queue.splice(start, count)) {
			stream.queuedBytes -= Buffer.byteLength(line);
		}
	}

	function schedulePump(stream: LogStream): void {
		stream.idle = false;
		if (stream.pumpScheduled) return;
		stream.pumpScheduled = true;
		setImmediate(() => {
			stream.pumpScheduled = false;
			void pump(stream);
		});
	}

	// Storage that failed is tried again without waiting for the next line, so
	// logging resumes when it recovers (a full disk, say) even if the queue
	// filled meanwhile and every later line is dropped.
	function retryLater(): void {
		if (retryPending) return;
		retryPending = true;
		scheduleRetry(() => {
			retryPending = false;
			for (const stream of openStreams) schedulePump(stream);
		});
	}

	async function pump(stream: LogStream): Promise<void> {
		if (stream.pumping) return;
		stream.pumping = true;
		try {
			await pumpOnce(stream);
		} finally {
			stream.pumping = false;
		}
	}

	async function pumpOnce(stream: LogStream): Promise<void> {
		const opened = await stream.opened;
		if (!opened) {
			remove(stream, 0, stream.queue.length);
			openStreams.delete(stream);
			markIdle(stream);
			return;
		}

		const {fd, writer} = opened;
		if (stream.queue.length === 0) {
			if (stream === current && dropped > 0) {
				const marker = droppedMarker(dropped);
				dropped = 0;
				stream.queue.push(marker);
				stream.queuedBytes += Buffer.byteLength(marker);
				schedulePump(stream);
				return;
			}

			if (stream.ended) {
				openStreams.delete(stream);
				close(fd, () => {
					// Every line already landed; close only reports an error late
				});
			}

			markIdle(stream);
			return;
		}

		const {size: sizeBefore} = await fstatAsync(fd);
		// The write runs on the event loop, so a backlog goes out a bounded piece
		// per turn instead of holding up a frame.
		let lines = 0;
		let bytes = 0;
		while (lines < stream.queue.length) {
			const next = Buffer.byteLength(stream.queue[lines]!);
			if (lines > 0 && bytes + next > maxWriteBytes) break;
			bytes += next;
			lines++;
		}

		const prefix = stream.tornTail ? '\n' : '';
		const text = prefix + stream.queue.slice(0, lines).join('');
		stream.inFlight = lines;
		try {
			await writer.write(text);
			await writer.flush();
		} catch {
			stream.inFlight = 0;
			// A FileSink does not say how much of a failed write reached the file.
			// No more of it did than the file grew by, so the lines that start
			// beyond that stay queued. Writing the ones before it again could
			// write a line twice, so they count as dropped, and the file may end
			// in half a line.
			const {size: sizeAfter} = await fstatAsync(fd);
			const grown = sizeAfter - sizeBefore;
			let unknown = 0;
			let start = prefix.length;
			while (unknown < lines && start < grown) {
				start += Buffer.byteLength(stream.queue[unknown]!);
				unknown++;
			}

			remove(stream, 0, unknown);
			dropped += unknown;
			if (grown > 0) stream.tornTail = true;

			markIdle(stream);
			retryLater();
			return;
		}

		remove(stream, 0, lines);
		stream.inFlight = 0;
		stream.tornTail = false;
		schedulePump(stream);
	}

	// Only the exit paths write synchronously, and the process ends after
	// them, so a descriptor opened here is never closed.
	function exitFd(stream: LogStream): number | undefined {
		if (stream.fd !== undefined) return stream.fd;
		if (stream.failed) return undefined;
		try {
			mkdirSync(dir, {recursive: true});
			stream.exitFd ??= openSync(stream.file, 'a');
		} catch {
			stream.failed = true;
		}

		return stream.exitFd;
	}

	// writeSync says how many bytes landed, so the lines that did not land can
	// stay queued. Returns how many lines landed whole, and whether the one
	// after them was cut short.
	function writeNow(
		stream: LogStream,
		lines: string[],
	): {landed: number; cut: boolean} {
		const fd = exitFd(stream);
		if (fd === undefined) return {landed: 0, cut: false};
		const prefix = stream.tornTail ? '\n' : '';
		const bytes = Buffer.from(prefix + lines.join(''));
		let written = 0;
		try {
			while (written < bytes.length) {
				written += writeSync(fd, bytes, written);
			}
		} catch {
			// The caller hears of it as lines that did not land
		}

		if (written === 0) return {landed: 0, cut: false};
		let landed = 0;
		let end = prefix.length;
		for (const line of lines) {
			const next = end + Buffer.byteLength(line);
			if (next > written) break;
			end = next;
			landed++;
		}

		stream.tornTail = written > end;
		return {landed, cut: stream.tornTail};
	}

	function reportDroppedNow(): void {
		if (dropped === 0 || !current) return;
		const count = dropped;
		dropped = 0;
		if (writeNow(current, [droppedMarker(count)]).landed === 0)
			dropped += count;
	}

	function openStream(date: string): LogStream {
		const file = path.join(dir, `pappardelle-${date}.log`);
		const stream: LogStream = {
			file,
			opened: Promise.resolve(undefined),
			failed: false,
			queue: [],
			queuedBytes: 0,
			inFlight: 0,
			tornTail: false,
			pumpScheduled: false,
			pumping: false,
			ended: false,
			idle: true,
			idleWaiters: [],
		};
		stream.opened = (async () => {
			try {
				await mkdir(dir, {recursive: true});
				const fd = await openAsync(file, 'a');
				stream.fd = fd;
				prune ??= pruneOldLogs(dir, file);
				// A FileSink writes a regular file on the calling thread, so the
				// day's log is written on the TUI's event loop and a stalled disk
				// stalls the TUI: the trade-off accepted for writing the log with
				// Bun's own writer (pappardelle-3yf4.2).
				return {fd, writer: Bun.file(fd).writer()};
			} catch {
				stream.failed = true;
				return undefined;
			}
		})();
		openStreams.add(stream);
		return stream;
	}

	// Lines the writer is still waiting to write are not included: they may land
	// after these lines or be lost.
	function flushSync(): void {
		for (const stream of openStreams) {
			const {landed, cut} = writeNow(
				stream,
				stream.queue.slice(stream.inFlight),
			);
			remove(stream, stream.inFlight, landed + (cut ? 1 : 0));
			if (cut) dropped++;
		}

		// The pump otherwise reports drops once the queue is empty, on a loop
		// turn that never comes if the process is exiting.
		reportDroppedNow();
	}

	return {
		write(entry: LogEntry): void {
			const date = entry.timestamp.slice(0, 10);
			if (date !== currentDate) {
				// A failed open isn't retried until the date changes, so a broken
				// log directory can't cost an open on every message.
				currentDate = date;
				if (current) {
					current.ended = true;
					schedulePump(current);
				}

				current = openStream(date);
			}

			if (!current || current.failed) return;
			const line = formatLogEntry(entry) + '\n';
			if (flushed) {
				if (writeNow(current, [line]).landed === 0) dropped++;
				return;
			}

			const bytes = Buffer.byteLength(line);
			if (current.queuedBytes + bytes > maxQueuedBytes) {
				dropped++;
				return;
			}

			current.queue.push(line);
			current.queuedBytes += bytes;
			schedulePump(current);
		},

		flushSync,

		// Exit listeners registered after ours, such as OpenTUI's terminal
		// restore, can still log once this has run, and no loop turn comes to
		// write the queue, so later lines are written synchronously.
		flushForExit(): void {
			flushSync();
			flushed = true;
		},

		// Lets tests wait for disk state; production code never needs to.
		async settle(): Promise<void> {
			await Promise.all([...openStreams].map(async stream => stream.opened));
			await prune;
			await Promise.all(
				[...openStreams].map(async stream => {
					if (stream.idle) return;
					await new Promise<void>(resolve => {
						stream.idleWaiters.push(resolve);
					});
				}),
			);
		},
	};
}

const sink = createLogSink({dir: LOG_DIR});
process.on('exit', () => {
	sink.flushForExit();
});
// A signal with no handler kills the process without firing 'exit', which would
// drop everything a short-lived command logged. Re-raising keeps the default
// death (and its exit status) when nothing else handles the signal.
// The listener is removed after one signal: while any listener exists, a
// handler that re-raises its own signal no longer dies by it.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
	process.once(signal, () => {
		sink.flushSync();
		if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
	});
}

function addToRecentErrors(entry: LogEntry): void {
	recentErrors.push(entry);
	if (recentErrors.length > MAX_RECENT_ERRORS) {
		recentErrors.shift();
	}
	// Notify listeners
	for (const listener of errorListeners) {
		listener([...recentErrors]);
	}
}

function log(
	level: LogLevel,
	component: string,
	message: string,
	error?: Error,
): void {
	// Script output carries color codes; OpenTUI prints them as literal text.
	const entry: LogEntry = {
		timestamp: new Date().toISOString(),
		level,
		component,
		message: stripVTControlCharacters(message),
		error: error && stripVTControlCharacters(error.message),
	};

	sink.write(entry);

	// Errors, warnings and notices are listed in the TUI
	if (level === 'error' || level === 'warn' || level === 'notice') {
		addToRecentErrors(entry);
	}
}

// Create a logger for a specific component
export function createLogger(component: string) {
	return {
		debug: (message: string) => log('debug', component, message),
		info: (message: string) => log('info', component, message),
		notice: (message: string) => log('notice', component, message),
		warn: (message: string, error?: Error) =>
			log('warn', component, message, error),
		error: (message: string, error?: Error) =>
			log('error', component, message, error),
	};
}

/** Whether a listed entry is a fault the rail counts, rather than a notice. */
export function isErrorEntry(entry: LogEntry): boolean {
	return entry.level !== 'notice';
}

// Subscribe to error updates for TUI display
export function subscribeToErrors(
	listener: (errors: LogEntry[]) => void,
): () => void {
	errorListeners.push(listener);
	// Immediately send current errors
	listener([...recentErrors]);
	// Return unsubscribe function
	return () => {
		errorListeners = errorListeners.filter(l => l !== listener);
	};
}

// Get current errors (for initial render)
export function getRecentErrors(): LogEntry[] {
	return [...recentErrors];
}

// Clear recent errors (for user dismissal)
export function clearRecentErrors(): void {
	recentErrors.length = 0;
	for (const listener of errorListeners) {
		listener([]);
	}
}

// Remove the errors a fix has made stale, leaving the rest on display
export function dismissRecentErrors(
	predicate: (entry: LogEntry) => boolean,
): void {
	const before = recentErrors.length;
	for (let i = recentErrors.length - 1; i >= 0; i--) {
		if (predicate(recentErrors[i]!)) {
			recentErrors.splice(i, 1);
		}
	}

	if (recentErrors.length !== before) {
		for (const listener of errorListeners) {
			listener([...recentErrors]);
		}
	}
}

/** The errors and notices of this process that the rail lists. */
export type ErrorLog = {
	current: () => LogEntry[];
	/** Calls `listener` with the list now and on each change, until the returned function is called. */
	subscribe: (listener: (errors: LogEntry[]) => void) => () => void;
	clear: () => void;
	dismiss: (predicate: (entry: LogEntry) => boolean) => void;
};

export const errorLog: ErrorLog = {
	current: getRecentErrors,
	subscribe: subscribeToErrors,
	clear: clearRecentErrors,
	dismiss: dismissRecentErrors,
};

// Prune errors older than ERROR_TTL_MS from the in-memory buffer.
// Errors remain in log files — this only affects the TUI display.
// Accepts an optional `now` timestamp (ms) for testing; defaults to Date.now().
export function pruneExpiredErrors(now = Date.now()): void {
	const cutoff = now - ERROR_TTL_MS;
	dismissRecentErrors(entry => new Date(entry.timestamp).getTime() <= cutoff);
}

// Start the auto-prune timer. Check every 30 seconds.
// Uses unref() so the timer doesn't prevent process exit.
const pruneTimer = setInterval(pruneExpiredErrors, 30_000);
pruneTimer.unref();

// Get log directory path (for user reference)
export function getLogDir(): string {
	return LOG_DIR;
}

// Route everything that reaches stderr into the log file: stderr writes, React
// and OpenTUI errors sent to console.error, and crashes Bun reports itself.
// Call once at startup (idempotent).
let stderrCaptured = false;

// Whether intercepted stderr is also forwarded to the real terminal.
//
// While the TUI owns the alternate screen, it must NOT be: a stray stderr write
// — e.g. a `gh`/`git` subprocess whose stderr we inherit printing "no git
// remotes found" — lands mid-frame inside the renderer's alt-screen output and
// shifts every subsequent line down a row, leaving a ghost (the reported
// symptom was a duplicated top status-header line in QA screenshots, STA-1496).
// The bytes are still logged to the file and surfaced in the in-app error
// overlay, so suppressing the terminal copy loses nothing while the TUI is up.
//
// Defaults to "forward" so diagnostics print normally before the TUI mounts and
// after it tears down. cli.tsx flips it off when it enters the alt screen and
// back on during teardown (see setStderrTerminalPassthrough call sites).
let stderrTerminalPassthrough = true;

export function setStderrTerminalPassthrough(enabled: boolean): void {
	stderrTerminalPassthrough = enabled;
}

export function getStderrTerminalPassthrough(): boolean {
	return stderrTerminalPassthrough;
}

type StderrWrite = (
	chunk: Uint8Array | string,
	encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
	cb?: (err?: Error | null) => void,
) => boolean;

// Strip all ANSI escape sequences from a string
const ANSI_RE =
	/[\u001B\u009B][[\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~lh]/g;

function isStderrNoise(text: string): boolean {
	return text.replace(ANSI_RE, '').trim() === '';
}

// Build the replacement for process.stderr.write. Extracted (and exported) so
// the passthrough/suppression behavior is unit-testable without mutating the
// real process.stderr. Meaningful stderr is always mirrored to `logError`; the
// raw bytes are forwarded to `originalWrite` (the terminal) only when
// `shouldPassthrough()` is true.
export function makeStderrInterceptor(
	originalWrite: StderrWrite,
	logError: (text: string) => void,
	shouldPassthrough: () => boolean,
): StderrWrite {
	return (chunk, encodingOrCb, cb) => {
		const text =
			typeof chunk === 'string'
				? chunk.trim()
				: Buffer.from(chunk).toString('utf-8').trim();
		if (text && !isStderrNoise(text)) {
			logError(text);
		}

		if (!shouldPassthrough()) {
			// Swallow the terminal write but honor the stream contract: invoke any
			// completion callback so awaiting writers don't hang, and report success.
			const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
			callback?.();
			return true;
		}

		return originalWrite(chunk, encodingOrCb, cb);
	};
}

/**
 * React reports an error an error boundary caught as console.error(error,
 * {componentStack, errorBoundary}). TuiErrorBoundary already logs those with
 * their stack, so they would count twice in the rail's errors.
 */
export function isCaughtBoundaryReport(args: readonly unknown[]): boolean {
	const info = args[1];
	return typeof info === 'object' && info !== null && 'errorBoundary' in info;
}

export function makeConsoleError(
	write: (text: string) => void,
): (...args: unknown[]) => void {
	return (...args) => {
		if (isCaughtBoundaryReport(args)) return;
		write(format(...args) + '\n');
	};
}

export function captureStderr(): void {
	if (stderrCaptured) return;
	stderrCaptured = true;

	const originalWrite = process.stderr.write.bind(
		process.stderr,
	) as StderrWrite;
	const stderrLog = createLogger('stderr');

	process.stderr.write = makeStderrInterceptor(
		originalWrite,
		text => {
			stderrLog.error(text);
		},
		() => stderrTerminalPassthrough,
	) as typeof process.stderr.write;
	// Bun's console writes straight to fd 2 rather than through
	// process.stderr.write, so OpenTUI and React errors would draw over the
	// TUI and never reach the log.
	console.error = makeConsoleError(text => process.stderr.write(text));
	console.warn = console.error;

	// Bun prints a crash report straight to fd 2 as well. While the renderer is
	// up, OpenTUI's own uncaughtException and unhandledRejection listeners
	// console.error the error and keep the process alive, so nothing crashed
	// and the error is already logged.
	// Reading an error's stack before Bun prints it changes Bun's report (frames,
	// source preview), so crashes are formatted on exit, after it has printed.
	// Exit listeners registered later can still crash, and nothing runs after
	// them to write a queued entry.
	const crashes: unknown[] = [];
	let exiting = false;
	const crashLog = createLogger('crash');
	// A failed OpenTUI session rejects each of its pending waits with the same
	// error, and none of them is awaited once the renderer is gone.
	const recorded = new WeakSet<object>();
	const recordCrash = (crash: unknown) => {
		if (typeof crash === 'object' && crash !== null) {
			if (recorded.has(crash)) return;
			recorded.add(crash);
		}

		if (exiting) crashLog.error(format(crash));
		else crashes.push(crash);
	};

	process.on('exit', () => {
		exiting = true;
		for (const crash of crashes) crashLog.error(format(crash));
	});
	process.on('uncaughtExceptionMonitor', error => {
		if (process.listenerCount('uncaughtException') > 0) return;
		recordCrash(error);
	});
	// Bun reports a bare unhandled rejection without firing the monitor, and any
	// listener here replaces its default crash. Rejecting again restores that
	// crash and its exit status. It has to happen inside the listener: Bun may
	// call it at loop shutdown, when nothing it schedules runs. The listener
	// stays until a re-rejection comes back, so every rejection of the same tick
	// is recorded.
	const reRejections = new WeakSet<Promise<unknown>>();
	const onUnhandledRejection = (reason: unknown, promise: Promise<unknown>) => {
		if (process.listenerCount('unhandledRejection') > 1) return;
		if (reRejections.has(promise)) {
			process.off('unhandledRejection', onUnhandledRejection);
			void Promise.reject(reason);
			return;
		}

		recordCrash(reason);
		reRejections.add(Promise.reject(reason));
	};

	process.on('unhandledRejection', onUnhandledRejection);
}

// Export a default logger for general use
export const logger = createLogger('app');
