// Lightweight cross-process advisory lock using an atomic lock directory
// (`mkdir`). Used to serialize read-modify-write updates to Rex sidecar
// files and session creation across concurrent Pappardelle processes (TUI,
// CLI, MCP, idow).

import {mkdir, rm, stat} from 'node:fs/promises';
import path from 'node:path';

const LOCK_TIMEOUT_MS = 2_000;
const STALE_LOCK_MS = 10_000;

function lockDirFor(targetPath: string): string {
	return `${targetPath}.lock`;
}

async function tryAcquireLock(lockDir: string): Promise<boolean> {
	try {
		await mkdir(path.dirname(lockDir), {recursive: true});
		await mkdir(lockDir);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== 'EEXIST') return false;
		try {
			const {mtimeMs} = await stat(lockDir);
			if (Date.now() - mtimeMs > STALE_LOCK_MS) {
				await rm(lockDir, {recursive: true, force: true});
				await mkdir(lockDir);
				return true;
			}
		} catch {
			// Another process released or replaced the lock; retry.
		}

		return false;
	}
}

async function releaseLock(lockDir: string): Promise<void> {
	try {
		await rm(lockDir, {recursive: true, force: true});
	} catch {
		// Best-effort cleanup.
	}
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Callers in this process queue behind each other: past its deadline the lock
 * runs `fn` without the lock dir, and only the queue then keeps this
 * process's read-modify-writes of one file apart.
 */
export async function withFileLock<T>(
	targetPath: string,
	fn: () => Promise<T>,
): Promise<T> {
	const previous = queues.get(targetPath) ?? Promise.resolve();
	const task = previous
		.catch(() => {})
		.then(async () => withLockDir(targetPath, fn));
	queues.set(targetPath, task);
	try {
		return await task;
	} finally {
		if (queues.get(targetPath) === task) queues.delete(targetPath);
	}
}

async function withLockDir<T>(
	targetPath: string,
	fn: () => Promise<T>,
): Promise<T> {
	const lockDir = lockDirFor(targetPath);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let acquired = false;
	let delayMs = 4;

	while (Date.now() < deadline) {
		if (await tryAcquireLock(lockDir)) {
			acquired = true;
			break;
		}

		await Bun.sleep(delayMs);
		delayMs = Math.min(40, delayMs * 2);
	}

	try {
		return await fn();
	} finally {
		if (acquired) await releaseLock(lockDir);
	}
}
