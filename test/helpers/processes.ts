import {execFileSync} from 'node:child_process';

/** The pids of the running processes whose command line has every one of `texts`. */
export function processesNaming(...texts: string[]): number[] {
	// One -o per column: a header given with `=` runs to the end of its
	// argument on some systems.
	return execFileSync('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'args='], {
		encoding: 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	})
		.split('\n')
		.filter(line => texts.every(text => line.includes(text)))
		.map(line => Number.parseInt(line, 10))
		.filter(pid => pid !== process.pid);
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Kill what `processesNaming` finds. For a teardown. */
export function killProcessesNaming(...texts: string[]): void {
	for (const pid of processesNaming(...texts)) {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {}
	}
}

/**
 * Let what `processesNaming` finds exit on its own for a while, then kill
 * it, and resolve once none is left. For a teardown about to remove a
 * directory those processes may still write to.
 */
export async function stopProcessesNaming(
	text: string,
	graceMs = 3000,
): Promise<void> {
	const deadline = Date.now() + graceMs;
	while (processesNaming(text).length > 0 && Date.now() < deadline)
		await Bun.sleep(50);
	const left = processesNaming(text);
	killProcessesNaming(text);
	while (left.some(pid => isAlive(pid))) await Bun.sleep(20);
}

/**
 * Let `pids` exit on their own for a while, then kill what is left, and
 * resolve once none is alive. For a teardown about to remove a directory
 * they may still write to.
 */
export async function stopPids(
	pids: readonly number[],
	graceMs = 3000,
): Promise<void> {
	const deadline = Date.now() + graceMs;
	while (pids.some(pid => isAlive(pid)) && Date.now() < deadline)
		await Bun.sleep(50);
	for (const pid of pids) {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {}
	}

	while (pids.some(pid => isAlive(pid))) await Bun.sleep(20);
}
