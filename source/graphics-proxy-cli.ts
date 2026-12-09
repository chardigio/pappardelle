// Runs a companion pane's command on a pty of its own and passes its output
// on with inline image uploads turned into file uploads, so the inner tmux
// parses a path instead of every frame's pixels, whether or not the pane is
// shown. With no terminal that reads the files, the output only goes through.

import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {constants} from 'node:os';
import process from 'node:process';
import {GRAPHICS_FILES} from './companion-graphics-env.ts';
import {GraphicsStream} from './graphics-stream.ts';
import {FileTransfers, frameFileWriter} from './pane-frame-file-transfer.ts';
import {PROGRAM_TTY_OPTION} from './proxied-program.ts';
import {PtyProcess, windowSize} from './pty.ts';
import {createLogger} from './logger.ts';
import {tmuxArgv} from './tmux-argv.ts';

const log = createLogger('graphics-proxy');

const STDIN = 0;
const command = process.argv.slice(2);
if (command[0] === '--') command.shift();

const files = process.env[GRAPHICS_FILES] ? frameFileWriter() : undefined;
const stream = files
	? new GraphicsStream(new FileTransfers(files.write))
	: undefined;

function finish(status: number): never {
	files?.dispose();
	stty('sane');
	// eslint-disable-next-line unicorn/no-process-exit
	process.exit(status);
}

// eslint-disable-next-line prefer-const -- set once the handlers below are in
let program: PtyProcess | undefined;

// The program leads a session of its own, so a pane closed or respawned
// hangs up only this process until it passes that on. A server that ends
// can close the pane's terminal before its hangup arrives, and an
// interactive shell waiting on a foreground job misses the hangup its own
// terminal sends. On Linux a closed terminal also fails this process's writes.
// The handlers go in before the program starts: a hangup that arrived before
// them would end this process and leave the program running.
let hangingUp = false;
async function hangUp(
	signal: 'SIGHUP' | 'SIGTERM',
	why: string,
): Promise<void> {
	if (hangingUp) return;
	hangingUp = true;
	log.debug(`${why}: passing ${signal} on to session ${program?.pid}`);
	await program?.kill(signal);
	finish(128 + constants.signals[signal]);
}

for (const signal of ['SIGHUP', 'SIGTERM'] as const)
	process.on(signal, () => {
		void hangUp(signal, signal);
	});
process.stdin.on('end', () => {
	void hangUp('SIGHUP', 'terminal input ended');
});
process.stdin.on('error', () => {
	void hangUp('SIGHUP', 'terminal input failed');
});
process.stdout.on('error', () => {
	void hangUp('SIGHUP', 'terminal output failed');
});
// Nothing else hangs the program up if this process dies.
for (const event of ['uncaughtException', 'unhandledRejection'] as const)
	process.on(event, (error: unknown) => {
		log.error(
			'Graphics proxy failed',
			error instanceof Error ? error : undefined,
		);
		void hangUp('SIGHUP', event);
	});

// The program's own pty does its echo and line editing.
const stty = (...modes: string[]) =>
	spawnSync('stty', modes, {stdio: ['inherit', 'ignore', 'ignore']});
stty('raw', '-echo');

program = new PtyProcess(
	command,
	windowSize(STDIN) ?? {rows: 24, cols: 80, xPixels: 0, yPixels: 0},
	bytes => process.stdout.write(rewrite(bytes)),
);
if (process.env['TMUX_PANE'])
	Bun.spawn(
		[
			'tmux',
			...tmuxArgv([
				'set-option',
				'-p',
				'-t',
				process.env['TMUX_PANE'],
				PROGRAM_TTY_OPTION,
				program.ttyName,
			]),
		],
		{stdio: ['ignore', 'ignore', 'ignore']},
	);
program.pipeFrom(process.stdin);
process.on('SIGWINCH', () => {
	const size = windowSize(STDIN);
	if (size) program.resize(size);
});

// The program's output goes on as it came rather than not at all.
function rewrite(bytes: Buffer): Buffer {
	if (!stream) return bytes;
	try {
		return Buffer.from(stream.rewrite(bytes.toString('latin1')), 'latin1');
	} catch {
		return bytes;
	}
}

const status = await program.exited;
// A hangup in progress finishes once what the program started is gone too.
if (!hangingUp) finish(status);
