import {link, mkdir, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {
	describeLockNotTaken,
	isPidAlive,
	ownerRuns,
	ownStart,
	withFileLock,
} from './file-lock.ts';
import {pathSegment} from './program-status-monitor.ts';

// A running TUI records itself once it has rendered, so `pappardelle restart`
// can tell which build came up in the pane it respawned.
// ~/.pappardelle/repos/<repo>/restart.lock keeps two restarts of one repo's
// TUI from overlapping, and wake/<supervisor>.lock two sessions in one
// supervisor's environment from both waking it. wake/<supervisor>.loop.lock
// says that a wake loop covers the supervisor's station.

export const DEFAULT_REPO_STATE_ROOT = path.join(
	homedir(),
	'.pappardelle',
	'repos',
);

export type TuiMarker = {
	pid: number;
	cliPath: string;
	sha: string;
	paneId: string;
	startedAt: number;
	/**
	 * What its runtime's `detachedEnv` gave, which a `pappardelle` started
	 * with an env of its own (Codex's MCP servers get almost none) falls back
	 * on to reach the TUI's spaces. Null for a marker written before it was
	 * kept.
	 */
	backendEnv: Readonly<Record<string, string>> | null;
};

/** The marker of one repo's TUI. */
export interface TuiMarkerDao {
	read(): TuiMarker | null;
	write(marker: TuiMarker): Promise<void>;
}

// A TUI killed outright (kill -9, a crash) leaves its session behind holding
// only the viewer panes, and its marker behind naming a dead pid.
export function isTuiDead(
	tuiMarker: Pick<TuiMarkerDao, 'read'>,
	isAlive: (pid: number) => boolean = isPidAlive,
): boolean {
	const marker = tuiMarker.read();
	return marker !== null && !isAlive(marker.pid);
}

export function restartLockPath(repoStateRoot: string, repo: string): string {
	return path.join(repoStateRoot, repo, 'restart.lock');
}

/** Held by the one automations child that runs a repo's automations. */
export function automationLockPath(
	repoStateRoot: string,
	repo: string,
): string {
	return path.join(repoStateRoot, repo, 'automations.lock');
}

/** When each scheduled automation last started, by `automationKey`. */
export function automationLastRunsPath(
	repoStateRoot: string,
	repo: string,
): string {
	return path.join(repoStateRoot, repo, 'automations.json');
}

/** Why each failing automation failed, by `automationKey`. */
export function automationFailuresPath(
	repoStateRoot: string,
	repo: string,
): string {
	return path.join(repoStateRoot, repo, 'automation-failures.json');
}

/** The process groups of the automation scripts that run. */
export function automationGroupsPath(
	repoStateRoot: string,
	repo: string,
): string {
	return path.join(repoStateRoot, repo, 'automation-groups.json');
}

export function wakeLockPath(
	repoStateRoot: string,
	repo: string,
	supervisor: string,
): string {
	return path.join(
		repoStateRoot,
		repo,
		'wake',
		`${pathSegment(supervisor)}.lock`,
	);
}

/**
 * Held by a space's `watch --wake` itself, not by the server that starts it,
 * so it goes as soon as the loop does and main covers the station meanwhile.
 */
export function wakeLoopLockPath(
	repoStateRoot: string,
	repo: string,
	supervisor: string,
): string {
	return path.join(
		repoStateRoot,
		repo,
		'wake',
		`${pathSegment(supervisor)}.loop.lock`,
	);
}

// `holder` is null when the lock exists but its pid can't be read. `error` is
// set when the lock file can't be created at all, which no wait will fix.
export type PidLock =
	| {held: true; release: () => Promise<void>}
	| {held: false; holder: number | null; error?: string};

/** Who holds a pid lock: its pid, and its start time as ps gave it ('' when ps could not say). */
export type LockHolder = {pid: number; started: string};

/** Whether a lock's holder still runs, which its pid alone can't say once a reboot gave it to another process. */
export type HolderRuns = (holder: LockHolder) => Promise<boolean>;

const holderRuns: HolderRuns = async ({pid, started}) =>
	ownerRuns(pid, started);

async function readLockHolder(file: string): Promise<LockHolder | null> {
	const text = await Bun.file(file).text();
	const [pid = '', started = ''] = text.split('\n');
	const holder = Number.parseInt(pid, 10);
	return Number.isInteger(holder) ? {pid: holder, started} : null;
}

/** Whether a running process holds the lock at `file`. */
export async function pidLockHeld(
	file: string,
	runs: HolderRuns = holderRuns,
): Promise<boolean> {
	try {
		const holder = await readLockHolder(file);
		return holder !== null && (await runs(holder));
	} catch {
		return false;
	}
}

export async function tryRestartLock(
	repoStateRoot: string,
	repo: string,
	runs: HolderRuns = holderRuns,
): Promise<PidLock> {
	return tryPidLock(restartLockPath(repoStateRoot, repo), runs);
}

// A lock left by a process that has died (a TUI restarting itself dies in its
// own respawn) is taken over.
export async function tryPidLock(
	file: string,
	runs: HolderRuns = holderRuns,
): Promise<PidLock> {
	try {
		return await acquirePidLock(file, runs);
	} catch (error) {
		return {
			held: false,
			holder: null,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

// A lock made empty and then written reads as unreadable in between, and
// another process takes it for stale and removes it. A link puts it there
// with its holder already in it.
async function createLock(file: string): Promise<boolean> {
	const staged = `${file}.${process.pid}.${crypto.randomUUID()}`;
	await writeFile(staged, `${process.pid}\n${await ownStart()}\n`, {
		flag: 'wx',
	});
	try {
		await link(staged, file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		return false;
	} finally {
		await unlink(staged);
	}
}

/**
 * What stood in the way of taking a lock: a holder that still runs, or
 * nothing now, as the lock was released or removed for a dead holder.
 */
type LockInTheWay = {kind: 'live'; pid: number} | {kind: 'cleared'};

/**
 * Removes the lock if its holder is dead or unreadable. A holder read before
 * waiting on this check may have been replaced since, so it is read again
 * here, where no other removal runs: two processes that both found the same
 * dead holder would otherwise each remove it, the later one removing the lock
 * the earlier one had taken by then.
 */
async function removeDeadLock(
	file: string,
	runs: HolderRuns,
): Promise<LockInTheWay> {
	const checked = await withFileLock(file, async (): Promise<LockInTheWay> => {
		let holder: LockHolder | null;
		try {
			holder = await readLockHolder(file);
		} catch {
			return {kind: 'cleared'};
		}

		if (holder !== null && (await runs(holder)))
			return {kind: 'live', pid: holder.pid};
		await unlink(file);
		return {kind: 'cleared'};
	});
	switch (checked.kind) {
		case 'acquired': {
			return checked.value;
		}

		case 'failed': {
			throw checked.error;
		}

		case 'timed-out':
		case 'aborted': {
			throw new Error(describeLockNotTaken(checked));
		}
	}
}

async function acquirePidLock(
	file: string,
	runs: HolderRuns,
): Promise<PidLock> {
	await mkdir(path.dirname(file), {recursive: true});
	for (let attempt = 0; attempt < 2; attempt++) {
		if (await createLock(file)) {
			return {
				held: true,
				async release() {
					try {
						await unlink(file);
					} catch {
						// Already gone.
					}
				},
			};
		}

		const inTheWay = await removeDeadLock(file, runs);
		if (inTheWay.kind === 'live') return {held: false, holder: inTheWay.pid};
	}

	return {held: false, holder: null};
}

// A TUI that restarted itself (U) left its lock behind and could not release
// it. The TUI that replaced it clears it at startup. A lock whose holder
// still runs belongs to a restart command still waiting on this TUI.
export async function clearDeadRestartLock(
	repoStateRoot: string,
	repo: string,
	runs: HolderRuns = holderRuns,
): Promise<void> {
	const file = restartLockPath(repoStateRoot, repo);
	try {
		const holder = await readLockHolder(file);
		if (holder !== null && !(await runs(holder)))
			await removeDeadLock(file, runs);
	} catch {
		// No lock, or one that can't be checked, which the next restart reports.
	}
}
