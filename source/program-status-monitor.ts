import {Buffer} from 'node:buffer';
import {appendFile, mkdir, readdir, rm} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from './deep-equal.ts';
import {
	ProgramStatusStore,
	TerminalStatusParser,
	parseProgramReport,
	type ProgramReport,
	type ProgramStatusInfo,
} from './program-status.ts';
import {createLogger} from './logger.ts';
import type {MonitorStop, ResumeWatcher} from './resume-monitor.ts';
import {pathExists} from './path-exists.ts';
import {runProcess} from './subprocess.ts';
import {tmuxFailure, tmuxResult, type TmuxResult} from './tmux-result.ts';
import {inOrder} from './in-order.ts';
import {tmuxArgv} from './tmux-argv.ts';

const log = createLogger('program-status');
export const STATUS_MONITOR_OPTION = '@pappardelle_status_generation';
export const STATUS_PANE_OPTION = '@pappardelle_status_pane';
export type StatusTmuxRunner = (args: string[]) => Promise<TmuxResult>;
export const runStatusTmux: StatusTmuxRunner = async args =>
	tmuxResult(
		await runProcess('tmux', tmuxArgv(args), {
			timeoutMs: 5000,
			maxOutputBytes: 1024 * 1024,
		}),
	);

// Dedicated tmux socket for per-issue claude/companion sessions. The root
// `pappardelle-{repo}` session and its layout panes stay on the default
// socket; everything the viewer panes attach to lives here. Routing inner
// sessions onto a distinct socket lets the nested attach succeed without
// `TMUX=`, which in turn lets `$TMUX` propagate correctly to subprocesses
// like Claude Code's Agent Teams feature. Must match PAPPARDELLE_TMUX_SOCKET
// in _dev/scripts/dow/*.sh — the two sides have to agree.
export const INNER_SOCKET = 'pappardelle_inner';

export function statusSocket(env: NodeJS.ProcessEnv): string {
	return env['PAPPARDELLE_TMUX_SOCKET'] ?? INNER_SOCKET;
}
/** tmux's flag for a socket: a path, or a name under tmux's own directory. */
export function statusSocketFlag(socket: string): '-S' | '-L' {
	return socket.startsWith('/') ? '-S' : '-L';
}

export function statusTmuxArgs(
	args: string[],
	socket = statusSocket(process.env),
): string[] {
	return [statusSocketFlag(socket), socket, ...args];
}
export function shellQuoteStatus(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** `value` as one path segment of a file Pappardelle keeps per repo or space: never `..`, never a `/`. */
export function pathSegment(value: string): string {
	return encodeURIComponent(value).replaceAll('.', '%2E');
}
/**
 * Where a repo's snapshots and leases are kept.
 * PAPPARDELLE_PROGRAM_STATUS_DIR moves them for a test or a timer service.
 */
export function programStatusDir(repo: string, stateDir: string): string {
	return path.join(
		process.env['PAPPARDELLE_PROGRAM_STATUS_DIR'] ??
			path.join(stateDir, 'program-status'),
		pathSegment(repo),
	);
}
export function programStatusPath(
	dir: string,
	key: string,
	generation: string,
): string {
	return path.join(dir, `${pathSegment(key)}--${generation}.json`);
}
/** Whether the pane may publish. Closing its space deletes the lease. */
export async function programStatusLeased(
	dir: string,
	key: string,
	generation: string,
): Promise<boolean> {
	return pathExists(`${programStatusPath(dir, key, generation)}.lease`);
}
/** The space key and pane generation a lease is named after. */
function leaseOf(
	filename: string,
): {key: string; generation: string} | undefined {
	const match = /^(.*)--([a-f\d]{32})\.json\.lease$/.exec(filename);
	if (!match) return undefined;
	try {
		return {key: decodeURIComponent(match[1]!), generation: match[2]!};
	} catch {
		return undefined;
	}
}

export interface StatusPane {
	id: string;
	pid: string;
	dead: boolean;
	piped: boolean;
	marker: string;
	generation: string;
}
/** What a monitor marks its pane with: the pane's pid, then a fresh id. */
export function statusMarker(pid: string): string {
	return `${pid}.${crypto.randomUUID()}`;
}

/** The pid a pane had when its monitor marked it. */
export function markerPid(marker: string): string | undefined {
	return /^(\d+)\./.exec(marker)?.[1];
}

export function parseStatusPane(
	output: string,
	socket: string,
): StatusPane | null {
	const [id, listedPid, dead, piped, marker = ''] =
		output.trim().split('\n')[0]?.split('\t') ?? [];
	// tmux 3.8 lists no pid for a dead pane, and its monitor's snapshot is
	// filed under the pid the pane had.
	const pid = listedPid || (dead === '1' ? markerPid(marker) : undefined);
	if (!id || !/^%\d+$/.test(id) || !pid || !/^\d+$/.test(pid)) return null;
	return {
		id,
		pid,
		dead: dead === '1',
		piped: piped === '1',
		marker,
		generation: new Bun.CryptoHasher('sha256')
			.update(`${socket}:${id}:${pid}:${marker}`)
			.digest('hex')
			.slice(0, 32),
	};
}

export const STATUS_PANE_FORMAT = `#{pane_id}\t#{pane_pid}\t#{pane_dead}\t#{pane_pipe}\t#{${STATUS_MONITOR_OPTION}}`;

/**
 * A `list-panes` format for picking a session's status pane with
 * `statusPaneOf`: whether the pane is the session's current one, the pane
 * the session pinned, and the pane's status fields.
 */
export const AGENT_PANE_FORMAT = `#{window_active}#{pane_active}\t#{${STATUS_PANE_OPTION}}\t${STATUS_PANE_FORMAT}`;

export function selectedStatusPaneRow(lines: string[]): string | undefined {
	const rows = lines.map(line => {
		const [active = '', pinned = '', ...pane] = line.split('\t');
		return {current: active === '11', pinned, pane: pane.join('\t')};
	});
	const pinned = rows.find(row => row.pinned)?.pinned;
	return (
		pinned
			? rows.find(each => each.pane.startsWith(`${pinned}\t`))
			: rows.find(each => each.current)
	)?.pane;
}

/**
 * The pane the TUI's status monitor pinned, else the session's current pane,
 * from one session's `AGENT_PANE_FORMAT` lines.
 */
export function statusPaneOf(
	lines: string[],
	socket: string,
): StatusPane | null {
	const pane = selectedStatusPaneRow(lines);
	return pane ? parseStatusPane(pane, socket) : null;
}

export interface ProgramStatusSnapshot {
	version: 1;
	repo: string;
	key: string;
	pane: StatusPane;
	authoritative: boolean;
	exited: boolean;
	/**
	 * The launch wrapper's prompt mark (OSC 133;A) came after the last status
	 * report: the agent ended and its pane is back at the shell.
	 */
	atShell: boolean;
	updatedAt: number;
	records: ProgramReport[];
	info: ProgramStatusInfo;
}

/**
 * `value` when it is a snapshot `pane`'s monitor could have written for this
 * space, with the status a dead pane leaves behind written into it.
 */
export function checkedProgramSnapshot(
	value: ProgramStatusSnapshot,
	repo: string,
	key: string,
	pane: StatusPane,
): ProgramStatusSnapshot | null {
	try {
		if (
			value.version !== 1 ||
			value.repo !== repo ||
			value.key !== key ||
			value.pane?.generation !== pane.generation ||
			value.pane.id !== pane.id ||
			value.pane.pid !== pane.pid ||
			typeof value.authoritative !== 'boolean' ||
			!Array.isArray(value.records) ||
			value.records.length > 256 ||
			typeof value.exited !== 'boolean' ||
			typeof value.atShell !== 'boolean' ||
			!Number.isFinite(value.updatedAt)
		)
			return null;
		const store = new ProgramStatusStore();
		for (const report of value.records) {
			if (!report || typeof report.id !== 'string' || report.state === 'clear')
				return null;
			const fields = [`state=${report.state}`];
			if (report.id) fields.push(`id=${report.id}`);
			for (const name of ['app', 'kind', 'progress'] as const) {
				if (report[name] !== undefined) fields.push(`${name}=${report[name]}`);
			}
			for (const [name, wire] of [
				['message', 'msg'],
				['title', 'title'],
			] as const) {
				if (report[name] !== undefined) {
					if (typeof report[name] !== 'string') return null;
					fields.push(
						`${wire}=${Buffer.from(report[name]!).toString('base64')}`,
					);
				}
			}
			const parsed = parseProgramReport(fields.join(':'));
			if (!isDeepStrictEqual(parsed, report)) return null;
			store.apply(report);
		}
		if (!isDeepStrictEqual(value.info, store.status())) return null;
		if (pane.dead || value.exited) store.processExit();
		value.info = store.status();
		return value;
	} catch {
		return null;
	}
}

/** A session's status pane: the pinned pane once pinned, else its current one. */
export interface LocatedStatusPane {
	pinned: string;
	pane: StatusPane | null;
}

const STATUS_LISTING_FORMAT = `#{session_name}\t#{&&:#{window_active},#{pane_active}}\t#{${STATUS_PANE_OPTION}}\t${STATUS_PANE_FORMAT}`;

export function parseStatusListing(
	output: string,
	socket: string,
): Map<string, LocatedStatusPane> {
	const panes = new Map<string, StatusPane>();
	const sessions = new Map<string, {pinned: string; current?: StatusPane}>();
	for (const line of output.split('\n')) {
		const [session, current, pinned = '', ...fields] = line.split('\t');
		if (!session) continue;
		const pane = parseStatusPane(fields.join('\t'), socket);
		if (pane) panes.set(pane.id, pane);
		const entry = sessions.get(session) ?? {pinned};
		// The active pane of the active window, which `=session:` targets.
		if (current === '1' && pane) entry.current = pane;
		sessions.set(session, entry);
	}
	return new Map(
		[...sessions].map(([session, {pinned, current}]) => [
			session,
			{pinned, pane: (pinned ? panes.get(pinned) : current) ?? null},
		]),
	);
}

/** Every session's status pane in one call; none when tmux can't answer. */
export async function listStatusPanes(
	socket = statusSocket(process.env),
	run: StatusTmuxRunner = runStatusTmux,
): Promise<Map<string, LocatedStatusPane>> {
	const listed = await run(
		statusTmuxArgs(['list-panes', '-a', '-F', STATUS_LISTING_FORMAT], socket),
	);
	if (listed.status !== 0) {
		log.debug(`Cannot list status panes: ${tmuxFailure(listed)}`);
		return new Map();
	}

	return parseStatusListing(listed.stdout, socket);
}

/** The status snapshots of one repo's agent panes. */
export interface ProgramStatusDao {
	/**
	 * Start the monitor of the session's status pane unless one is running,
	 * and return that pane.
	 */
	attach(
		key: string,
		session: string,
		socket?: string,
		run?: StatusTmuxRunner,
		/**
		 * The launch's one-shot token file for the pane's resume records.
		 * Without one, the monitor keeps the stored records but records nothing.
		 */
		monitorTokenFile?: string,
	): Promise<StatusPane | null>;
	/** `attach` for a pane already found by `listStatusPanes`. */
	monitor(
		key: string,
		session: string,
		located: LocatedStatusPane | undefined,
		socket?: string,
		run?: StatusTmuxRunner,
		monitorTokenFile?: string,
	): Promise<StatusPane | null>;
	/** Whether the monitor of this pane generation may still publish. */
	monitored(key: string, generation: string): Promise<boolean>;
	read(key: string, pane: StatusPane): Promise<ProgramStatusSnapshot | null>;
	/**
	 * Revoke and delete the snapshots of a space, except `keepGeneration`'s.
	 * The leases are gone before the daemon is told to forget the rest.
	 */
	remove(key: string, keepGeneration?: string): Promise<void>;
	/** Call `listener` with the space key of each snapshot that changes. */
	watch(listener: (key: string) => void): () => void;
	/** Resolve when a snapshot may have changed, or after `ms`. */
	waitForChange(ms: number): Promise<void>;
}

/**
 * Revoke a space's leases except `keepGeneration`'s. Returns the pane
 * generations whose leases it removed.
 */
export async function removeProgramStatusLeases(
	dir: string,
	key: string,
	keepGeneration?: string,
): Promise<string[]> {
	const removed: string[] = [];
	try {
		for (const file of await readdir(dir)) {
			const lease = leaseOf(file);
			if (lease?.key !== key || lease.generation === keepGeneration) continue;
			await rm(path.join(dir, file), {force: true});
			removed.push(lease.generation);
		}
	} catch (error) {
		// No folder: no pane of this repo ever took a lease.
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return removed;
		log.warn(
			`Could not remove every program status lease of ${key}`,
			error instanceof Error ? error : undefined,
		);
	}

	return removed;
}

/** Where a pane's monitor sends its snapshots. */
export interface SnapshotPublisher {
	publish(snapshot: ProgramStatusSnapshot): void;
	/** Settles once the last snapshot has gone out, or cannot. */
	close(): Promise<void>;
}

const PUBLISH_WINDOW_MS = 50;
export const LIVENESS_CHECK_MS = 5000;

type WindowTimers = {
	now(): number;
	after(ms: number, run: () => void): () => void;
};

export const realTimers: WindowTimers = {
	now: () => performance.now(),
	after(ms, run) {
		const timer = setTimeout(run, ms);
		return () => {
			clearTimeout(timer);
		};
	},
};

/**
 * When a pane's status goes out. A change after a quiet period is published
 * at once, so the rail follows the agent without a delay. Changes that come
 * within the window after a publish wait for its end and go out together,
 * which holds a chatty program to about 20 writes a second.
 */
export class PublishWindow {
	private cancelPending: (() => void) | undefined;
	private publishedAt = Number.NEGATIVE_INFINITY;

	constructor(
		private readonly publish: () => void,
		private readonly timers: WindowTimers = realTimers,
	) {}

	request(): void {
		if (this.cancelPending) return;
		const wait = PUBLISH_WINDOW_MS - (this.timers.now() - this.publishedAt);
		if (wait <= 0) this.run();
		else this.cancelPending = this.timers.after(wait, () => this.run());
	}

	cancel(): void {
		this.cancelPending?.();
		this.cancelPending = undefined;
	}

	private run(): void {
		this.cancelPending = undefined;
		this.publishedAt = this.timers.now();
		this.publish();
	}
}

export function monitorPane(
	repo: string,
	key: string,
	pane: StatusPane,
	publisher: SnapshotPublisher,
	traceDir?: string,
	resume?: ResumeWatcher,
): void {
	const store = new ProgramStatusStore();
	let changed = false;
	let exited = false;
	let atShell = false;
	let stopped = false;
	let traceBytes = 0;
	const publish = () => {
		publisher.publish({
			version: 1,
			repo,
			key,
			pane,
			authoritative: store.authoritative,
			exited,
			atShell,
			updatedAt: Date.now(),
			records: store.records(),
			info: store.status(),
		});
	};
	const publishing = new PublishWindow(publish);
	// One append at a time, so the lines stay in the order they happened.
	const traced = inOrder();
	const trace = (entry: object) => {
		if (!traceDir) return;
		let line: string;
		try {
			line = `${JSON.stringify({at: Date.now(), ...entry})}\n`;
		} catch {
			return;
		}

		traceBytes += Buffer.byteLength(line);
		if (traceBytes > 1024 * 1024) return;
		const file = path.join(
			traceDir,
			`${pathSegment(key)}--${pane.generation}.jsonl`,
		);
		void traced(async () => {
			await mkdir(traceDir, {recursive: true});
			await appendFile(file, line);
		}).catch(() => undefined);
	};
	const parser = new TerminalStatusParser(event => {
		if (event.type === 'resume') {
			// The body holds the argv and the mac.
			const outcome = resume?.event(event);
			if (outcome) trace({type: 'resume', outcome});
			return;
		}
		trace(event);
		if (event.type === 'query') return;
		if (event.type === 'prompt') atShell = true;
		else if (event.type === 'report') atShell = false;
		if (event.type === 'report') store.apply(event.report);
		else if (event.type === 'prompt') {
			store.processExit();
			resume?.event(event);
		} else store.reset();
		changed = true;
	});
	const stop = (why: MonitorStop) => {
		if (stopped) return;
		stopped = true;
		exited = true;
		resume?.stop(why);
		publishing.cancel();
		clearInterval(liveness);
		store.processExit();
		publish();
		void publisher.close().then(() => {
			process.stdin.destroy();
		});
	};
	// respawn-pane -k, and on tmux 3.4 a process exit under remain-on-exit,
	// leave the pipe open, so no EOF arrives. Usually the pane's process is
	// gone by then.
	const liveness = setInterval(() => {
		resume?.tick();
		try {
			process.kill(Number(pane.pid), 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ESRCH') stop('eof');
		}
	}, LIVENESS_CHECK_MS);
	process.stdin.on('data', (bytes: Buffer) => {
		parser.feed(bytes);
		// One read can hold several reports. Only the state after the last of
		// them is worth a write.
		if (!changed) return;
		changed = false;
		publishing.request();
	});
	process.stdin.on('end', () => stop('eof'));
	process.stdin.on('error', () => stop('eof'));
	process.once('SIGTERM', () => stop('signal'));
	process.once('SIGHUP', () => stop('signal'));
	publish();
}
