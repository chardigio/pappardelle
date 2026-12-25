// What the resume monitor reads about processes, the same on Linux and
// macOS: `ps` for the tree and `/proc` or `lsof` for a working directory.

import {dlopen, FFIType} from 'bun:ffi';
import {readlink} from 'node:fs/promises';
import path from 'node:path';
import {createLogger} from './logger.ts';
import {
	processFailure,
	runProcess,
	runProcessSync,
	succeeded,
	type ProcessOutcome,
} from './subprocess.ts';

const log = createLogger('program-resume');

export type ProcessInfo = {
	pid: number;
	ppid: number;
	uid: number;
	/** When it started, as `ps` prints it. Tells a reused pid from its owner. */
	started: string;
};

export interface ProcessInspector {
	/**
	 * Every process, or only those of `pids` that still run. A caller on a
	 * timer names what it needs: a full listing costs over ten times as much,
	 * and each pane has such a caller.
	 */
	processes(pids?: readonly number[]): Map<number, ProcessInfo>;
	/** A process's working directory, or undefined when the OS won't say. */
	cwd(pid: number): Promise<string | undefined>;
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

const PS_ATTEMPTS = 3;
const PS_COLUMNS = 'pid=,ppid=,uid=,lstart=';
const PS_EVERY_PROCESS = ['-A', '-o', PS_COLUMNS];
const psEnv = () => ({...process.env, LC_ALL: 'C'});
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

async function lsofCwd(pid: number): Promise<string | undefined> {
	const result = await runProcess('lsof', [
		'-a',
		'-p',
		String(pid),
		'-d',
		'cwd',
		'-Fn',
	]);
	if (!succeeded(result)) return undefined;
	const name = result.stdout.split('\n').find(line => line.startsWith('n'));
	return name?.slice(1) || undefined;
}

// On Linux CI a listing taken while a pane's terminal was torn down came back
// empty now and then, which left a hung-up program running, so a failed one
// is taken again. Undefined means try again.
function listingAfter(
	result: ProcessOutcome,
	attempt: number,
): Map<number, ProcessInfo> | undefined {
	if (succeeded(result)) return parsePsListing(result.stdout);
	log.warn(`ps failed (attempt ${attempt}): ${processFailure(result)}`);
	return attempt === PS_ATTEMPTS ? new Map() : undefined;
}

async function listProcesses(): Promise<Map<number, ProcessInfo>> {
	for (let attempt = 1; ; attempt++) {
		const listing = listingAfter(
			await runProcess('ps', PS_EVERY_PROCESS, {env: psEnv()}),
			attempt,
		);
		if (listing) return listing;
	}
}

function noneListed(result: ProcessOutcome): boolean {
	return (
		result.kind === 'exited' &&
		result.code === 1 &&
		result.stdout.trim() === '' &&
		result.stderr.trim() === ''
	);
}

export const systemProcesses: ProcessInspector = {
	processes(pids) {
		if (pids?.length === 0) return new Map();
		const args = pids
			? ['-o', PS_COLUMNS, '-p', pids.join(',')]
			: PS_EVERY_PROCESS;
		for (let attempt = 1; ; attempt++) {
			const result = runProcessSync('ps', args, {env: psEnv()});
			// ps exits 1 with nothing to say when none of the pids runs.
			if (pids && noneListed(result)) return new Map();
			const listing = listingAfter(result, attempt);
			if (listing) return listing;
		}
	},
	async cwd(pid) {
		if (process.platform === 'linux') {
			try {
				return await readlink(`/proc/${pid}/cwd`);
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

/** When `pid` started, as ProcessInfo has it, or undefined when ps did not list it. */
export async function processStarted(pid: number): Promise<string | undefined> {
	const result = await runProcess('ps', ['-o', PS_COLUMNS, '-p', String(pid)], {
		env: psEnv(),
	});
	return succeeded(result)
		? parsePsListing(result.stdout).get(pid)?.started
		: undefined;
}

/**
 * Signals every process left in a session, as a closing terminal would. A
 * hangup from the terminal reaches only its foreground job, so an interactive
 * shell running a loop would go on without one.
 */
export function signalSession(
	sessionId: number,
	signal: NodeJS.Signals = 'SIGHUP',
	inspector: ProcessInspector = systemProcesses,
): number {
	return signalListed(sessionId, signal, inspector.processes(), {inspector});
}

/** signalSession's hangup for the TUI, which a blocking ps would freeze. */
export async function hangUpSession(
	sessionId: number,
	send: SendSignal = sendSignal,
): Promise<number> {
	return signalListed(sessionId, 'SIGHUP', await listProcesses(), {
		inspector: systemProcesses,
		send,
	});
}

type SendSignal = (pid: number, signal: NodeJS.Signals) => void;

const sendSignal: SendSignal = (pid, signal) => {
	process.kill(pid, signal);
};

function signalListed(
	sessionId: number,
	signal: NodeJS.Signals,
	processes: Map<number, ProcessInfo>,
	{
		inspector,
		send = sendSignal,
	}: {inspector: ProcessInspector; send?: SendSignal},
): number {
	// The terminal hangs up its foreground job when the session's leader exits,
	// and a shell above that job that has no hangup of its own yet runs what
	// comes after it: `agent --continue || agent` starts a fresh agent. So
	// every process is signalled before its children, and the leader last.
	const order = (pid: number) =>
		pid === sessionId ? Infinity : (depthBelow(processes, pid, sessionId) ?? 0);
	const members = [...processes.keys()]
		.filter(pid => pid !== process.pid && inspector.session(pid) === sessionId)
		.sort((a, b) => order(a) - order(b));
	const signalled: number[] = [];
	for (const pid of members) {
		try {
			send(pid, signal);
			signalled.push(pid);
		} catch {}
	}
	log.debug(
		`Sent ${signal} to session ${sessionId}: ${signalled.join(', ') || 'none'} of ${processes.size} processes listed`,
	);
	return signalled.length;
}

const SESSION_END_MS = 2000;
const SESSION_POLL_MS = 100;

/**
 * Signals a session again until nothing is left in it, for up to 2 s: an
 * interactive shell hung up in a loop can fork the loop's next job, in a
 * group of its own, after the first listing, and nothing else reaches it.
 */
export async function endSession(
	sessionId: number,
	signal: NodeJS.Signals,
	inspector: ProcessInspector = systemProcesses,
): Promise<void> {
	const deadline = Date.now() + SESSION_END_MS;
	for (let round = 1; ; round++) {
		const left = signalSession(sessionId, signal, inspector);
		if (left === 0) {
			log.debug(
				`Session ${sessionId} ended after ${round} ${round === 1 ? 'round' : 'rounds'} of ${signal}`,
			);
			return;
		}

		if (Date.now() >= deadline) {
			log.warn(
				`Session ${sessionId} still had ${left} ${left === 1 ? 'process' : 'processes'} after ${SESSION_END_MS} ms of ${signal}`,
			);
			return;
		}

		await Bun.sleep(SESSION_POLL_MS);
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

/**
 * The name of the foreground process on the terminal of `parent`'s child,
 * from `ps -A -o pid=,ppid=,tpgid=,comm=`. A program that runs its child on
 * a terminal of its own (Rex's status filter) is always its own terminal's
 * foreground, so whether the agent or its launch shell is in front has to be
 * read from the inner terminal.
 */
export function parseChildForeground(
	listing: string,
	parent: number,
): string | undefined {
	const rows = listing
		.split('\n')
		.map(line => /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.+?)\s*$/.exec(line))
		.filter(match => match !== null)
		.map(([, pid, ppid, tpgid, comm]) => ({
			pid: Number(pid),
			ppid: Number(ppid),
			tpgid: Number(tpgid),
			comm: comm!,
		}));
	const child = rows.find(row => row.ppid === parent);
	if (!child || child.tpgid <= 0) return undefined;
	const front = rows.find(row => row.pid === child.tpgid);
	return front ? path.basename(front.comm) : undefined;
}

/**
 * Runs `run` for the first caller, and once more for all who call while it
 * runs. They can't share the run in progress, since what it read may predate
 * their call.
 */
export function shareNextRun<T>(run: () => Promise<T>): () => Promise<T> {
	let current: Promise<unknown> | undefined;
	let next: Promise<T> | undefined;
	const start = async (): Promise<T> => {
		const started = run();
		const settled = started
			.catch(() => {})
			.then(() => {
				if (current === settled) current = undefined;
			});
		current = settled;
		return started;
	};
	return async () => {
		if (!current) return start();
		next ??= current.then(async () => {
			next = undefined;
			return start();
		});
		return next;
	};
}

/**
 * The listing parseChildForeground reads, or undefined when ps failed. The
 * watch and the rail ask once for each space, many at a time.
 */
export const foregroundListing = shareNextRun(listForeground);

async function listForeground(): Promise<string | undefined> {
	const result = await runProcess(
		'ps',
		['-A', '-o', 'pid=,ppid=,tpgid=,comm='],
		{env: {...process.env, LC_ALL: 'C'}},
	);
	return succeeded(result) ? result.stdout : undefined;
}
