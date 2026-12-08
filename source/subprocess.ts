// Every child process Pappardelle starts with Bun.spawn starts here, where it
// is given its environment.

import process from 'node:process';

export type ProcessOutput = {stdout: string; stderr: string};

/** How a child process ended, or why it never ran. */
export type ProcessOutcome =
	| ({kind: 'exited'; code: number} & ProcessOutput)
	/** Ended by a signal `runProcess` did not send. */
	| ({kind: 'signaled'; signal: NodeJS.Signals | number} & ProcessOutput)
	| ({kind: 'timed-out'} & ProcessOutput)
	| ({kind: 'output-too-large'} & ProcessOutput)
	| {kind: 'not-found'}
	/** The executable is there and could not be started. */
	| {kind: 'spawn-failed'; error: Error};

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
};

// A child that cleans up on SIGTERM (git drops its lock files) gets this long.
const KILL_GRACE_MS = 1000;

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
	const env = options.env ?? process.env;
	let child;
	try {
		child = Bun.spawn([command, ...args], {
			cwd: options.cwd,
			env,
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		});
	} catch (error) {
		return spawnFailure(error, command, env, options.cwd);
	}

	let hasExited = false;
	let stopped: 'timed-out' | 'output-too-large' | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const stop = (why: 'timed-out' | 'output-too-large') => {
		// Something the child started can hold its pipes open after it is gone.
		void stdout.cancel();
		void stderr.cancel();
		if (hasExited && why === 'timed-out') return;
		stopped ??= why;
		child.kill('SIGTERM');
		killTimer ??= setTimeout(() => {
			child.kill('SIGKILL');
		}, KILL_GRACE_MS);
	};

	const read = (stream: ReadableStream<Uint8Array>) =>
		readText(stream, options.maxOutputBytes, () => {
			stop('output-too-large');
		});
	const stdout = read(child.stdout);
	const stderr = read(child.stderr);
	const timer =
		options.timeoutMs === undefined
			? undefined
			: setTimeout(() => {
					stop('timed-out');
				}, options.timeoutMs);
	await child.exited;
	hasExited = true;
	const output = {stdout: await stdout.text, stderr: await stderr.text};
	clearTimeout(timer);
	clearTimeout(killTimer);
	if (stopped) return {kind: stopped, ...output};
	return child.exitCode === null
		? {kind: 'signaled', signal: child.signalCode!, ...output}
		: {kind: 'exited', code: child.exitCode, ...output};
}

function readText(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number | undefined,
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

			read += decoder.decode(value, {stream: true});
		}
	})();
	return {text, cancel: async () => reader.cancel()};
}

function spawnFailure(
	error: unknown,
	command: string,
	env: NodeJS.ProcessEnv,
	cwd: string | undefined,
): ProcessOutcome {
	const failure = error instanceof Error ? error : new Error(String(error));
	// A directory to run in that is gone is ENOENT as well.
	const isMissing =
		(failure as NodeJS.ErrnoException).code === 'ENOENT' &&
		Bun.which(command, {PATH: env['PATH'] ?? '', cwd}) === null;
	return isMissing
		? {kind: 'not-found'}
		: {kind: 'spawn-failed', error: failure};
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
