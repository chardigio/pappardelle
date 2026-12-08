import {ProcessError, startProcess, textChunks} from './subprocess.ts';
import {tmuxArgv} from './tmux-argv.ts';

// A tmux command sent over a long-lived control-mode client costs tens of
// microseconds; the same command as its own `tmux` process costs about two
// milliseconds, and the attach path chains a dozen of them.

type Pending = {
	resolve: (stdout: string) => void;
	reject: (error: Error) => void;
	command: string;
	output: string[];
};

// tmux answers each command of a list separately and drops the rest of a
// list at the first failure, so every list sent ends by printing this: its
// reply, or a failure before it, is where the list's answer ends.
const REPLY_END = 'pappardelle-control-reply-end';

/** One argument as tmux's command parser reads it back unchanged. */
export function quoteTmuxArgument(value: string): string {
	return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

// Commands that hold a client's command queue until something else happens,
// or that end the server or client the queue runs on.
const HELD_COMMANDS = new Set([
	'attach-session',
	'attach',
	'command-prompt',
	'confirm-before',
	'detach-client',
	'display-popup',
	'kill-server',
	'run-shell',
]);

/**
 * The command list as one control-mode line, or undefined when it has to run
 * as a process: a control client reads one line per command list and runs
 * them in order, so a command that waits would hold every later one.
 */
export function controlCommandLine(
	args: readonly string[],
): string | undefined {
	if (args.some(arg => /[\n\r\0]/.test(arg))) return undefined;
	let start = 0;
	for (let index = 0; index <= args.length; index++) {
		if (index < args.length && args[index] !== ';') continue;
		const command = args.slice(start, index);
		start = index + 1;
		const name = command[0];
		if (name === undefined || HELD_COMMANDS.has(name)) return undefined;
		if (
			name === 'wait-for' &&
			!command.includes('-S') &&
			!command.includes('-U')
		)
			return undefined;
	}

	return args
		.map(arg => (arg === ';' ? ';' : quoteTmuxArgument(arg)))
		.join(' ');
}

/**
 * The failure a `tmux` process would have reported for the same command, so
 * a caller reads tmux's answer the same way whichever carried the command.
 */
function commandError(command: string, stdout: string, stderr: string): Error {
	return new ProcessError('tmux', [command], {
		kind: 'exited',
		code: 1,
		stdout,
		stderr: `${stderr}\n`,
	});
}

/**
 * A command was queued on a client that never came up, so tmux has not run
 * it and it is safe to run another way.
 */
export class ControlClientNeverStarted extends Error {}

export class TmuxControlClient {
	private readonly pending: Pending[] = [];
	private buffer = '';
	private block: string[] | undefined;
	private blockNumber = '';
	// The client's own command list reports before any command sent: one
	// reply for each command in it.
	private startReplies: number;
	private closed = false;
	private readonly child: Bun.Subprocess<'pipe', 'pipe', 'ignore'> | undefined;

	constructor(tmuxArgs: string[], options: {cwd: string}) {
		this.startReplies = 1 + tmuxArgs.filter(arg => arg === ';').length;
		const started = startProcess('tmux', tmuxArgv(tmuxArgs), {
			cwd: options.cwd,
			stdin: 'pipe',
			stdout: 'pipe',
		});
		if (started.kind !== 'started') {
			this.closed = true;
			return;
		}

		this.child = started.process;
		void this.child.exited.then(this.lost);
		// Bun keeps the process alive for a read that began while the child
		// was held, even once it is let go.
		this.hold(false);
		void this.follow(this.child.stdout);
	}

	private readonly lost = () => {
		this.close(new Error('tmux control client closed'));
	};

	private async follow(replies: ReadableStream<Uint8Array>): Promise<void> {
		try {
			for await (const chunk of textChunks(replies)) this.read(chunk);
		} catch {
			this.lost();
		}
	}

	// An idle client is never the reason the process stays alive; one with a
	// reply outstanding is.
	private hold(busy: boolean): void {
		if (busy) this.child?.ref();
		else this.child?.unref();
	}

	get usable(): boolean {
		return !this.closed;
	}

	async run(command: string): Promise<string> {
		const {child} = this;
		if (this.closed || !child) throw new Error('tmux control client closed');
		return new Promise((resolve, reject) => {
			this.pending.push({resolve, reject, command, output: []});
			this.hold(true);
			try {
				child.stdin.write(
					`${command} ; display-message -p ${quoteTmuxArgument(REPLY_END)}\n`,
				);
				void Promise.resolve(child.stdin.flush()).catch(this.lost);
			} catch {
				this.lost();
			}
		});
	}

	stop(): void {
		this.close(new Error('tmux control client stopped'));
		this.child?.kill();
	}

	private close(reason: Error): void {
		if (this.closed) return;
		this.closed = true;
		const failure =
			this.startReplies > 0
				? new ControlClientNeverStarted(reason.message)
				: reason;
		for (const {reject} of this.pending.splice(0)) reject(failure);
		this.hold(false);
	}

	private read(chunk: string): void {
		this.buffer += chunk;
		for (;;) {
			const end = this.buffer.indexOf('\n');
			if (end === -1) return;
			const line = this.buffer.slice(0, end);
			this.buffer = this.buffer.slice(end + 1);
			this.line(line);
		}
	}

	private line(line: string): void {
		if (this.block === undefined) {
			// Anything else outside a reply is a notification nobody asked for.
			const begin = /^%begin \d+ (\d+) \d+$/.exec(line);
			if (begin) {
				this.block = [];
				this.blockNumber = begin[1]!;
			}

			return;
		}

		// Output can itself start with `%`, as a pane id does, so only the
		// guard carrying this reply's number ends it.
		const end = /^%(end|error) \d+ (\d+) \d+$/.exec(line);
		if (end?.[2] !== this.blockNumber) {
			this.block.push(line);
			return;
		}

		const output = this.block;
		this.block = undefined;
		if (this.startReplies > 0) {
			if (end[1] === 'error') this.stop();
			else this.startReplies--;
			return;
		}

		const reply = this.pending[0];
		if (!reply) return;
		const failed = end[1] === 'error';
		if (!failed && !(output.length === 1 && output[0] === REPLY_END)) {
			reply.output.push(...output);
			return;
		}

		this.pending.shift();
		if (this.pending.length === 0) this.hold(false);
		const stdout =
			reply.output.length > 0 ? `${reply.output.join('\n')}\n` : '';
		if (failed)
			reply.reject(commandError(reply.command, stdout, output.join('\n')));
		else reply.resolve(stdout);
	}
}
