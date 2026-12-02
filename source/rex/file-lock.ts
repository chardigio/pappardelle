// Lightweight cross-process advisory lock using an atomic lock directory
// (`mkdirSync`). Used to serialize read-modify-write updates to Rex sidecar
// files and session creation across concurrent Pappardelle processes (TUI,
// CLI, MCP, idow).

import {mkdirSync, rmSync, statSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const LOCK_TIMEOUT_MS = 2_000;
const STALE_LOCK_MS = 10_000;
const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function lockDirFor(targetPath: string): string {
	return `${targetPath}.lock`;
}

function tryAcquireLock(lockDir: string): boolean {
	try {
		mkdirSync(path.dirname(lockDir), {recursive: true});
		mkdirSync(lockDir);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code !== 'EEXIST') return false;
		try {
			const stat = statSync(lockDir);
			if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
				rmSync(lockDir, {recursive: true, force: true});
				mkdirSync(lockDir);
				return true;
			}
		} catch {
			// Another process released or replaced the lock; retry.
		}

		return false;
	}
}

function releaseLock(lockDir: string): void {
	try {
		rmSync(lockDir, {recursive: true, force: true});
	} catch {
		// Best-effort cleanup.
	}
}

export function withFileLockSync<T>(targetPath: string, fn: () => T): T {
	const lockDir = lockDirFor(targetPath);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let acquired = false;
	let delayMs = 2;

	while (Date.now() < deadline) {
		if (tryAcquireLock(lockDir)) {
			acquired = true;
			break;
		}

		Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, delayMs);
		delayMs = Math.min(25, delayMs * 2);
	}

	try {
		return fn();
	} finally {
		if (acquired) releaseLock(lockDir);
	}
}

export async function withFileLock<T>(
	targetPath: string,
	fn: () => Promise<T>,
): Promise<T> {
	const lockDir = lockDirFor(targetPath);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let acquired = false;
	let delayMs = 4;

	while (Date.now() < deadline) {
		if (tryAcquireLock(lockDir)) {
			acquired = true;
			break;
		}

		await sleep(delayMs);
		delayMs = Math.min(40, delayMs * 2);
	}

	try {
		return await fn();
	} finally {
		if (acquired) releaseLock(lockDir);
	}
}
