import {mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';

// A running TUI records itself once it has rendered, so `pappardelle restart`
// can tell which build came up in the pane it respawned.
// ~/.pappardelle/repos/<repo>/restart.lock keeps two restarts of one repo's
// TUI from overlapping, and sous-chef-wake.lock two sessions in the main
// pane's environment from both waking the sous-chef.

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
	isAlive: (pid: number) => boolean = processIsAlive,
): boolean {
	const marker = tuiMarker.read();
	return marker !== null && !isAlive(marker.pid);
}

export function restartLockPath(repoStateRoot: string, repo: string): string {
	return path.join(repoStateRoot, repo, 'restart.lock');
}

export function sousChefWakeLockPath(
	repoStateRoot: string,
	repo: string,
): string {
	return path.join(repoStateRoot, repo, 'sous-chef-wake.lock');
}

export function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the pid exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

// `holder` is null when the lock exists but its pid can't be read. `error` is
// set when the lock file can't be created at all, which no wait will fix.
export type PidLock =
	| {held: true; release: () => void}
	| {held: false; holder: number | null; error?: string};

function readLockHolder(file: string): number | null {
	const holder = Number.parseInt(readFileSync(file, 'utf8'), 10);
	return Number.isInteger(holder) ? holder : null;
}

export function tryRestartLock(
	repoStateRoot: string,
	repo: string,
	isAlive: (pid: number) => boolean = processIsAlive,
): PidLock {
	return tryPidLock(restartLockPath(repoStateRoot, repo), isAlive);
}

// A lock left by a process that has died (a TUI restarting itself dies in its
// own respawn) is taken over.
export function tryPidLock(
	file: string,
	isAlive: (pid: number) => boolean = processIsAlive,
): PidLock {
	try {
		return acquirePidLock(file, isAlive);
	} catch (error) {
		return {
			held: false,
			holder: null,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

function acquirePidLock(
	file: string,
	isAlive: (pid: number) => boolean,
): PidLock {
	mkdirSync(path.dirname(file), {recursive: true});
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(file, `${process.pid}\n`, {flag: 'wx'});
			return {
				held: true,
				release() {
					try {
						unlinkSync(file);
					} catch {
						// Already gone.
					}
				},
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}

		let holder: number | null;
		try {
			holder = readLockHolder(file);
		} catch {
			// Released between the write and the read.
			continue;
		}

		if (holder !== null && isAlive(holder)) {
			return {held: false, holder};
		}

		try {
			unlinkSync(file);
		} catch {
			// Another process took the stale lock over first.
		}
	}

	return {held: false, holder: null};
}

// A TUI that restarted itself (U) left its lock behind and could not release
// it. The TUI that replaced it clears it at startup, so the lock doesn't sit
// there until its pid is reused by some unrelated process. A lock whose holder
// is alive belongs to a restart command still waiting on this TUI.
export function clearDeadRestartLock(
	repoStateRoot: string,
	repo: string,
	isAlive: (pid: number) => boolean = processIsAlive,
): void {
	const file = restartLockPath(repoStateRoot, repo);
	try {
		const holder = readLockHolder(file);
		if (holder !== null && !isAlive(holder)) unlinkSync(file);
	} catch {
		// No lock, or it went away first.
	}
}
