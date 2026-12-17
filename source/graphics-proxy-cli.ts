// Runs a companion pane's command on a pty of its own and passes its output
// on with inline image uploads turned into file uploads, so the inner tmux
// parses a path instead of every frame's pixels, whether or not the pane is
// shown. With no terminal that reads the files, the output only goes through.

import {Buffer} from 'node:buffer';
import {constants} from 'node:os';
import process from 'node:process';
import {GRAPHICS_FILES} from './companion-graphics-env.ts';
import {GraphicsStream} from './graphics-stream.ts';
import {FileTransfers, frameFileWriter} from './pane-frame-file-transfer.ts';
import {PROGRAM_TTY_OPTION} from './proxied-program.ts';
import {loadPty, PtyProcess, setTerminalModes, windowSize} from './pty.ts';
import {runProcess} from './subprocess.ts';
import {createLogger} from './logger.ts';
import {inOrder} from './in-order.ts';
import {tmuxArgv} from './tmux-argv.ts';

const log = createLogger('graphics-proxy');

const STDIN = 0;
const command = process.argv.slice(2);
if (command[0] === '--') command.shift();

const files = process.env[GRAPHICS_FILES] ? await frameFileWriter() : undefined;
process.on('exit', () => files?.dispose());
const stream = files
	? new GraphicsStream(new FileTransfers(files.write))
	: undefined;
const inTurn = inOrder();
let written: Promise<unknown> = Promise.resolve();

// The hangup handlers below go in before the program starts.
const started: {program?: PtyProcess} = {};

async function finish(status: number): Promise<void> {
	await written;
	await started.program?.close();
	process.stdin.pause();
	setTerminalModes('sane');
	process.exitCode = status;
}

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
	log.debug(`${why}: passing ${signal} on to session ${started.program?.pid}`);
	await started.program?.kill(signal);
	await finish(128 + constants.signals[signal]);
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

/** The pane closes with this process, so the reason stays on it until a key is pressed. */
async function showFailure(error: unknown): Promise<void> {
	log.error(
		'Could not load the pty library',
		error instanceof Error ? error : undefined,
	);
	setTerminalModes('raw', '-echo');
	process.stdout.write(
		`Pappardelle could not start this pane: ${error instanceof Error ? error.message : String(error)}\r\nPress a key to close it.\r\n`,
	);
	await new Promise(resolve => {
		process.stdin.once('data', resolve);
	});
	return finish(1);
}

function runProgram(): void {
	// Hung up while the pty library loaded: there is nobody to run it for.
	if (hangingUp) return;
	setTerminalModes('raw', '-echo');

	const program = new PtyProcess(
		command,
		windowSize(STDIN) ?? {rows: 24, cols: 80, xPixels: 0, yPixels: 0},
		bytes => {
			if (!stream) {
				process.stdout.write(bytes);
				return;
			}

			written = inTurn(async () =>
				process.stdout.write(await rewrite(stream, bytes)),
			);
		},
	);
	started.program = program;
	if (process.env['TMUX_PANE'])
		void runProcess(
			'tmux',
			tmuxArgv([
				'set-option',
				'-p',
				'-t',
				process.env['TMUX_PANE'],
				PROGRAM_TTY_OPTION,
				program.ttyName,
			]),
		);
	program.pipeFrom(process.stdin);
	process.on('SIGWINCH', () => {
		const size = windowSize(STDIN);
		if (size) program.resize(size);
	});

	// Bun runs on while a top-level await is pending, and a program that
	// outlives its hangup never exits for this process to see.
	void program.exited.then(async status => {
		// A hangup in progress finishes once what the program started is gone too.
		if (!hangingUp) await finish(status);
	});
}

// The program's output goes on as it came rather than not at all.
async function rewrite(stream: GraphicsStream, bytes: Buffer): Promise<Buffer> {
	try {
		return Buffer.from(
			await stream.rewrite(bytes.toString('latin1')),
			'latin1',
		);
	} catch {
		return bytes;
	}
}

const ptyLoad = await loadPty()
	.then(() => ({kind: 'loaded'}) as const)
	.catch((error: unknown) => ({kind: 'failed', error}) as const);
if (ptyLoad.kind === 'failed') await showFailure(ptyLoad.error);
else runProgram();
