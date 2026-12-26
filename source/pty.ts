// A pty whose window size carries pixels. Bun's own pty takes columns and
// rows only, and a program that reads its cell size from the pty (terminal-
// browser placing itself on screen, an image viewer sizing its image) would
// see zero. The few libc calls this needs are C in pty-shim.c: ioctl is
// variadic, which an FFI call cannot pass on arm64, and fork has to run C in
// the child. A source run compiles it with Bun's built-in C compiler. The
// executable may not make code at runtime (on Linux 6.7 and later it denies
// itself executable memory), so the build compiles it next to the executable.

import {Buffer} from 'node:buffer';
import {cc, dlopen, ptr} from 'bun:ffi';
import {
	close as fsClose,
	closeSync,
	constants,
	createReadStream,
	openSync,
	write as fsWrite,
	writeSync,
} from 'node:fs';
import path from 'node:path';
import {OutputEndMark} from './output-end-mark.ts';
import {endSession} from './process-tree.ts';
import {
	PTY_SHIM_LIBRARY,
	ptyShimLinkLibraries,
	ptyShimSource,
} from './pty-shim.ts';
import {isStandalone} from './runtime.ts';
import {runProcessSync} from './subprocess.ts';

const symbols = {
	pty_open: {args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'int'},
	pty_get_size: {args: ['int', 'ptr'], returns: 'int'},
	pty_set_size: {args: ['int', 'ptr'], returns: 'int'},
	pty_drop_input: {args: ['int'], returns: 'int'},
	pty_start_output: {args: ['int'], returns: 'int'},
	pty_spawn: {args: ['int', 'int', 'ptr', 'ptr'], returns: 'int'},
	pty_reap: {args: ['int'], returns: 'int'},
} as const;

function loadShim() {
	return isStandalone
		? dlopen(
				path.join(path.dirname(process.execPath), PTY_SHIM_LIBRARY),
				symbols,
			).symbols
		: cc({source: ptyShimSource, library: ptyShimLinkLibraries, symbols})
				.symbols;
}

let shim: ReturnType<typeof loadShim> | undefined;

/** Loads the libc calls this module makes. Everything else here needs it done. */
export async function loadPty(): Promise<void> {
	shim ??= loadShim();
}

function libc() {
	if (!shim) throw new Error('The pty library is not loaded: await loadPty()');
	return shim;
}

export type WindowSize = {
	rows: number;
	cols: number;
	xPixels: number;
	yPixels: number;
};

function toWords(size: WindowSize): Uint16Array {
	return Uint16Array.of(size.rows, size.cols, size.xPixels, size.yPixels);
}

/** The window size of the terminal on `fd`, pixels included. */
export function windowSize(fd: number): WindowSize | undefined {
	const words = new Uint16Array(4);
	if (libc().pty_get_size(fd, ptr(words)) !== 0) return undefined;
	const [rows = 0, cols = 0, xPixels = 0, yPixels = 0] = words;
	return {rows, cols, xPixels, yPixels};
}

/**
 * Sets the modes of the terminal this process reads, for a proxy that runs a
 * program on a pty of its own: raw before the program starts, so the
 * program's pty does the echo and line editing, and sane before it exits.
 */
export function setTerminalModes(...modes: string[]): void {
	runProcessSync('stty', modes, {stdin: 'inherit', output: 'ignore'});
}

/**
 * Writes to the terminal a proxy runs in. Resolves once the terminal has
 * taken the bytes, or has failed, which stdout's error event reports.
 */
export async function writeTerminal(bytes: Uint8Array): Promise<void> {
	return new Promise(resolve => {
		process.stdout.write(bytes, () => {
			resolve();
		});
	});
}

/** `name` is the program's side, such as /dev/ttys012. */
export type Pty = {master: number; slave: number; name: string};

export function openPty(size: WindowSize): Pty {
	const master = new Int32Array(1);
	const slave = new Int32Array(1);
	// openpty writes at most the system's path limit, far under this.
	const name = new Uint8Array(1024);
	if (
		libc().pty_open(ptr(master), ptr(slave), ptr(name), ptr(toWords(size))) !==
		0
	)
		throw new Error('openpty failed');
	return {
		master: master[0]!,
		slave: slave[0]!,
		name: Buffer.from(name.subarray(0, name.indexOf(0))).toString(),
	};
}

/** Resizes the pty; its program gets SIGWINCH. */
export function resizePty(pty: Pty, size: WindowSize): void {
	setWindowSize(pty.master, size);
}

/** Sets the size of the terminal `fd` is; its foreground gets SIGWINCH. */
export function setWindowSize(fd: number, size: WindowSize): void {
	libc().pty_set_size(fd, ptr(toWords(size)));
}

/**
 * Runs a program in a session of its own whose controlling terminal is the
 * pty, so job control and Ctrl-C work in it as in any terminal. Returns its pid.
 */
export function spawnOnPty(
	pty: Pty,
	argv: string[],
	env?: Record<string, string | undefined>,
): number {
	const args = cStrings(argv);
	// Bun keeps its process environment to itself, so a variable deleted from
	// process.env still reaches a child that inherits the C one.
	const envp =
		env &&
		cStrings(
			Object.entries(env).flatMap(([key, value]) =>
				value === undefined ? [] : [`${key}=${value}`],
			),
		);
	const pid = libc().pty_spawn(
		pty.master,
		pty.slave,
		ptr(args.pointers),
		envp ? ptr(envp.pointers) : null,
	);
	if (pid < 0) throw new Error('fork failed');
	return pid;
}

/** A NULL-ended array of C strings, with the buffers it points into. */
function cStrings(values: string[]) {
	const strings = values.map(value => Buffer.from(`${value}\0`));
	const pointers = new BigUint64Array(values.length + 1);
	for (const [index, string] of strings.entries())
		pointers[index] = BigInt(ptr(string));
	return {strings, pointers};
}

/** The program's exit status once it has exited. */
export function exitStatus(pid: number): number | undefined {
	const status = libc().pty_reap(pid);
	return status < 0 ? undefined : status;
}

async function writeAll(
	fd: number,
	bytes: Uint8Array,
	stopped: () => boolean = () => false,
): Promise<void> {
	let offset = 0;
	try {
		while (offset < bytes.length && !stopped()) {
			const written = await writeAsync(fd, bytes, offset);
			offset += written;
		}
	} catch {
		// The program has exited and closed the pty.
	}
}

async function writeAsync(
	fd: number,
	bytes: Uint8Array,
	offset: number,
): Promise<number> {
	return new Promise((resolve, reject) => {
		fsWrite(
			fd,
			bytes,
			offset,
			bytes.length - offset,
			null,
			(error, written) => {
				if (error) reject(error);
				else resolve(written);
			},
		);
	});
}

/**
 * Opens the program's side of a pty for writes that never wait: a thread
 * waiting to write would be one fewer to read the pty with.
 */
function openUnblocked(ttyName: string): number | undefined {
	try {
		return openSync(
			ttyName,
			constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK,
		);
	} catch {
		return undefined;
	}
}

/** Returns what `fd` had no room for, or undefined when it takes no writes. */
function writeUnblocked(fd: number, bytes: Buffer): Buffer | undefined {
	try {
		return bytes.length > 0 ? bytes.subarray(writeSync(fd, bytes)) : bytes;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EAGAIN'
			? bytes
			: undefined;
	}
}

/** How much input a program may be behind on before its terminal's is left unread. */
const MAX_UNTAKEN_INPUT = 64 * 1024;
/**
 * The waits for more of an exited program's output are counted, not timed: a
 * process that gets no turn on a loaded machine has not looked for any.
 */
const LAST_OUTPUT_WAIT_MS = 10;
/** Waits for the end mark, in case the pty never takes it. */
const END_MARK_WAITS = 100;
/** Waits after it, for what the program left running, such as a `tee`. */
const LEFTOVER_WAITS = 5;
/**
 * More than a pty and its reader can hold. Output past this much after the
 * exit is from something the program left running, which may never stop.
 */
const LAST_OUTPUT_BYTES = 256 * 1024;

/**
 * A program running on a pty of its own, read and written like Bun's
 * terminal-backed subprocess but with the pixel size kept in its window size.
 */
export class PtyProcess {
	readonly pid: number;
	/** The pty's side the program has, such as /dev/ttys012. */
	readonly ttyName: string;
	/** Resolves to the exit status once the program has exited. */
	readonly exited: Promise<number>;
	private readonly pty: Pty;
	private readonly output: ReturnType<typeof createReadStream>;
	private outputEnded = false;
	private endMark: OutputEndMark | undefined;
	private passedOnBytes = 0;
	private passingOn = false;
	// A program that isn't reading its input fills the pty, and a write then
	// blocks. Off the event loop, its output is still read meanwhile, which
	// is what a program blocked writing output needs before it reads again.
	private writing: Promise<void> = Promise.resolve();
	private untakenInput = 0;
	private readonly exitPoll: ReturnType<typeof setInterval>;
	private input: NodeJS.ReadStream | undefined;
	private closed = false;

	/**
	 * `onData` gets the program's output. No more is read until the promise it
	 * returns, if any, resolves, so a terminal that isn't reading stops the
	 * program instead of filling this process.
	 */
	constructor(
		argv: string[],
		size: WindowSize,
		private readonly onData: (bytes: Buffer) => Promise<void> | void,
		env?: Record<string, string | undefined>,
	) {
		this.pty = openPty(size);
		this.ttyName = this.pty.name;
		this.pid = spawnOnPty(this.pty, argv, env);
		this.output = createReadStream('', {
			fd: this.pty.master,
			autoClose: false,
			highWaterMark: 65_536,
		});
		this.output.on('data', chunk => {
			const bytes = this.endMark?.cut(chunk as Buffer) ?? (chunk as Buffer);
			if (bytes.length > 0) this.passOn(bytes);
		});
		// A master read fails once the program has closed its side; its exit
		// is read from waitpid.
		this.output.on('error', () => undefined);
		// macOS takes the terminal away from everyone when the program that led
		// its session exits.
		this.output.on('end', () => {
			this.outputEnded = true;
		});
		const exit = Promise.withResolvers<number>();
		this.exited = exit.promise;
		// The pty's other side stays open here, so on Linux the master never
		// reads EOF.
		this.exitPoll = setInterval(() => {
			const status = exitStatus(this.pid);
			if (status === undefined) return;
			clearInterval(this.exitPoll);
			void this.lastOutput().then(() => {
				exit.resolve(status);
			});
		}, 50);
	}

	private passOn(bytes: Buffer): void {
		this.passingOn = true;
		const passedOn = () => {
			this.passingOn = false;
			this.passedOnBytes += bytes.length;
		};

		const passing = this.onData(bytes);
		if (!passing) {
			passedOn();
			return;
		}

		this.output.pause();
		void passing.then(() => {
			passedOn();
			if (!this.closed) this.output.resume();
		});
	}

	/**
	 * Resolves once an exited program's output is through, however slowly the
	 * terminal takes it: once the end mark, written behind it, has been read.
	 * What the program left running gets a few waits more, but not for each
	 * line it prints: it can go on for as long as it likes.
	 */
	private async lastOutput(): Promise<void> {
		const mark = new OutputEndMark();
		this.endMark = mark;
		const byteLimit = this.passedOnBytes + LAST_OUTPUT_BYTES;
		libc().pty_start_output(this.pty.slave);
		const slave = openUnblocked(this.ttyName);
		let unwritten: Buffer | undefined =
			slave === undefined ? undefined : mark.bytes;
		let waits = END_MARK_WAITS;
		while (!this.closed && waits > 0 && this.passedOnBytes < byteLimit) {
			if (slave !== undefined && unwritten)
				unwritten = writeUnblocked(slave, unwritten);
			if (mark.read || this.outputEnded || !unwritten)
				waits = Math.min(waits, LEFTOVER_WAITS);
			await Bun.sleep(LAST_OUTPUT_WAIT_MS);
			if (!this.passingOn) waits--;
		}

		if (slave !== undefined) closeSync(slave);
		const heldBack = mark.takeHeldBack();
		if (heldBack.length > 0 && !this.closed) await this.onData(heldBack);
	}

	/** Resolves once the program's pty has taken `data` and all before it. */
	async write(data: string | Uint8Array): Promise<void> {
		const bytes = typeof data === 'string' ? Buffer.from(data) : data;
		this.untakenInput += bytes.length;
		if (this.untakenInput > MAX_UNTAKEN_INPUT) this.input?.pause();
		this.writing = this.writing.then(async () => {
			await writeAll(this.pty.master, bytes, () => this.closed);
			this.untakenInput -= bytes.length;
			if (this.untakenInput <= MAX_UNTAKEN_INPUT && !this.closed)
				this.input?.resume();
		});
		return this.writing;
	}

	resize(size: WindowSize): void {
		resizePty(this.pty, size);
	}

	/**
	 * Signals the program's session, everything it started included, until
	 * nothing is left in it.
	 */
	async kill(signal: NodeJS.Signals): Promise<void> {
		await endSession(this.pid, signal);
	}

	/**
	 * Stops reading the program's output and closes its pty, which is all that
	 * keeps this process running once the program has gone or been hung up.
	 */
	async close(): Promise<void> {
		this.closed = true;
		// The program is still reaped while a hangup waits for its session to
		// end, but one that outlives this process is left to init.
		this.exitPoll.unref();
		this.input?.pause();
		// A terminal stopped with Ctrl-S would never take the byte written below.
		libc().pty_start_output(this.pty.slave);
		await this.endWrite();
		// The stream closes the master once the read it has in flight ends, and
		// that read waits for the program's side to be written to or closed
		// everywhere: a program that outlived its hangup still has it open. A
		// byte from this side ends the read, so the master closes and the
		// program is hung up.
		this.output.destroy();
		await writeAll(this.pty.slave, Uint8Array.of(0));
		await new Promise(resolve => {
			fsClose(this.pty.slave, resolve);
		});
	}

	/**
	 * Ends the write in flight. One that waits for a program that stopped
	 * reading holds the master open, and closing the program's side does not
	 * reliably wake it, so what it waits behind is dropped, again and again as
	 * the write puts more there.
	 */
	private async endWrite(): Promise<void> {
		const ended = this.writing.then(() => true);
		do {
			libc().pty_drop_input(this.pty.slave);
		} while (!(await Promise.race([ended, Bun.sleep(1).then(() => false)])));
	}

	/**
	 * Names `input` as where what is written comes from. From then on it is
	 * not read while the program is far behind on it: the rest stays in the
	 * kernel, and whoever sends it waits, instead of this process holding all
	 * of it.
	 */
	holdBack(input: NodeJS.ReadStream): void {
		this.input = input;
	}

	/** Passes `input` on to the program, holding it back as `holdBack` does. */
	pipeFrom(input: NodeJS.ReadStream): void {
		this.holdBack(input);
		input.on('data', (chunk: Buffer) => {
			void this.write(chunk);
		});
	}
}
