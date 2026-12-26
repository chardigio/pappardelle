import {Buffer} from 'node:buffer';

const ESC = 0x1b;

/**
 * Marks where an exited program's output ends. Written to the program's side
 * of its pty after the exit, it is read behind everything the program wrote,
 * so once it has been read nothing of that is left in the pty, however long
 * the reading took.
 */
export class OutputEndMark {
	/**
	 * An OSC no terminal knows, so one that ever got it would show nothing.
	 * Upper case, as a terminal set to `olcuc` would make it.
	 */
	readonly bytes = Buffer.from(
		`\u001B]PAPPARDELLE;${crypto.randomUUID().toUpperCase()}\u0007`,
	);

	private found = false;
	private heldBack = Buffer.alloc(0);

	/** Whether the mark has been read. */
	get read(): boolean {
		return this.found;
	}

	/**
	 * Takes the mark out of what is read. A read can end inside the mark, so a
	 * tail that may be its start is held back until the next one.
	 */
	cut(chunk: Buffer): Buffer {
		if (this.found) return chunk;
		const read = Buffer.concat([this.takeHeldBack(), chunk]);
		const mark = read.indexOf(this.bytes);
		if (mark !== -1) {
			this.found = true;
			return Buffer.concat([
				read.subarray(0, mark),
				read.subarray(mark + this.bytes.length),
			]);
		}

		const start = read.lastIndexOf(ESC);
		if (start === -1) return read;
		const tail = read.subarray(start);
		if (!tail.equals(this.bytes.subarray(0, tail.length))) return read;
		this.heldBack = tail;
		return read.subarray(0, start);
	}

	/** What is held back, which is output after all if the mark never comes. */
	takeHeldBack(): Buffer {
		const bytes = this.heldBack;
		this.heldBack = Buffer.alloc(0);
		return bytes;
	}
}
