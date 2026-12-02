// Streaming OSC 7501 filter for Rex agent blocks.
//
// Strips OSC 7501 status reports (`\x1b]7501;...(\x07|\x1b\\)`) before they
// reach Rex's terminal emulator so individual agent blocks don't trigger native
// Rex notifications (leaving the Pappardelle rail's `status_notifications`
// setting as the single source of truth), while passing OSC 7501 capability
// queries (`\x1b]7501;?`) and every other byte/escape sequence through
// untouched.

import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import type {StatusPane} from '../program-status-monitor.ts';

const ESC = 0x1b;
const BEL = 0x07;
const RBRACKET = 0x5d; // ']'
const BACKSLASH = 0x5c; // '\\'
const CAN = 0x18;
const SUB = 0x1a;
const MAX_OSC_BYTES = 4096;
const PREFIX = '7501;';

type Mode = 'text' | 'esc' | 'osc_prefix' | 'osc_7501' | 'osc_7501_esc';

/** Deterministic 32-hex generation id for a Rex block's status snapshots. */
export function rexBlockGeneration(blockId: string): string {
	return createHash('sha256').update(blockId).digest('hex').slice(0, 32);
}

/** Build the `StatusPane` identity shared by `status-filter-cli` and `rexRuntime`. */
export function rexStatusPane(blockId: string, pid: string): StatusPane {
	const generation = rexBlockGeneration(blockId);
	return {
		id: blockId,
		pid,
		dead: false,
		piped: true,
		marker: `${pid}.${generation}`,
		generation,
	};
}

export class Osc7501Filter {
	private mode: Mode = 'text';
	private pending: number[] = [];

	constructor(private readonly onReport?: (rawSequence: Buffer) => void) {}

	/**
	 * Filter one stdout chunk from the child PTY. Returns the bytes that should
	 * be written to Rex's terminal.
	 */
	transform(chunk: Buffer): Buffer {
		const out: number[] = [];
		for (const byte of chunk) {
			this.consume(byte, out);
		}

		return out.length === 0 ? Buffer.alloc(0) : Buffer.from(out);
	}

	/** Flush any incomplete buffered sequence (e.g. on child EOF). */
	flush(): Buffer {
		if (this.pending.length === 0) return Buffer.alloc(0);
		const flushed = Buffer.from(this.pending);
		this.pending = [];
		this.mode = 'text';
		return flushed;
	}

	private flushPending(out: number[]): void {
		for (const b of this.pending) out.push(b);
		this.pending = [];
		this.mode = 'text';
	}

	private finish7501(out: number[]): void {
		const raw = Buffer.from(this.pending);
		this.pending = [];
		this.mode = 'text';
		// Keep OSC 7501 capability queries (`\x1b]7501;?\x07` or `\x1b]7501;?\x1b\\`)
		// so agents probing terminal support still get Rex's reply and emit reports.
		const bodyStart = 2 + PREFIX.length; // ESC ] 7 5 0 1 ;
		const terminatorLen = raw.at(-1) === BEL ? 1 : 2;
		const bodyLen = raw.length - bodyStart - terminatorLen;
		if (bodyLen === 1 && raw[bodyStart] === 0x3f) {
			for (const b of raw) out.push(b);
			return;
		}

		this.onReport?.(raw);
	}

	private consume(byte: number, out: number[]): void {
		switch (this.mode) {
			case 'text': {
				if (byte === ESC) {
					this.pending = [ESC];
					this.mode = 'esc';
				} else {
					out.push(byte);
				}

				return;
			}

			case 'esc': {
				if (byte === RBRACKET) {
					this.pending.push(RBRACKET);
					this.mode = 'osc_prefix';
				} else if (byte === ESC) {
					out.push(ESC);
					this.pending = [ESC];
				} else {
					out.push(ESC, byte);
					this.pending = [];
					this.mode = 'text';
				}

				return;
			}

			case 'osc_prefix': {
				const idx = this.pending.length - 2; // Bytes seen after ESC ]
				if (byte === PREFIX.codePointAt(idx)) {
					this.pending.push(byte);
					if (idx + 1 === PREFIX.length) {
						this.mode = 'osc_7501';
					}

					return;
				}

				this.flushPending(out);
				if (byte === ESC) {
					this.pending = [ESC];
					this.mode = 'esc';
				} else {
					out.push(byte);
				}

				return;
			}

			case 'osc_7501': {
				if (byte === CAN || byte === SUB) {
					this.pending.push(byte);
					this.flushPending(out);
					return;
				}

				if (byte === BEL) {
					this.pending.push(BEL);
					this.finish7501(out);
					return;
				}

				if (byte === ESC) {
					this.pending.push(ESC);
					this.mode = 'osc_7501_esc';
					return;
				}

				this.pending.push(byte);
				if (this.pending.length > MAX_OSC_BYTES) {
					this.flushPending(out);
				}

				return;
			}

			case 'osc_7501_esc': {
				if (byte === BACKSLASH) {
					this.pending.push(BACKSLASH);
					this.finish7501(out);
					return;
				}

				// Aborted OSC followed by a new escape sequence.
				const prev = this.pending.slice(0, -1);
				for (const b of prev) out.push(b);
				this.pending = [ESC];
				this.mode = 'esc';
				this.consume(byte, out);
			}
		}
	}
}
