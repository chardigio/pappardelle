import {lstatSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {isPidAlive} from './file-lock.ts';

// A frame or proxy closed with its pane is often killed before it can remove
// its temp directories, so each names its own after its pid, and the next
// one to start removes those whose owner is gone.

/** The prefix for this process's own temp directories under `name`. */
export function ownedPrefix(name: string): string {
	return `${name}-${process.pid}-`;
}

// On a /tmp shared between users, another user's are theirs to remove.
export function removeAbandonedTempDirs(name: string, dir = tmpdir()): void {
	const owned = new RegExp(`^${name}-(\\d+)-`);
	for (const entry of readdirSync(dir)) {
		const owner = owned.exec(entry)?.[1];
		if (!owner || isPidAlive(Number(owner))) continue;
		const entryPath = path.join(dir, entry);
		try {
			if (lstatSync(entryPath).uid !== process.getuid?.()) continue;
			rmSync(entryPath, {recursive: true, force: true});
		} catch {
			// Gone already, or not removable; the next sweep tries again.
		}
	}
}
