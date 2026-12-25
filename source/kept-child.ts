// A child process kept running for as long as its owner: started again each
// time it ends, talked to through its stdin and stdout, a line at a time.

import {LineReader} from './line-socket.ts';
import type {createLogger} from './logger.ts';
import {restartBackoff, type RestartBackoffPolicy} from './restart-backoff.ts';
import {
	processFailure,
	startProcess,
	textChunks,
	writeStdin,
} from './subprocess.ts';

const RESTART: RestartBackoffPolicy = {
	initialMs: 5000,
	maxMs: 60_000,
	resetAfterMs: 60_000,
};

export type KeptChild = {
	/**
	 * Sends a line, or keeps it for the next child while none runs. One the
	 * child refuses is not sent again: that child is exiting.
	 */
	write(line: string): void;
	/**
	 * Ends the child for good and lets go of it at once: neither it nor what
	 * still holds its output keeps this process up.
	 */
	stop(): void;
};

export function keepChild(options: {
	/** Names it in `log`, whose tag the rail shows beside a warning. */
	name: string;
	log: Pick<ReturnType<typeof createLogger>, 'warn'>;
	/** Called for each start, so its arguments can follow what was read. */
	command: () => readonly [string, ...string[]];
	cwd?: string;
	onLine: (line: string) => void;
	/** After its last line, unless it was stopped. */
	onEnd?: () => void;
	/** `close-stdin` leaves the child to finish what it is doing. */
	stopBy: 'close-stdin' | 'kill';
	restart?: RestartBackoffPolicy;
}): KeptChild {
	const {
		name,
		log,
		command,
		cwd,
		onLine,
		onEnd,
		stopBy,
		restart = RESTART,
	} = options;
	const backoff = restartBackoff(restart);
	let stopped = false;
	let running: Bun.Subprocess<'pipe', 'pipe', 'ignore'> | null = null;
	// Something the child started can hold its output open after it exits, so
	// the read is let go on its own.
	let reading: AbortController | null = null;
	let waiting: string[] = [];

	const follow = async (
		output: ReadableStream<Uint8Array>,
		signal: AbortSignal,
	) => {
		const lines = new LineReader();
		try {
			for await (const chunk of textChunks(output, signal))
				for (const line of lines.feed(chunk)) if (!stopped) onLine(line);
		} catch (error) {
			// A read can fail as the child dies; its exit still starts it again.
			log.warn(`${name}: stopped reading its output`, error as Error);
		}
	};

	const startAgain = (startedAt: number, why: string) => {
		const wait = backoff.delay(Date.now() - startedAt);
		log.warn(`${name} ${why}; starting again in ${wait / 1000}s`);
		setTimeout(() => {
			if (!stopped) start();
		}, wait).unref();
	};

	const start = () => {
		const startedAt = Date.now();
		const [file, ...args] = command();
		const launched = startProcess(file, args, {
			cwd,
			stdin: 'pipe',
			stdout: 'pipe',
		});
		if (launched.kind !== 'started') {
			startAgain(startedAt, `could not start: ${processFailure(launched)}`);
			return;
		}

		const child = launched.process;
		running = child;
		reading = new AbortController();
		for (const line of waiting) void writeStdin(child.stdin, line);
		waiting = [];
		const exited = child.exited.then(() => {
			running = null;
		});
		void Promise.all([exited, follow(child.stdout, reading.signal)]).then(
			() => {
				if (stopped) return;
				onEnd?.();
				startAgain(startedAt, `ended (${child.signalCode ?? child.exitCode})`);
			},
		);
	};

	start();
	return {
		write(line) {
			const text = `${line}\n`;
			if (running) void writeStdin(running.stdin, text);
			else waiting.push(text);
		},
		stop() {
			stopped = true;
			if (stopBy === 'kill') running?.kill();
			else void running?.stdin.end();
			running?.unref();
			reading?.abort();
		},
	};
}
