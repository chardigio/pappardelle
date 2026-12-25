// The Rex block a repo's rail runs in, however it is started: opened by
// `pappardelle`, rerun by the TUI after an update, or by `pappardelle restart`.

import {BACKEND_ENV_VAR} from '../backend.ts';
import {REX_TERMINAL_FLAVOR} from './blocks.ts';

export function rexWindowTitle(repo: string): string {
	return `🍝 ${repo}`;
}

/**
 * Run through the user's shell for the PATH its startup files set, as a pane's
 * program is, but with no shell to fall back to: Rex closes the block when the
 * TUI quits. The env is the block's own, which Rex gives it again after a
 * server restart, so the rail stays on `server`. The rail reports itself to
 * Rex with the token Rex gives it.
 */
export function railBlock(rail: {
	title: string;
	cwd: string;
	command: string;
	server: string | null;
}) {
	return {
		flavor: REX_TERMINAL_FLAVOR,
		label: rail.title,
		options: {
			shell: process.env['SHELL'] || '/bin/sh',
			interactive: true,
			login: false,
			cwd: rail.cwd,
			env: {
				...(rail.server && {REX_SERVER: rail.server}),
				[BACKEND_ENV_VAR]: 'rex',
			},
			command: ['/bin/sh', '-c', rail.command],
		},
	};
}
