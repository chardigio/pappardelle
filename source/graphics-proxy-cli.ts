// Runs a companion pane's command on a pty of its own and passes its output
// on with inline image uploads turned into file uploads, so the inner tmux
// parses a path instead of every frame's pixels, whether or not the pane is
// shown. With no terminal that reads the files, the output only goes through.

import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {createReadStream, writeSync} from 'node:fs';
import process from 'node:process';
import {GRAPHICS_FILES} from './companion-graphics-env.ts';
import {GraphicsStream} from './graphics-stream.ts';
import {FileTransfers, frameFileWriter} from './pane-frame-file-transfer.ts';
import {exitStatus, openPty, resizePty, spawnOnPty, windowSize} from './pty.ts';

const STDIN = 0;
const command = process.argv.slice(2);
if (command[0] === '--') command.shift();

const pty = openPty(
	windowSize(STDIN) ?? {rows: 24, cols: 80, xPixels: 0, yPixels: 0},
);
const pid = spawnOnPty(pty, command);

const files = process.env[GRAPHICS_FILES] ? frameFileWriter() : undefined;
const stream = files
	? new GraphicsStream(new FileTransfers(files.write))
	: undefined;

// The program's own pty does its echo and line editing.
const stty = (...modes: string[]) =>
	spawnSync('stty', modes, {stdio: ['inherit', 'ignore', 'ignore']});
stty('raw', '-echo');

process.stdin.on('data', (chunk: Buffer) => writeSync(pty.master, chunk));
process.on('SIGWINCH', () => {
	const size = windowSize(STDIN);
	if (size) resizePty(pty, size);
});

const output = createReadStream('', {fd: pty.master, highWaterMark: 1 << 16});
output.on('data', chunk => {
	process.stdout.write(rewrite(chunk as Buffer));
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
// A master read fails once the program has closed its side; its exit is read
// from waitpid below.
output.on('error', () => undefined);

function finish(status: number): never {
	files?.dispose();
	stty('sane');
	process.exit(status);
}

// The program leads a session of its own, so a pane closed or respawned
// hangs up only this process until it passes that on.
for (const signal of ['SIGHUP', 'SIGTERM'] as const)
	process.on(signal, () => {
		try {
			process.kill(-pid, signal);
		} catch {
			// The program has already exited.
		}

		finish(128 + (signal === 'SIGHUP' ? 1 : 15));
	});

// The proxy holds the pty's other side open, so the master never reads EOF.
const timer = setInterval(() => {
	const status = exitStatus(pid);
	if (status === undefined) return;
	clearInterval(timer);
	// Lets the last of the program's output through first.
	setTimeout(() => finish(status), 50);
}, 50);
