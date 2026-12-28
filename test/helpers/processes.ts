import {execFileSync} from 'node:child_process';
import {isPidAlive} from '../../source/file-lock.ts';

/** One line per running process, with the `ps` columns asked for. */
export function processLines(...columns: string[]): string[] {
	// One -o per column: a header given with `=` runs to the end of its
	// argument on some systems. Agents' command lines can pass 1 MiB together,
	// the default buffer.
	return execFileSync(
		'ps',
		['-A', '-ww', ...columns.flatMap(column => ['-o', `${column}=`])],
		{encoding: 'utf8', maxBuffer: 16 * 1024 * 1024},
	).split('\n');
}

/** The pids of the running processes whose command line has every one of `texts`. */
export function processesNaming(...texts: string[]): number[] {
	return processLines('pid', 'args')
		.filter(line => texts.every(text => line.includes(text)))
		.map(line => Number.parseInt(line, 10))
		.filter(pid => pid !== process.pid);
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
	while (left.some(pid => isPidAlive(pid))) await Bun.sleep(20);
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
	while (pids.some(pid => isPidAlive(pid)) && Date.now() < deadline)
		await Bun.sleep(50);
	for (const pid of pids) {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {}
	}

	while (pids.some(pid => isPidAlive(pid))) await Bun.sleep(20);
}
