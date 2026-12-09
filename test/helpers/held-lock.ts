import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

/**
 * Leave `target`'s file lock held by a live process other than this one, the
 * test runner that started it, so nothing reclaims it.
 */
export async function holdLockInParent(target: string): Promise<void> {
	const lockPath = `${target}.lock`;
	await mkdir(lockPath, {recursive: true});
	await writeFile(
		path.join(lockPath, `${process.ppid}-${crypto.randomUUID()}`),
		'',
	);
}
