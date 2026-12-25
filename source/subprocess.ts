// Every child process Pappardelle starts is started here, where it is given
// its environment.

import {Buffer} from 'node:buffer';
import process from 'node:process';
import type {FileSink} from 'bun';

export type ProcessOutput = {stdout: string; stderr: string};

/** How a child process ended, or why it never ran. */
export type ProcessOutcome =
	| ({kind: 'exited'; code: number} & ProcessOutput)
	/** Ended by a signal that was not this module's timeout or output limit: someone else's, or the caller's abort. */
	| ({kind: 'signaled'; signal: NodeJS.Signals | number} & ProcessOutput)
	| ({kind: 'timed-out'; timeoutMs: number} & ProcessOutput)
	| ({kind: 'output-too-large'; stream: 'stdout' | 'stderr'} & ProcessOutput)
	| {kind: 'not-found'}
	/** The executable is there and could not be started. */
	| {kind: 'spawn-failed'; error: Error};

type SpawnFailure = Extract<
	ProcessOutcome,
	{kind: 'not-found' | 'spawn-failed'}
>;

export type ProcessOptions = {
	cwd?: string;
	/**
	 * `process.env` as it is at the call when absent. Left to itself, Bun gives
	 * a child the environment this process started with and looks the
	 * executable up on that PATH, whatever was set or deleted since.
	 */
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	/** For stdout and for stderr. */
	maxOutputBytes?: number;
	/** Written to the child's stdin, which is then closed. */
	input?: string;
	/**
	 * An abort reads as `signaled` with SIGTERM, whether it came before the
	 * child was started, when none is, or while it ran.
	 */
	signal?: AbortSignal;
	/**
	 * A session of its own, so the terminal's signals don't reach the child
	 * and its process group can be signalled as one.
	 */
	detached?: boolean;
	/**
	 * `discard` reads what the child writes and drops it. `ignore` gives the
	 * child nothing to write to, so the outcome doesn't wait for a process the
	 * child left behind holding its output. Both leave stdout and stderr ''.
	 */
	output?: 'collect' | 'discard' | 'ignore';
	/** Called with the child's pid once it has started. */
	onStarted?: (pid: number) => void;
};

// A child that cleans up on SIGTERM (git drops its lock files) gets this long.
export const KILL_GRACE_MS = 1000;

/**
 * Signals a child started with `detached`, and everything it started, as one
 * process group; the child alone when it has no group of its own.
 */
export function signalGroup(
	child: {pid: number; kill(signal?: NodeJS.Signals): void},
	signal: NodeJS.Signals,
): void {
	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

/**
 * Ends the process group a `detached` child leads, by the child's pid:
 * SIGTERM, then SIGKILL for what is left after the grace. The leader can go
 * at once and leave behind something that ignores SIGTERM, so it is the
 * group that is waited for.
 */
export async function endGroup(pid: number): Promise<void> {
	const signal = (name: NodeJS.Signals | 0) => {
		try {
			process.kill(-pid, name);
			return true;
		} catch {
			return false;
		}
	};

	if (!signal('SIGTERM')) return;
	const deadline = performance.now() + KILL_GRACE_MS;
	while (performance.now() < deadline) {
		await Bun.sleep(20);
		if (!signal(0)) return;
	}

	signal('SIGKILL');
}

/**
 * Runs `command` with no stdin and resolves once it has exited and its
 * output is read, so a resolved call has left no child behind. Never rejects.
 *
 * The child is started before the first await: a caller that does not wait
 * has still started it.
 */
export async function runProcess(
	command: string,
	args: readonly string[],
	options: ProcessOptions = {},
): Promise<ProcessOutcome> {
	if (options.signal?.aborted) return ABORTED;
	const env = options.env ?? process.env;
	const {output = 'collect'} = options;
	const outputTo = output === 'ignore' ? 'ignore' : 'pipe';
	let child;
	try {
		child = Bun.spawn([command, ...args], {
			cwd: options.cwd,
			env,
			detached: options.detached,
			signal: options.signal,
			stdin:
				options.input === undefined ? 'ignore' : Buffer.from(options.input),
			stdout: outputTo,
			stderr: outputTo,
		});
	} catch (error) {
		return spawnFailure(error, command, env, options.cwd);
	}

	options.onStarted?.(child.pid);
	let hasExited = false;
	let stopped: 'timed-out' | 'output-too-large' | undefined;
	let overflowed: 'stdout' | 'stderr' = 'stdout';
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let groupEnding: Promise<void> | undefined;
	const end = () => {
		if (options.detached) {
			groupEnding ??= endGroup(child.pid);
			return;
		}

		child.kill('SIGTERM');
		killTimer ??= setTimeout(() => {
			child.kill('SIGKILL');
		}, KILL_GRACE_MS);
	};

	// Bun's own abort ends only the child, not what it started.
	const abortGroup = () => {
		void stdout?.cancel();
		void stderr?.cancel();
		end();
	};

	if (options.detached) options.signal?.addEventListener('abort', abortGroup);
	const stop = (why: 'timed-out' | 'output-too-large') => {
		// Something the child started can hold its pipes open after it is gone.
		void stdout?.cancel();
		void stderr?.cancel();
		if (hasExited && why === 'timed-out') {
			if (options.detached) end();
			return;
		}

		stopped ??= why;
		end();
	};

	const read = (
		stream: ReadableStream<Uint8Array> | undefined,
		name: 'stdout' | 'stderr',
	) =>
		stream &&
		readText(
			stream,
			{maxBytes: options.maxOutputBytes, keep: output === 'collect'},
			() => {
				if (!stopped) overflowed = name;
				stop('output-too-large');
			},
		);
	const stdout = read(child.stdout, 'stdout');
	const stderr = read(child.stderr, 'stderr');
	const timer =
		options.timeoutMs === undefined
			? undefined
			: setTimeout(() => {
					stop('timed-out');
				}, options.timeoutMs);
	await child.exited;
	hasExited = true;
	const written = {
		stdout: (await stdout?.text) ?? '',
		stderr: (await stderr?.text) ?? '',
	};
	options.signal?.removeEventListener('abort', abortGroup);
	await groupEnding;
	clearTimeout(timer);
	clearTimeout(killTimer);
	if (stopped === 'output-too-large')
		return {kind: stopped, stream: overflowed, ...written};
	if (stopped)
		return {kind: stopped, timeoutMs: options.timeoutMs!, ...written};
	return child.exitCode === null
		? {kind: 'signaled', signal: child.signalCode!, ...written}
		: {kind: 'exited', code: child.exitCode, ...written};
}

const DEADLY_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

const tiedCalls = new Set<{
	abort: AbortController;
	ended: Promise<ProcessOutcome>;
}>();
/** Set while a signal waits for the tied calls to end. */
let dying: Promise<void> | undefined;

/**
 * Runs a command as `runProcess` does, in a process group of its own that
 * doesn't outlive this process: a signal this process would die of ends the
 * group first. The call doesn't return meanwhile, so its caller can't take the
 * outcome for the command's own and carry on.
 */
export async function runTiedProcess(
	command: string,
	args: readonly string[],
	options: Omit<ProcessOptions, 'detached' | 'signal'> = {},
): Promise<ProcessOutcome> {
	if (dying) await dying;
	const abort = new AbortController();
	const call = {
		abort,
		ended: runProcess(command, args, {
			...options,
			detached: true,
			signal: abort.signal,
		}),
	};
	if (tiedCalls.size === 0)
		for (const signal of DEADLY_SIGNALS) process.on(signal, endTiedCalls);
	tiedCalls.add(call);
	const outcome = await call.ended;
	if (dying) await dying;
	tiedCalls.delete(call);
	if (tiedCalls.size === 0) stopListening();
	return outcome;
}

function stopListening(): void {
	for (const signal of DEADLY_SIGNALS) process.off(signal, endTiedCalls);
}

function endTiedCalls(signal: NodeJS.Signals): void {
	// With another listener, this process doesn't die of the signal. The
	// logger's is no such listener: it has removed itself by now.
	if (dying || process.listenerCount(signal) > 1) return;
	dying = (async () => {
		await Promise.all(
			[...tiedCalls].map(async ({abort, ended}) => {
				abort.abort();
				await ended;
			}),
		);
		// Not before: a second signal would kill this process while a command
		// that ignores SIGTERM still waits for its SIGKILL.
		stopListening();
		tiedCalls.clear();
		dying = undefined;
		process.kill(process.pid, signal);
	})();
}

export type SyncProcessOptions = {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/**
	 * The child gets SIGTERM and is waited for. One that ignores it holds the
	 * call: a blocked process can run no timer to send SIGKILL after.
	 */
	timeoutMs?: number;
	/** Written to the child's stdin, which is then closed. */
	input?: string;
	/** `inherit` hands the child this process's terminal to read. */
	stdin?: 'ignore' | 'inherit';
	/** `inherit` lets the child write to this process's terminal. */
	output?: 'collect' | 'inherit' | 'ignore';
};

/**
 * Runs a command and blocks until it has ended. Nothing else in this process
 * runs meanwhile, so it is for where nothing is drawn or the child has the
 * terminal. Never throws.
 */
export function runProcessSync(
	command: string,
	args: readonly string[],
	options: SyncProcessOptions = {},
): ProcessOutcome {
	const env = options.env ?? process.env;
	const {output = 'collect'} = options;
	const outputTo = output === 'collect' ? 'pipe' : output;
	let child;
	try {
		child = Bun.spawnSync([command, ...args], {
			cwd: options.cwd,
			env,
			timeout: options.timeoutMs,
			stdin:
				options.input === undefined
					? (options.stdin ?? 'ignore')
					: Buffer.from(options.input),
			stdout: outputTo,
			stderr: outputTo,
		});
	} catch (error) {
		return spawnFailure(error, command, env, options.cwd);
	}

	const written = {
		stdout: child.stdout?.toString() ?? '',
		stderr: child.stderr?.toString() ?? '',
	};
	if (child.exitedDueToTimeout)
		return {kind: 'timed-out', timeoutMs: options.timeoutMs!, ...written};
	return child.exitCode === null
		? {kind: 'signaled', signal: child.signalCode as NodeJS.Signals, ...written}
		: {kind: 'exited', code: child.exitCode, ...written};
}

const ABORTED: ProcessOutcome = {
	kind: 'signaled',
	signal: 'SIGTERM',
	stdout: '',
	stderr: '',
};

function readText(
	stream: ReadableStream<Uint8Array>,
	{maxBytes, keep}: {maxBytes: number | undefined; keep: boolean},
	onTooLarge: () => void,
): {text: Promise<string>; cancel: () => Promise<void>} {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	const text = (async () => {
		let read = '';
		let bytes = 0;
		for (;;) {
			const {done, value} = await reader.read();
			if (done) return read + decoder.decode();
			bytes += value.byteLength;
			if (maxBytes !== undefined && bytes > maxBytes) {
				onTooLarge();
				return read + decoder.decode();
			}

			if (keep) read += decoder.decode(value, {stream: true});
		}
	})();
	return {text, cancel: async () => reader.cancel()};
}

function spawnFailure(
	error: unknown,
	command: string,
	env: NodeJS.ProcessEnv,
	cwd: string | undefined,
): SpawnFailure {
	const failure = error instanceof Error ? error : new Error(String(error));
	// A directory to run in that is gone is ENOENT as well.
	const isMissing =
		(failure as NodeJS.ErrnoException).code === 'ENOENT' &&
		Bun.which(command, {PATH: env['PATH'] ?? '', cwd}) === null;
	return isMissing
		? {kind: 'not-found'}
		: {kind: 'spawn-failed', error: failure};
}

export function succeeded(
	outcome: ProcessOutcome,
): outcome is Extract<ProcessOutcome, {kind: 'exited'}> & {code: 0} {
	return outcome.kind === 'exited' && outcome.code === 0;
}

export function neverStarted(outcome: ProcessOutcome): outcome is SpawnFailure {
	return outcome.kind === 'not-found' || outcome.kind === 'spawn-failed';
}

/** The code a command exited with; null when it didn't run to an exit. */
export function exitCode(outcome: ProcessOutcome): number | null {
	return outcome.kind === 'exited' ? outcome.code : null;
}

/**
 * What a runner that resolves a command's stdout throws for any outcome but
 * exit 0. Its readers branch on the outcome.
 */
export class ProcessError extends Error {
	readonly outcome: ProcessOutcome;

	constructor(
		command: string,
		args: readonly string[],
		outcome: ProcessOutcome,
	) {
		super(commandFailedMessage(command, args, outcome));
		this.outcome = outcome;
	}
}

/** Whether an error is a command that was stopped at its timeout. */
export function isTimeout(error: unknown): boolean {
	return error instanceof ProcessError && error.outcome.kind === 'timed-out';
}

/** The stdout of a command that exited 0. Anything else throws a ProcessError. */
export async function readProcess(
	command: string,
	args: readonly string[],
	options: ProcessOptions = {},
): Promise<string> {
	return stdoutOf(command, args, await runProcess(command, args, options));
}

/** For a caller that has already branched on the outcomes it handles. */
export function stdoutOf(
	command: string,
	args: readonly string[],
	outcome: ProcessOutcome,
): string {
	if (succeeded(outcome)) return outcome.stdout;
	throw new ProcessError(command, args, outcome);
}

/**
 * The wording the rail's error list and the CLI print for a failed command:
 * that of Bun's node:child_process, except a timeout, which it words only as
 * "Command failed" and so reads the same as a command that exited non-zero.
 */
export function commandFailedMessage(
	command: string,
	args: readonly string[],
	outcome: ProcessOutcome,
): string {
	switch (outcome.kind) {
		case 'not-found': {
			return command.includes('/')
				? `ENOENT: no such file or directory, posix_spawn '${command}'`
				: `Executable not found in $PATH: "${command}"`;
		}

		case 'spawn-failed': {
			return outcome.error.message;
		}

		case 'output-too-large': {
			return `${outcome.stream} maxBuffer length exceeded`;
		}

		case 'timed-out': {
			const failed = `${[command, ...args].join(' ')} timed out after ${outcome.timeoutMs / 1000} s`;
			return outcome.stderr ? `${failed}\n${outcome.stderr}` : failed;
		}

		case 'exited':
		case 'signaled': {
			const failed = `Command failed: ${[command, ...args].join(' ')}`;
			return outcome.stderr ? `${failed}\n${outcome.stderr}` : failed;
		}
	}
}

/**
 * A piped stream's text as it arrives, until it ends or `signal` aborts. A
 * read still waiting holds this process up.
 */
export async function* textChunks(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<string> {
	const reader = stream.getReader();
	signal?.addEventListener('abort', () => {
		void reader.cancel().catch(() => {});
	});
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const {done, value} = await reader.read();
			if (done) break;
			yield decoder.decode(value, {stream: true});
		}

		const rest = decoder.decode();
		if (rest) yield rest;
	} finally {
		// Cancelling a stream that failed rejects with the failure the read
		// already threw.
		void reader.cancel().catch(() => {});
	}
}

/** A number is a descriptor of this process's for the child to use. */
type Stdio = 'pipe' | 'inherit' | 'ignore' | number;

export type ProcessStart<Started> =
	| {kind: 'started'; process: Started}
	| SpawnFailure;

/**
 * Starts a child that is streamed or outlives the call, and hands back Bun's
 * handle on it. Nothing is attached to a stream the caller doesn't name.
 */
export function startProcess<
	In extends Stdio = 'ignore',
	Out extends Stdio = 'ignore',
	Err extends Stdio = 'ignore',
>(
	command: string,
	args: readonly string[],
	options: {
		cwd?: string;
		env?: NodeJS.ProcessEnv;
		detached?: boolean;
		stdin?: In;
		stdout?: Out;
		stderr?: Err;
		/** A pseudo-terminal for stdin, stdout and stderr, in place of those. */
		terminal?: Bun.TerminalOptions;
		/** Messages from a child that is a bun, which it sends with process.send. */
		ipc?: (message: unknown) => void;
	} = {},
): ProcessStart<Bun.Subprocess<In, Out, Err>> {
	const env = options.env ?? process.env;
	try {
		return {
			kind: 'started',
			process: Bun.spawn([command, ...args], {
				cwd: options.cwd,
				env,
				detached: options.detached,
				stdin: options.stdin ?? ('ignore' as In),
				stdout: options.stdout ?? ('ignore' as Out),
				stderr: options.stderr ?? ('ignore' as Err),
				terminal: options.terminal,
				ipc: options.ipc,
			}),
		};
	} catch (error) {
		return spawnFailure(error, command, env, options.cwd);
	}
}

/** The child, or a throw saying why it never started. */
export function requireStarted<Started>(start: ProcessStart<Started>): Started {
	if (start.kind === 'started') return start.process;
	throw new Error(processFailure(start));
}

/**
 * Starts a child that outlives this process: a session of its own, nothing
 * of this process attached, and not a reason for this process to stay up.
 */
export function startDetached(
	command: string,
	args: readonly string[],
	options: {cwd?: string; env?: NodeJS.ProcessEnv} = {},
): ProcessStart<Bun.Subprocess<'ignore', 'ignore', 'ignore'>> {
	const started = startProcess(command, args, {...options, detached: true});
	if (started.kind === 'started') started.process.unref();
	return started;
}

export type StdinWrite = {kind: 'written'} | {kind: 'closed'; error: Error};

/**
 * Never rejects. `written` is not delivery: a sink whose child has been
 * reaped, or that already failed, takes writes and drops them, so the child's
 * exit is what says it is gone.
 */
export async function writeStdin(
	stdin: FileSink,
	text: string,
): Promise<StdinWrite> {
	try {
		// Flushed before the first await: a flush a tick later reports a write
		// the closed pipe refused as written.
		await Promise.all([stdin.write(text), stdin.flush()]);
		return {kind: 'written'};
	} catch (error) {
		// On a pipe, a refused write means the child closed its end.
		return {
			kind: 'closed',
			error: error instanceof Error ? error : new Error(String(error)),
		};
	}
}

/** Why a command did not succeed, for a log line or a failure's reason. */
export function processFailure(outcome: ProcessOutcome): string {
	switch (outcome.kind) {
		case 'exited': {
			return outcome.stderr.trim() || `exited ${outcome.code}`;
		}

		case 'signaled': {
			return outcome.stderr.trim() || `ended by ${outcome.signal}`;
		}

		case 'timed-out': {
			return 'timed out';
		}

		case 'output-too-large': {
			return 'wrote more output than allowed';
		}

		case 'not-found': {
			return 'not installed';
		}

		case 'spawn-failed': {
			return outcome.error.message;
		}
	}
}
