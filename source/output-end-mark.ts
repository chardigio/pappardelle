import {Buffer} from 'node:buffer';

const ESC = 0x1b;

/**
 * Marks where an exited program's output ends. Written to the program's side
 * of its pty after the exit, it is read behind everything the program wrote,
 * so once it has been read nothing of that is left in the pty, however long
 * the reading took.
 */
export class OutputEndMark {
	/** An OSC no terminal knows, so one that ever got it would show nothing. */
	readonly bytes = Buffer.from(
		`\u001B]pappardelle-end;${crypto.randomUUID()}\u0007`,
	);

	/** Whether the mark has been read. */
	found = false;
	private heldBack = Buffer.alloc(0);

	/**
	 * Takes the mark out of what is read. A read can end inside the mark, so a
	 * tail that may be its start is held back until the next one.
	 */
	cut(chunk: Buffer): Buffer {
		if (this.found) return chunk;
		const output = Buffer.concat([this.heldBack, chunk]);
		this.heldBack = Buffer.alloc(0);
		const mark = output.indexOf(this.bytes);
		if (mark !== -1) {
			this.found = true;
			return Buffer.concat([
				output.subarray(0, mark),
				output.subarray(mark + this.bytes.length),
			]);
		}

		const start = output.lastIndexOf(ESC);
		if (start === -1) return output;
		const tail = output.subarray(start);
		if (!tail.equals(this.bytes.subarray(0, tail.length))) return output;
		this.heldBack = tail;
		return output.subarray(0, start);
	}
}
