// A pty whose window size carries pixels. Bun's own pty takes columns and
// rows only, and a program that reads its cell size from the pty (terminal-
// browser placing itself on screen, an image viewer sizing its image) would
// see zero. The few libc calls this needs are compiled at runtime by Bun's
// built-in C compiler: ioctl is variadic, which an FFI call cannot pass on
// arm64, and declaring them here needs no system headers.

import {Buffer} from 'node:buffer';
import {cc, ptr} from 'bun:ffi';
import {createReadStream, write as fsWrite} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ownedPrefix, removeAbandonedTempDirs} from './abandoned-temp-dirs.ts';
import {endSession} from './process-tree.ts';
import {runProcessSync} from './subprocess.ts';

const SHIM = String.raw`
struct winsize { unsigned short row, col, xpixel, ypixel; };
int openpty(int *, int *, char *, void *, struct winsize *);
int ioctl(int, unsigned long, ...);
int fork(void);
int setsid(void);
int dup2(int, int);
int close(int);
int execvp(const char *, char *const[]);
extern char **environ;
void _exit(int);
int waitpid(int, int *, int);
void *signal(int, void *);
int sigprocmask(int, const void *, void *);
#if defined(__APPLE__)
#define GET_SIZE 0x40087468UL
#define SET_SIZE 0x80087467UL
#define TAKE_TTY 0x20007461UL
#define SET_MASK 3
#else
#define GET_SIZE 0x5413UL
#define SET_SIZE 0x5414UL
#define TAKE_TTY 0x540EUL
#define SET_MASK 2
#endif
int pty_open(int *master, int *slave, char *name, unsigned short *size) {
	struct winsize w = {size[0], size[1], size[2], size[3]};
	return openpty(master, slave, name, 0, &w);
}
int pty_get_size(int fd, unsigned short *size) {
	struct winsize w;
	int rc = ioctl(fd, GET_SIZE, &w);
	size[0] = w.row; size[1] = w.col; size[2] = w.xpixel; size[3] = w.ypixel;
	return rc;
}
int pty_set_size(int fd, unsigned short *size) {
	struct winsize w = {size[0], size[1], size[2], size[3]};
	return ioctl(fd, SET_SIZE, &w);
}
/* Between fork and exec the child makes only async-signal-safe calls. */
int pty_spawn(int master, int slave, char *const argv[], char **envp) {
	int pid = fork();
	if (pid != 0) return pid;
	/* Bun ignores SIGPIPE, and an exec keeps what is ignored or blocked, so
	   'yes | head' would end in write errors. Big enough for any sigset_t. */
	unsigned char none[128] = {0};
	for (int sig = 1; sig < 32; sig++) signal(sig, 0);
	sigprocmask(SET_MASK, none, 0);
	setsid();
	ioctl(slave, TAKE_TTY, 0);
	dup2(slave, 0); dup2(slave, 1); dup2(slave, 2);
	if (slave > 2) close(slave);
	close(master);
	if (envp) environ = envp;
	execvp(argv[0], argv);
	_exit(127);
	return -1;
}
/* The exit status once the child has exited, or -1 while it runs. */
int pty_reap(int pid) {
	int status = 0;
	if (waitpid(pid, &status, 1) != pid) return -1;
	if ((status & 0x7f) == 0) return (status >> 8) & 0xff;
	return 128 + (status & 0x7f);
}
`;

const SHIM_DIR = 'pappardelle-pty';

async function loadShim() {
	// TinyCC reads its source from disk, which a compiled executable's embedded
	// files are not on. A private directory of its own each time, so nothing
	// another user left in a shared temp directory is ever compiled.
	void removeAbandonedTempDirs(SHIM_DIR);
	const dir = await mkdtemp(path.join(tmpdir(), ownedPrefix(SHIM_DIR)));
	try {
		const source = path.join(dir, 'shim.c');
		await writeFile(source, SHIM, {mode: 0o600, flag: 'wx'});
		return cc({
			source,
			library: process.platform === 'darwin' ? [] : ['util'],
			symbols: {
				pty_open: {args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'int'},
				pty_get_size: {args: ['int', 'ptr'], returns: 'int'},
				pty_set_size: {args: ['int', 'ptr'], returns: 'int'},
				pty_spawn: {args: ['int', 'int', 'ptr', 'ptr'], returns: 'int'},
				pty_reap: {args: ['int'], returns: 'int'},
			},
		}).symbols;
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
}

let shim: Awaited<ReturnType<typeof loadShim>> | undefined;
let loading: Promise<void> | undefined;

/** Compiles the libc calls this module makes. Everything else here needs it done. */
export async function loadPty(): Promise<void> {
	loading ??= loadShim().then(symbols => {
		shim = symbols;
	});
	return loading;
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

/**
 * A program running on a pty of its own, read and written like Bun's
 * terminal-backed subprocess but with the pixel size kept in its window size.
 */
async function writeAll(fd: number, bytes: Uint8Array): Promise<void> {
	let offset = 0;
	try {
		while (offset < bytes.length) {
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

export class PtyProcess {
	readonly pid: number;
	/** The pty's side the program has, such as /dev/ttys012. */
	readonly ttyName: string;
	/** Resolves to the exit status once the program has exited. */
	readonly exited: Promise<number>;
	private readonly pty: Pty;
	// A program that isn't reading its input fills the pty, and a write then
	// blocks. Off the event loop, its output is still read meanwhile, which
	// is what a program blocked writing output needs before it reads again.
	private writing: Promise<void> = Promise.resolve();

	constructor(
		argv: string[],
		size: WindowSize,
		onData: (bytes: Buffer) => void,
		env?: Record<string, string | undefined>,
	) {
		this.pty = openPty(size);
		this.ttyName = this.pty.name;
		this.pid = spawnOnPty(this.pty, argv, env);
		const output = createReadStream('', {
			fd: this.pty.master,
			autoClose: false,
			highWaterMark: 65_536,
		});
		output.on('data', chunk => {
			onData(chunk as Buffer);
		});
		// A master read fails once the program has closed its side; its exit
		// is read from waitpid.
		output.on('error', () => undefined);
		this.exited = new Promise(resolve => {
			// The pty's other side stays open here, so the master never reads EOF.
			const timer = setInterval(() => {
				const status = exitStatus(this.pid);
				if (status === undefined) return;
				clearInterval(timer);
				// Lets the last of the program's output through first.
				setTimeout(() => {
					resolve(status);
				}, 50);
			}, 50);
		});
	}

	/** Resolves once the program's pty has taken `data` and all before it. */
	async write(data: string | Uint8Array): Promise<void> {
		const bytes = typeof data === 'string' ? Buffer.from(data) : data;
		this.writing = this.writing.then(async () =>
			writeAll(this.pty.master, bytes),
		);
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
	 * Passes `input` on to the program, reading no more of it while a write is
	 * pending: a program that isn't reading leaves the rest in the kernel, and
	 * the writer waits, instead of this process holding all of it.
	 */
	pipeFrom(input: NodeJS.ReadStream): void {
		input.on('data', (chunk: Buffer) => {
			input.pause();
			void this.write(chunk).then(() => input.resume());
		});
	}
}
