import {readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

// A frame or proxy closed with its pane is often killed before it can remove
// its temp directories, so each names its own after its pid, and the next
// one to start removes those whose owner is gone.

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** The prefix for this process's own temp directories under `name`. */
export function ownedPrefix(name: string): string {
	return `${name}-${process.pid}-`;
}

export function removeAbandonedTempDirs(name: string, dir = tmpdir()): void {
	const owned = new RegExp(`^${name}-(\\d+)-`);
	for (const entry of readdirSync(dir)) {
		const owner = owned.exec(entry)?.[1];
		if (owner && !isRunning(Number(owner)))
			rmSync(path.join(dir, entry), {recursive: true, force: true});
	}
}
