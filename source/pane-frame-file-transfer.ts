// A program that animates an image (a GIF in timg, a screen recording)
// uploads every frame's pixels inline, base64 in the command, and each tmux
// above the frame parses every byte of it again before the terminal does. A
// terminal on this machine can read the pixels from a file instead, so the
// frame writes each upload to one and sends the terminal its path.

import {Buffer} from 'node:buffer';
import {rmSync} from 'node:fs';
import {mkdir, mkdtemp, rename} from 'node:fs/promises';
import {ownedPrefix, removeAbandonedTempDirs} from './abandoned-temp-dirs.ts';
import {tmpdir} from 'node:os';
import path from 'node:path';

const ESC = '\u001B';
// eslint-disable-next-line no-control-regex
const COMMAND = /^\u001B_G([^;\u001B]*)(?:;([^\u001B]*))?\u001B\\$/;

// The terminal reads a file only when it gets to the command, which can be
// well behind while the tmux servers above the frame are busy, so a file is
// written again only after this many newer uploads have gone out.
export const FILE_RING = 64;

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

export type FileWriter = (index: number, bytes: Uint8Array) => Promise<string>;

const RING_DIR = 'pappardelle-frames';

/** Removes the file rings of processes that are gone. */
export async function removeAbandonedFrameFiles(dir = tmpdir()): Promise<void> {
	await removeAbandonedTempDirs(RING_DIR, dir);
}

/** `dispose` is for an exit handler. */
export async function frameFileWriter(): Promise<{
	write: FileWriter;
	dispose(): void;
}> {
	void removeAbandonedFrameFiles();
	const dir = await mkdtemp(path.join(tmpdir(), ownedPrefix(RING_DIR)));
	// One write at a time: two uploads a ring apart share a file, and the
	// later one must be what it holds.
	let previous: Promise<unknown> = Promise.resolve();
	return {
		async write(index, bytes) {
			const file = path.join(dir, String(index));
			const written = previous.then(async () => {
				// The system's temp cleaning, or another process's sweep, may have
				// removed the directory under a long-running pane.
				await mkdir(dir, {recursive: true});
				// A terminal still behind on this file's last upload reads that one
				// whole, rather than this one half written.
				await Bun.write(`${file}.next`, bytes);
				await rename(`${file}.next`, file);
				return file;
			});
			previous = written.catch(() => undefined);
			return written;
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
	async rewrite(command: string): Promise<string[]> {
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

	private async finish(): Promise<string[]> {
		const {control, payload, commands} = this.upload!;
		this.upload = undefined;
		const bytes = Buffer.concat(
			payload.map(chunk => Buffer.from(chunk, 'base64')),
		);
		let file: string;
		try {
			file = await this.write(this.written++ % FILE_RING, bytes);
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
