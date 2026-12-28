// Telling the config repository that a config file may have changed.
//
// Shaped like state-db-watch.ts: every fs event and every poll only runs a
// cheap stat of the candidate files, and the listener hears of it only when
// what the stats say changed.

import {realpath, stat} from 'node:fs/promises';
import {watch as fsWatch, type FSWatcher} from 'node:fs';
import path from 'node:path';

// An editor's save is a burst of events (write, rename, chmod).
const BURST_MS = 100;
// A watch can drop events or never fire (a symlinked file edited at its
// target, a filesystem without events), so the stats are also taken on a
// slow timer.
const POLL_MS = 2000;

export type WatchTimers = {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
	setInterval(callback: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
};

const systemTimers: WatchTimers = {
	setTimeout: (callback, ms) => setTimeout(callback, ms),
	clearTimeout: handle => clearTimeout(handle as Timer),
	setInterval(callback, ms) {
		const handle = setInterval(callback, ms);
		handle.unref();
		return handle;
	},
	clearInterval: handle => clearInterval(handle as Timer),
};

export type WatchDeps = {
	timers: WatchTimers;
	watchDirectory(directory: string, onEvent: () => void): FSWatcher;
};

const systemDeps: WatchDeps = {
	timers: systemTimers,
	watchDirectory: (directory, onEvent) => fsWatch(directory, onEvent),
};

/**
 * Calls `onChange` when any of `candidates()` (the paths a config layer
 * may be read from) appears, goes or changes, and once when the watch
 * starts, until the returned function is called.
 */
export function watchConfigFiles(
	candidates: () => string[],
	onChange: () => void,
	deps: WatchDeps = systemDeps,
): () => void {
	const {timers} = deps;
	const watched = new Map<string, {watcher: FSWatcher; identity: string}>();
	let seen: string | undefined;
	let checking: Promise<void> | undefined;
	let checkAgain = false;
	let burst: unknown;
	let stopped = false;

	const check = async () => {
		if (checking) {
			checkAgain = true;
			return;
		}

		// Each pass reads the files after the last pass's change.
		const pass = async (): Promise<void> => {
			checkAgain = false;
			const files = candidates();
			const signature = await signatureOf(files);
			if (stopped) return;
			await watchDirectories(files);
			if (signature !== seen) {
				seen = signature;
				onChange();
			}

			if (checkAgain && !stopped) return pass();
		};

		checking = pass().finally(() => {
			checking = undefined;
		});
		await checking;
	};

	const onEvent = () => {
		if (burst !== undefined) return;
		burst = timers.setTimeout(() => {
			burst = undefined;
			void check();
		}, BURST_MS);
	};

	// A directory not there yet, or removed and made again, is watched once
	// the poll finds it.
	const watchDirectories = async (files: string[]) => {
		const targets = await Promise.all(
			files.map(async file => realpath(file).catch(() => undefined)),
		);
		const wanted = new Set(
			[...files, ...targets.filter(target => target !== undefined)].map(file =>
				path.dirname(file),
			),
		);
		const identities = new Map(
			await Promise.all(
				[...new Set([...wanted, ...watched.keys()])].map(
					async directory => [directory, await identityOf(directory)] as const,
				),
			),
		);

		for (const [directory, entry] of watched) {
			if (wanted.has(directory) && identities.get(directory) === entry.identity)
				continue;
			entry.watcher.close();
			watched.delete(directory);
		}

		for (const directory of wanted) {
			if (stopped || watched.has(directory)) continue;
			const identity = identities.get(directory);
			if (identity === undefined) continue;
			try {
				const watcher = deps.watchDirectory(directory, onEvent);
				watcher.on('error', () => {
					watcher.close();
					watched.delete(directory);
				});
				watched.set(directory, {watcher, identity});
			} catch {
				// Without a watch the poll is the only signal.
			}
		}
	};

	const poll = timers.setInterval(() => {
		void check();
	}, POLL_MS);
	void check();

	return () => {
		stopped = true;
		timers.clearInterval(poll);
		if (burst !== undefined) timers.clearTimeout(burst);
		for (const {watcher} of watched.values()) watcher.close();
		watched.clear();
	};
}

// ext4 hands a directory made again the inode its removed one freed, so the
// birth time tells the two apart.
async function identityOf(directory: string): Promise<string | undefined> {
	const info = await stat(directory, {bigint: true}).catch(() => undefined);
	return info ? `${info.ino}:${info.birthtimeNs}` : undefined;
}

async function signatureOf(files: string[]): Promise<string> {
	const stats = await Promise.all(
		files.map(async file => {
			const info = await stat(file).catch(() => undefined);
			return info ? `${file}:${info.mtimeMs}:${info.size}` : `${file}:-`;
		}),
	);
	return stats.join('\n');
}
