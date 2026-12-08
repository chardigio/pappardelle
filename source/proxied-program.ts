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
