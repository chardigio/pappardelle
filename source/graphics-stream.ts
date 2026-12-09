// A program's output on its way to the inner tmux, with the inline image
// uploads in it turned into file uploads. A program that knows it is under
// tmux wraps each command in tmux's passthrough sequence with its ESCs
// doubled, so those are unwrapped, rewritten and wrapped again.

import type {FileTransfers} from './pane-frame-file-transfer.ts';

const ESC = '\u001B';
const PASSTHROUGH = `${ESC}Ptmux;`;
const COMMAND = `${ESC}_G`;
const TERMINATOR = `${ESC}\\`;

/** The index of `sequence`'s first character that could begin `text`'s end. */
function partialAt(text: string, sequence: string): number {
	for (
		let length = Math.min(text.length, sequence.length - 1);
		length > 0;
		length--
	)
		if (sequence.startsWith(text.slice(-length))) return text.length - length;
	return text.length;
}

export class GraphicsStream {
	private held = '';
	// Where to go on looking for the end of the held sequence.
	private scannedTo = 0;

	// Each chunk goes on from where the one before it stopped.
	private previous: Promise<unknown> = Promise.resolve();

	constructor(private readonly transfers: FileTransfers) {}

	/**
	 * What to write for this output; the start of an unfinished sequence
	 * waits. Calls resolve in the order they were made.
	 */
	async rewrite(chunk: string): Promise<string> {
		const rewritten = this.previous.then(async () => this.rewriteNext(chunk));
		this.previous = rewritten.catch(() => undefined);
		return rewritten;
	}

	private async rewriteNext(chunk: string): Promise<string> {
		let input = this.held + chunk;
		this.held = '';
		let out = '';
		for (;;) {
			const start = this.nextSequence(input);
			if (start === -1) {
				const keep = Math.min(
					partialAt(input, PASSTHROUGH),
					partialAt(input, COMMAND),
				);
				out += input.slice(0, keep);
				this.held = input.slice(keep);
				this.scannedTo = 0;
				return out;
			}

			out += input.slice(0, start);
			const isWrapped = input.startsWith(PASSTHROUGH, start);
			const body = start + (isWrapped ? PASSTHROUGH.length : 0);
			const from = start + Math.max(body - start, this.scannedTo);
			const {end, stoppedAt} = isWrapped
				? passthroughEnd(input, from)
				: {
						end: input.indexOf(TERMINATOR, from),
						stoppedAt: Math.max(from, input.length - 1),
					};
			if (end === -1) {
				this.held = input.slice(start);
				this.scannedTo = stoppedAt - start;
				return out;
			}

			this.scannedTo = 0;
			out += isWrapped
				? await this.rewriteWrapped(input.slice(body, end))
				: await this.rewriteCommand(input.slice(start, end + 2));
			input = input.slice(end + 2);
		}
	}

	private nextSequence(input: string): number {
		const wrapped = input.indexOf(PASSTHROUGH);
		const bare = input.indexOf(COMMAND);
		if (wrapped === -1) return bare;
		if (bare === -1) return wrapped;
		return Math.min(wrapped, bare);
	}

	private async rewriteCommand(command: string): Promise<string> {
		const commands = await this.transfers.rewrite(command);
		return commands.join('');
	}

	private async rewriteWrapped(body: string): Promise<string> {
		let rest = body.replaceAll(`${ESC}${ESC}`, ESC);
		let inner = '';
		for (;;) {
			const start = rest.indexOf(COMMAND);
			const end = start === -1 ? -1 : rest.indexOf(TERMINATOR, start);
			if (end === -1) {
				inner += rest;
				break;
			}

			inner +=
				rest.slice(0, start) +
				(await this.rewriteCommand(rest.slice(start, end + 2)));
			rest = rest.slice(end + 2);
		}

		// The chunks of an upload still coming wrap nothing.
		if (!inner) return '';
		return `${PASSTHROUGH}${inner.replaceAll(ESC, `${ESC}${ESC}`)}${TERMINATOR}`;
	}
}

/**
 * Where a passthrough sequence ends: an ESC \ whose ESC is not a doubled one.
 * Without an end yet, where to go on from, which never splits a doubled ESC.
 */
function passthroughEnd(
	text: string,
	from: number,
): {end: number; stoppedAt: number} {
	let at = from;
	for (; at < text.length - 1; at++) {
		if (text[at] !== ESC) continue;
		if (text[at + 1] === ESC) at++;
		else if (text[at + 1] === '\\') return {end: at, stoppedAt: at};
	}

	return {end: -1, stoppedAt: at};
}
