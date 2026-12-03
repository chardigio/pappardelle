// Running another copy of a space's agent CLI beside the agent, such as
// `agy -p /quota` or `codex queue`: with the profile's own environment, so a
// CODEX_HOME or HOME set in its `env:` or its command reaches it, and
// without the agent pane's PAPPARDELLE_* and TMUX* variables.

import {homedir} from 'node:os';
import path from 'node:path';
import {unwrapCommand} from './config-launch-flags.ts';
import type {ResolvedAgentProfile} from './config.ts';

/** A profile's command word with the environment its command line sets. */
export type SideCommandTarget = {
	command: string;
	env: Record<string, string>;
	unset: readonly string[];
};

export function profileSideCommand(
	profile: Pick<ResolvedAgentProfile, 'command' | 'env'>,
): SideCommandTarget | null {
	const unwrapped = unwrapCommand(profile.command);
	return unwrapped
		? {
				command: unwrapped.word,
				env: {...profile.env, ...unwrapped.env},
				unset: unwrapped.unset,
			}
		: null;
}

/**
 * Strip `PAPPARDELLE_*`, `TMUX*` and `REX_*` so the side command does not
 * trigger session-recording hooks or interact with the caller's tmux or Rex
 * session.
 */
export function sanitizedSideEnv(
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(env).filter(
			([name]) =>
				!name.startsWith('PAPPARDELLE_') &&
				!name.startsWith('TMUX') &&
				!name.startsWith('REX_'),
		),
	);
}

/** The executable and environment to spawn a side command with. */
export function sideCommandSpawn(
	target: Pick<SideCommandTarget, 'command'> &
		Partial<Pick<SideCommandTarget, 'env' | 'unset'>>,
	baseEnv: NodeJS.ProcessEnv = process.env,
): {executable: string; env: NodeJS.ProcessEnv} {
	const dropped = new Set(target.unset ?? []);
	const env = Object.fromEntries(
		Object.entries(sanitizedSideEnv({...baseEnv, ...target.env})).filter(
			([name]) => !dropped.has(name),
		),
	);
	return {executable: expandLeadingTilde(target.command, env), env};
}

function expandLeadingTilde(command: string, env: NodeJS.ProcessEnv): string {
	if (!command.startsWith('~/')) return command;
	const home = env['HOME'] || homedir();
	return path.join(home, command.slice(2));
}
