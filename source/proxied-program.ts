// A companion command runs under the graphics proxy on a pty of its own, so
// tmux's #{pane_current_command} names the proxy. The proxy records its
// program's tty on its pane, and the program in that tty's foreground is
// what the pane runs.

import path from 'node:path';
import {runProcess} from './subprocess.ts';

/** On an inner pane: the tty the graphics proxy runs its program on. */
export const PROGRAM_TTY_OPTION = '@pappardelle_program_tty';

/** The command a pane runs: its proxied program's, when it has one. */
export async function paneCommand(
	current: string,
	programTty: string,
): Promise<string> {
	return (programTty && (await foregroundCommand(programTty))) || current;
}

/** The leader of `tty`'s foreground process group, or null if none. */
export async function foregroundCommand(tty: string): Promise<string | null> {
	const result = await runProcess('ps', [
		'-o',
		'pid=,tpgid=,comm=',
		'-t',
		tty.replace(/^\/dev\//, ''),
	]);
	const listed = result.kind === 'exited' ? result.stdout : '';
	for (const line of listed.split('\n')) {
		const [pid, foreground, ...comm] = line.trim().split(/\s+/);
		if (pid && pid === foreground && comm.length > 0)
			return path.basename(comm.join(' '));
	}

	return null;
}

/**
 * Whether the program that owns `tty`, such as a shell at its prompt, is in
 * its foreground rather than something it runs. True too when nothing is left
 * on it, and false when `ps` didn't say.
 */
export async function ttyLeaderInFront(tty: string): Promise<boolean> {
	const result = await runProcess('ps', [
		'-o',
		'stat=',
		'-t',
		tty.replace(/^\/dev\//, ''),
	]);
	if (result.kind !== 'exited') return false;
	const stats = result.stdout.trim();
	if (!stats) return true;
	// `s` marks the leader and `+` the foreground, on Linux and macOS.
	return stats
		.split('\n')
		.some(stat => stat.includes('s') && stat.includes('+'));
}
