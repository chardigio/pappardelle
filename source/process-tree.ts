// What the pane monitors read about processes, the same on Linux and
// macOS: `ps` for the tree and `/proc` or `lsof` for a working directory.

import {dlopen, FFIType} from 'bun:ffi';
import {readlink} from 'node:fs/promises';
import path from 'node:path';
import {createLogger} from './logger.ts';
import {
	endGroup,
	KILL_GRACE_MS,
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
	 * Every process, or only those of `pids` that still run. Undefined when they
	 * could not be listed. A caller on a timer names what it needs: a full
	 * listing costs over ten times as much, and each pane has such a caller.
	 */
	processes(pids?: readonly number[]): Map<number, ProcessInfo> | undefined;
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

// ps can fail once while a pane's terminal is torn down.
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

function listingAfter(
	result: ProcessOutcome,
	attempt: number,
): Map<number, ProcessInfo> | undefined {
	if (succeeded(result)) return parsePsListing(result.stdout);
	log.warn(`ps failed (attempt ${attempt}): ${processFailure(result)}`);
	return undefined;
}

async function listProcesses(): Promise<Map<number, ProcessInfo> | undefined> {
	for (let attempt = 1; attempt <= PS_ATTEMPTS; attempt++) {
		const listing = listingAfter(
			await runProcess('ps', PS_EVERY_PROCESS, {env: psEnv()}),
			attempt,
		);
		if (listing) return listing;
	}
	return undefined;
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
		for (let attempt = 1; attempt <= PS_ATTEMPTS; attempt++) {
			const result = runProcessSync('ps', args, {env: psEnv()});
			// ps exits 1 with nothing to say when none of the pids runs.
			if (pids && noneListed(result)) return new Map();
			const listing = listingAfter(result, attempt);
			if (listing) return listing;
		}
		return undefined;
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

export type TerminalFront = {
	/** The process group in front on the terminal. */
	group: number;
	/** What the process asked about runs: `exec` changes it, its pid stays. */
	program: string;
};

/** The front of the terminal `pid` runs on, or undefined when the OS won't say. */
export async function terminalFront(
	pid: number,
): Promise<TerminalFront | undefined> {
	if (process.platform === 'linux') {
		try {
			const stat = await Bun.file(`/proc/${pid}/stat`).text();
			// The name, in parentheses, may hold spaces and parentheses. After it:
			// state, ppid, pgrp, session, tty_nr, tpgid.
			const nameEnd = stat.lastIndexOf(')');
			return frontOf(
				stat.slice(nameEnd + 2).split(' ')[5],
				stat.slice(stat.indexOf('(') + 1, nameEnd),
			);
		} catch {
			return undefined;
		}
	}

	const result = await runProcess(
		'ps',
		['-o', 'tpgid=,comm=', '-p', String(pid)],
		{env: psEnv()},
	);
	const [, group, program] = succeeded(result)
		? (/^\s*(-?\d+)\s+(.+?)\s*$/.exec(result.stdout) ?? [])
		: [];
	return frontOf(group, program);
}

/** A process with no terminal has no group in front: -1 on Linux, 0 on macOS. */
function frontOf(
	group: string | undefined,
	program: string | undefined,
): TerminalFront | undefined {
	return program && Number(group) > 0
		? {group: Number(group), program}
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
): void {
	const processes = inspector.processes();
	if (processes) signalListed(sessionId, signal, processes, {inspector});
}

/** signalSession's hangup for the TUI, which a blocking ps would freeze. */
export async function hangUpSession(
	sessionId: number,
	send: SendSignal = sendSignal,
): Promise<void> {
	const processes = await listProcesses();
	if (processes)
		signalListed(sessionId, 'SIGHUP', processes, {
			inspector: systemProcesses,
			send,
		});
}

type SendSignal = (pid: number, signal: NodeJS.Signals) => void;

const sendSignal: SendSignal = (pid, signal) => {
	process.kill(pid, signal);
};

/**
 * The order to signal a terminal's processes in. The terminal hangs up its
 * foreground job when the session's leader exits, and a shell above that job
 * that has no hangup of its own yet runs what comes after it: `agent
 * --continue || agent` starts a fresh agent. So every process is signalled
 * before its children, and the leader last.
 */
function parentsFirst(
	processes: Map<number, ProcessInfo>,
	leader: number,
): (a: number, b: number) => number {
	const order = (pid: number) =>
		pid === leader ? Infinity : (depthBelow(processes, pid, leader) ?? 0);
	return (a, b) => order(a) - order(b);
}

function signalListed(
	sessionId: number,
	signal: NodeJS.Signals,
	processes: Map<number, ProcessInfo>,
	{
		inspector,
		send = sendSignal,
	}: {inspector: ProcessInspector; send?: SendSignal},
): number {
	const members = [...processes.keys()]
		.filter(pid => pid !== process.pid && inspector.session(pid) === sessionId)
		.sort(parentsFirst(processes, sessionId));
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
		const processes = inspector.processes();
		const left =
			processes && signalListed(sessionId, signal, processes, {inspector});
		if (left === 0) {
			log.debug(
				`Session ${sessionId} ended after ${round} ${round === 1 ? 'round' : 'rounds'} of ${signal}`,
			);
			return;
		}

		if (Date.now() >= deadline) {
			log.warn(
				left === undefined
					? `Could not list the processes of session ${sessionId} to send ${signal}`
					: `Session ${sessionId} still had ${left} ${left === 1 ? 'process' : 'processes'} after ${SESSION_END_MS} ms of ${signal}`,
			);
			return;
		}

		await Bun.sleep(SESSION_POLL_MS);
	}
}

const TREE_POLL_MS = 50;

/**
 * Ends what a terminal's first process started, and nothing else: its session,
 * and whatever descends from that in sessions of its own, as the commands
 * claude runs do. SIGTERM once each, then SIGKILL for what is left after the
 * grace. A process in a session of its own whose parent ended before this was
 * called is not found: nothing links it to the terminal any more.
 */
export async function endProcessTree(leader: number): Promise<void> {
	// By start time as well: a process whose parent has gone is still known,
	// and one that was given its pid since is not.
	const known = new Map<number, string>();
	const begun = Date.now();
	for (;;) {
		const processes = await listProcesses();
		if (!processes) return endGroup(leader);
		const isKnown = ({pid, started}: ProcessInfo) =>
			known.get(pid) === started ||
			(known.size === 0 && pid === leader) ||
			systemProcesses.session(pid) === leader;
		const left = [...processes.keys()]
			.filter(pid => [...ancestry(processes, pid)].some(info => isKnown(info)))
			.sort(parentsFirst(processes, leader));
		if (left.length === 0) return;

		const elapsed = Date.now() - begun;
		if (elapsed >= 2 * KILL_GRACE_MS) {
			log.warn(`Could not end ${left.join(', ')}, started by ${leader}`);
			return;
		}

		const isKilling = elapsed >= KILL_GRACE_MS;
		for (const pid of left) {
			const {started} = processes.get(pid)!;
			if (!isKilling && known.get(pid) === started) continue;
			known.set(pid, started);
			try {
				process.kill(pid, isKilling ? 'SIGKILL' : 'SIGTERM');
			} catch {}
		}

		await Bun.sleep(TREE_POLL_MS);
	}
}

/** A process, its parent, and so on up. */
function* ancestry(
	processes: Map<number, ProcessInfo>,
	pid: number,
): Generator<ProcessInfo> {
	const seen = new Set<number>();
	for (
		let current = processes.get(pid);
		current && !seen.has(current.pid);
		current = processes.get(current.ppid)
	) {
		seen.add(current.pid);
		yield current;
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
	const depth = [...ancestry(processes, pid)].findIndex(
		info => info.pid === root,
	);
	return depth === -1 ? undefined : depth;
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
