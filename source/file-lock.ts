// Advisory file locks shared between Pappardelle processes. A lock is a
// directory next to the file it guards, holding one marker file named after
// its owner's pid that holds the owner's start time, so a crashed owner's lock
// can be taken over, also once a reboot has given its pid to another process.
// A live owner keeps its lock however long it holds it, which is why a lock
// not taken always names its path.

import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	rmdir,
	writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {processStarted} from './process-tree.ts';

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_RETRY_MS = 25;
let testTimeoutMs: number | undefined;
let lockRetryMs = DEFAULT_LOCK_RETRY_MS;

/**
 * Override advisory-lock timings for contention tests. `timeoutMs` replaces
 * every caller's wait.
 */
export function setLockTimingForTests(opts: {
	timeoutMs?: number;
	retryMs?: number;
}): void {
	if (opts.timeoutMs !== undefined) testTimeoutMs = opts.timeoutMs;
	if (opts.retryMs !== undefined) lockRetryMs = opts.retryMs;
}

/**
 * Restore default advisory-lock timings (for testing cleanup).
 */
export function resetLockTimingForTests(): void {
	testTimeoutMs = undefined;
	lockRetryMs = DEFAULT_LOCK_RETRY_MS;
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to another user
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/**
 * `timed-out`: another process held the lock for the whole wait. `aborted`:
 * the caller stopped waiting. `failed`:
 * the lock itself could not be made or checked (a read-only or full disk).
 */
export type LockOutcome<T> =
	| {kind: 'acquired'; value: T}
	| {kind: 'timed-out'; lockPath: string}
	| {kind: 'aborted'; lockPath: string}
	| {kind: 'failed'; lockPath: string; error: Error};

export type LockNotTaken = Exclude<LockOutcome<unknown>, {kind: 'acquired'}>;

export function describeLockNotTaken(outcome: LockNotTaken): string {
	switch (outcome.kind) {
		case 'timed-out': {
			return `another process holds ${outcome.lockPath}`;
		}

		case 'aborted': {
			return `stopped waiting for ${outcome.lockPath}`;
		}

		case 'failed': {
			return `cannot take ${outcome.lockPath}: ${outcome.error.message}`;
		}
	}
}

const mutationQueues = new Map<string, Promise<unknown>>();

/**
 * Run `fn` while holding the advisory lock `${p}.lock`, shared with every
 * other process that locks the same path, until `fn` has returned and what it
 * returned has settled. Calls in this process queue behind each other, and
 * each one's wait starts at its turn, and ends early, not taken, once
 * `signal` aborts. `fn` does not run when the lock is not taken; what it
 * throws is thrown.
 */
export async function withFileLock<T>(
	p: string,
	fn: () => T | Promise<T>,
	{
		timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
		signal,
	}: {timeoutMs?: number; signal?: AbortSignal} = {},
): Promise<LockOutcome<T>> {
	const previous = mutationQueues.get(p) ?? Promise.resolve();
	const task = previous
		.catch(() => {})
		.then(async (): Promise<LockOutcome<T>> => {
			const lockPath = `${p}.lock`;
			const owner = `${process.pid}-${crypto.randomUUID()}`;
			let acquired: Acquired;
			try {
				acquired = await acquire(
					lockPath,
					owner,
					await ownStart(),
					testTimeoutMs ?? timeoutMs,
					signal,
				);
			} catch (error) {
				return {kind: 'failed', lockPath, error: error as Error};
			}

			if (acquired !== 'acquired') return {kind: acquired, lockPath};
			try {
				return {kind: 'acquired', value: await fn()};
			} finally {
				await rm(path.join(lockPath, owner), {force: true});
				await removeEmptyLock(lockPath);
			}
		});
	mutationQueues.set(p, task);
	try {
		return await task;
	} finally {
		if (mutationQueues.get(p) === task) mutationQueues.delete(p);
	}
}

let ownStartTime: string | undefined;

/** This process's start time as ps gives it, '' when ps could not say. */
export async function ownStart(): Promise<string> {
	ownStartTime ??= await processStarted(process.pid);
	return ownStartTime ?? '';
}

/**
 * Whether the process that recorded `started` as its start time still runs
 * as `pid`. A reboot can give the pid to another process, which started at
 * another time. A record with no start time goes by its pid, and so does a
 * live pid ps cannot list.
 */
export async function ownerRuns(
	pid: number,
	started: string,
): Promise<boolean> {
	if (!isPidAlive(pid)) return false;
	if (started === '') return true;
	const now = await processStarted(pid);
	return now === undefined || now === started;
}

type Acquired = 'acquired' | 'timed-out' | 'aborted';

async function acquire(
	lockPath: string,
	owner: string,
	started: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<Acquired> {
	const deadline = Date.now() + timeoutMs;
	// A pid's start time does not change while it lives, so one wait asks ps
	// about each owner once.
	const liveOwners = new Set<string>();
	for (;;) {
		if (signal?.aborted) return 'aborted';
		if (await placeLock(lockPath, owner, started)) return 'acquired';
		await reapDeadOwners(lockPath, liveOwners);
		if (Date.now() >= deadline) return 'timed-out';
		await Bun.sleep(lockRetryMs);
	}
}

/**
 * The lock directory appears with its owner's marker already inside, by a
 * rename that also replaces an empty directory, so a lock never sits
 * ownerless. Staged anew for each attempt; a waiter killed during one can
 * leave its staging directory beside the lock, which nothing reads.
 */
async function placeLock(
	lockPath: string,
	owner: string,
	started: string,
): Promise<boolean> {
	const staging = `${lockPath}.${owner}`;
	await mkdir(staging, {recursive: true});
	try {
		await writeFile(path.join(staging, owner), started);
		await rename(staging, lockPath);
		return true;
	} catch (error) {
		if (!isHeld(error)) throw error;
		return false;
	} finally {
		await rm(staging, {recursive: true, force: true});
	}
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

function isHeld(error: unknown): boolean {
	return ['EEXIST', 'ENOTEMPTY'].includes(errorCode(error) ?? '');
}

async function removeEmptyLock(lockPath: string): Promise<void> {
	try {
		await rmdir(lockPath);
	} catch (error) {
		if (errorCode(error) !== 'ENOENT' && !isHeld(error)) throw error;
	}
}

async function reapDeadOwners(
	lockPath: string,
	liveOwners: Set<string>,
): Promise<void> {
	let entries: string[];
	try {
		entries = await readdir(lockPath);
	} catch (error) {
		if (errorCode(error) === 'ENOENT') return;
		throw error;
	}

	let removed = false;
	for (const entry of entries) {
		const match = /^(\d+)-[\da-f-]+$/.exec(entry);
		if (
			match &&
			!(await ownerAlive(lockPath, entry, Number(match[1]), liveOwners))
		) {
			// A unique filename prevents a concurrent reaper from deleting a new
			// holder's marker after the dead owner's directory has been replaced.
			await rm(path.join(lockPath, entry), {force: true});
			removed = true;
		}
	}

	if (removed) await removeEmptyLock(lockPath);
}

/**
 * Whether the process that wrote `entry` still runs: its pid is alive and
 * started when the marker says. A marker with no start time goes by its pid,
 * and so does a live pid ps cannot list, until a later round.
 */
async function ownerAlive(
	lockPath: string,
	entry: string,
	pid: number,
	liveOwners: Set<string>,
): Promise<boolean> {
	if (liveOwners.has(entry)) return isPidAlive(pid);
	let recorded: string;
	try {
		recorded = await readFile(path.join(lockPath, entry), 'utf8');
	} catch (error) {
		if (errorCode(error) === 'ENOENT') return false;
		throw error;
	}

	if (!(await ownerRuns(pid, recorded))) return false;
	liveOwners.add(entry);
	return true;
}
