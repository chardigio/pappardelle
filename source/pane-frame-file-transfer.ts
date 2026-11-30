// A program that animates an image (a GIF in timg, a screen recording)
// uploads every frame's pixels inline, base64 in the command, and each tmux
// above the frame parses every byte of it again before the terminal does. A
// terminal on this machine can read the pixels from a file instead, so the
// frame writes each upload to one and sends the terminal its path.

import {Buffer} from 'node:buffer';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const ESC = '\u001B';
const COMMAND = /^\u001B_G([^;\u001B]*)(?:;([^\u001B]*))?\u001B\\$/;

// The terminal reads a file when it handles the command, and a frame's
// uploads reach it in order, so a file is written again only after this many
// newer uploads have gone out.
export const FILE_RING = 16;

type Control = Map<string, string>;

function parseControl(text: string): Control {
	return new Map(
		text
			.split(',')
			.filter(Boolean)
			.map(pair => {
				const at = pair.indexOf('=');
				return [pair.slice(0, at), pair.slice(at + 1)] as [string, string];
			}),
	);
}

function formatControl(control: Control): string {
	return [...control].map(([key, value]) => `${key}=${value}`).join(',');
}

/** Whether a command starts an upload whose pixels travel in the command. */
function isInlineUpload(control: Control): boolean {
	const action = control.get('a') ?? 't';
	const medium = control.get('t') ?? 'd';
	return (action === 'T' || action === 't') && medium === 'd';
}

export type FileWriter = (index: number, bytes: Uint8Array) => string;

const DIR_PREFIX = 'pappardelle-frames-';

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/**
 * Removes the file rings of processes that are gone. A frame or proxy closed
 * with its pane is often killed before it can remove its own.
 */
export function removeAbandonedFrameFiles(dir = tmpdir()): void {
	for (const name of readdirSync(dir)) {
		const owner = /^pappardelle-frames-(\d+)-/.exec(name)?.[1];
		if (owner && !isRunning(Number(owner)))
			rmSync(path.join(dir, name), {recursive: true, force: true});
	}
}

export function frameFileWriter(): {write: FileWriter; dispose(): void} {
	removeAbandonedFrameFiles();
	const dir = mkdtempSync(path.join(tmpdir(), `${DIR_PREFIX}${process.pid}-`));
	return {
		write(index, bytes) {
			const file = path.join(dir, String(index));
			// The system's temp cleaning, or another process's sweep, may have
			// removed the directory under a long-running pane.
			mkdirSync(dir, {recursive: true});
			writeFileSync(file, bytes);
			return file;
		},
		dispose() {
			rmSync(dir, {recursive: true, force: true});
		},
	};
}

export class FileTransfers {
	private upload:
		| {control: Control; payload: string[]; commands: string[]}
		| undefined;

	private written = 0;

	constructor(private readonly write: FileWriter) {}

	/**
	 * The commands to send instead of this one: none while an inline upload's
	 * chunks are still coming, one file upload once its last chunk has, or the
	 * upload's own chunks when its file could not be written.
	 */
	rewrite(command: string): string[] {
		const match = COMMAND.exec(command);
		if (!match) return [command];
		const control = parseControl(match[1] ?? '');
		const payload = match[2] ?? '';

		if (this.upload) {
			this.upload.payload.push(payload);
			this.upload.commands.push(command);
		} else if (isInlineUpload(control)) {
			this.upload = {control, payload: [payload], commands: [command]};
		} else {
			return [command];
		}

		if (control.get('m') === '1') return [];
		return this.finish();
	}

	private finish(): string[] {
		const {control, payload, commands} = this.upload!;
		this.upload = undefined;
		const bytes = Buffer.concat(
			payload.map(chunk => Buffer.from(chunk, 'base64')),
		);
		let file: string;
		try {
			file = this.write(this.written++ % FILE_RING, bytes);
		} catch {
			return commands;
		}

		control.delete('m');
		control.set('t', 'f');
		control.set('S', String(bytes.length));
		return [
			`${ESC}_G${formatControl(control)};${Buffer.from(file).toString('base64')}${ESC}\\`,
		];
	}
}
