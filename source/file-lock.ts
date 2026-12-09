// Advisory file locks shared between Pappardelle processes. A lock is a
// directory next to the file it guards, holding one marker file named after
// its owner's pid, so a crashed owner's lock can be taken over. A lock whose
// owner died while its pid went to a live process stays held until someone
// removes it, which is why a lock not taken always names its path.

import {mkdir, readdir, rename, rm, rmdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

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
 * `timed-out`: another process held the lock for the whole wait. `failed`:
 * the lock itself could not be made or checked (a read-only or full disk).
 */
export type LockOutcome<T> =
	| {kind: 'acquired'; value: T}
	| {kind: 'timed-out'; lockPath: string}
	| {kind: 'failed'; lockPath: string; error: Error};

export type LockNotTaken = Exclude<LockOutcome<unknown>, {kind: 'acquired'}>;

export function describeLockNotTaken(outcome: LockNotTaken): string {
	return outcome.kind === 'timed-out'
		? `another process holds ${outcome.lockPath}`
		: `cannot take ${outcome.lockPath}: ${outcome.error.message}`;
}

const mutationQueues = new Map<string, Promise<unknown>>();

/**
 * Run `fn` while holding the advisory lock `${p}.lock`, shared with every
 * other process that locks the same path, until `fn` has returned and what it
 * returned has settled. Calls in this process queue behind each other, and
 * each one's wait starts at its turn. `fn` does not run when the lock is not
 * taken; what it throws is thrown.
 */
export async function withFileLock<T>(
	p: string,
	fn: () => T | Promise<T>,
	{timeoutMs = DEFAULT_LOCK_TIMEOUT_MS}: {timeoutMs?: number} = {},
): Promise<LockOutcome<T>> {
	const previous = mutationQueues.get(p) ?? Promise.resolve();
	const task = previous
		.catch(() => {})
		.then(async (): Promise<LockOutcome<T>> => {
			const lockPath = `${p}.lock`;
			const owner = `${process.pid}-${crypto.randomUUID()}`;
			let acquired: boolean;
			try {
				acquired = await acquire(lockPath, owner, testTimeoutMs ?? timeoutMs);
			} catch (error) {
				return {kind: 'failed', lockPath, error: error as Error};
			}

			if (!acquired) return {kind: 'timed-out', lockPath};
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

async function acquire(
	lockPath: string,
	owner: string,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await placeLock(lockPath, owner)) return true;
		await reapDeadOwners(lockPath);
		if (Date.now() >= deadline) return false;
		await Bun.sleep(lockRetryMs);
	}
}

/**
 * The lock directory appears with its owner's marker already inside, by a
 * rename that also replaces an empty directory, so a lock never sits
 * ownerless. Staged anew for each attempt, so a waiter killed between attempts
 * leaves nothing beside the lock.
 */
async function placeLock(lockPath: string, owner: string): Promise<boolean> {
	const staging = `${lockPath}.${owner}`;
	await mkdir(staging, {recursive: true});
	try {
		await writeFile(path.join(staging, owner), '');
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

async function reapDeadOwners(lockPath: string): Promise<void> {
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
		if (match && !isPidAlive(Number(match[1]))) {
			// A unique filename prevents a concurrent reaper from deleting a new
			// holder's marker after the dead owner's directory has been replaced.
			await rm(path.join(lockPath, entry), {force: true});
			removed = true;
		}
	}

	if (removed) await removeEmptyLock(lockPath);
}
