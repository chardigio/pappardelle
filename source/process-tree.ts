// What the resume monitor reads about processes, the same on Linux and
// macOS: `ps` for the tree and `/proc` or `lsof` for a working directory.

import {dlopen, FFIType} from 'bun:ffi';
import {spawnSync} from 'node:child_process';
import {readlinkSync} from 'node:fs';
import {createLogger} from './logger.ts';

const log = createLogger('program-resume');

export type ProcessInfo = {
	pid: number;
	ppid: number;
	uid: number;
	/** When it started, as `ps` prints it. Tells a reused pid from its owner. */
	started: string;
};

export interface ProcessInspector {
	processes(): Map<number, ProcessInfo>;
	/** A process's working directory, or undefined when the OS won't say. */
	cwd(pid: number): string | undefined;
	/** The id of a process's session, or undefined once it has exited. */
	session(pid: number): number | undefined;
}

// Neither ps nor pkill names a process's session on macOS, so it comes from
// libc. Loaded on first use, once.
let getsid: ((pid: number) => number) | null | undefined;

function loadGetsid(): ((pid: number) => number) | null {
	try {
		const libc = dlopen(
			process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6',
			{getsid: {args: [FFIType.i32], returns: FFIType.i32}},
		);
		return pid => libc.symbols.getsid(pid);
	} catch (error) {
		log.warn(
			'Could not load getsid',
			error instanceof Error ? error : undefined,
		);
		return null;
	}
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/;

export function parsePsListing(stdout: string): Map<number, ProcessInfo> {
	const processes = new Map<number, ProcessInfo>();
	for (const line of stdout.split('\n')) {
		const match = PS_LINE.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		processes.set(pid, {
			pid,
			ppid: Number(match[2]),
			uid: Number(match[3]),
			started: match[4]!,
		});
	}
	return processes;
}

function lsofCwd(pid: number): string | undefined {
	const result = spawnSync(
		'lsof',
		['-a', '-p', String(pid), '-d', 'cwd', '-Fn'],
		{
			encoding: 'utf8',
		},
	);
	if (result.status !== 0) return undefined;
	const name = result.stdout.split('\n').find(line => line.startsWith('n'));
	return name?.slice(1) || undefined;
}

export const systemProcesses: ProcessInspector = {
	processes() {
		const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,uid=,lstart='], {
			encoding: 'utf8',
			env: {...process.env, LC_ALL: 'C'},
		});
		return result.status === 0 ? parsePsListing(result.stdout) : new Map();
	},
	cwd(pid) {
		if (process.platform === 'linux') {
			try {
				return readlinkSync(`/proc/${pid}/cwd`);
			} catch {
				return undefined;
			}
		}
		return lsofCwd(pid);
	},
	session(pid) {
		getsid ??= loadGetsid();
		const session = getsid?.(pid);
		return session === undefined || session < 0 ? undefined : session;
	},
};

/**
 * Signals every process left in a session, as a closing terminal would. A
 * hangup from the terminal reaches only its foreground job, so an interactive
 * shell running a loop would go on without one.
 */
export function signalSession(
	sessionId: number,
	signal: NodeJS.Signals = 'SIGHUP',
	inspector: ProcessInspector = systemProcesses,
): void {
	for (const pid of inspector.processes().keys()) {
		if (pid === process.pid || inspector.session(pid) !== sessionId) continue;
		try {
			process.kill(pid, signal);
		} catch {}
	}
}

/**
 * How many parents up from `pid` the pane's first process is: 0 for the
 * first process itself, undefined when `pid` doesn't descend from it.
 */
export function depthBelow(
	processes: Map<number, ProcessInfo>,
	pid: number,
	root: number,
): number | undefined {
	let depth = 0;
	for (let current = processes.get(pid); current; depth++) {
		if (current.pid === root) return depth;
		if (current.ppid === current.pid || depth > processes.size)
			return undefined;
		current = processes.get(current.ppid);
	}
	return undefined;
}
