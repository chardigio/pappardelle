// Running another copy of a space's agent CLI beside the agent, such as
// `agy -p /quota` or `codex queue`: with the profile's own environment, so a
// CODEX_HOME or HOME set in its `env:` or its command reaches it, and
// without the agent pane's PAPPARDELLE_* and TMUX* variables.

import {homedir} from 'node:os';
import path from 'node:path';
import {unwrapCommand} from './config-launch-flags.ts';
import type {ResolvedAgentProfile} from './config.ts';

/** The home an agent started in `cwd` with `env` keeps its files in. */
export function agentHome(env: NodeJS.ProcessEnv, cwd: string): string {
	return path.resolve(cwd, env['HOME'] || homedir());
}

/** A profile's command word with the environment its command line sets. */
export type SideCommandTarget = {
	command: string;
	env: Record<string, string>;
	unset: readonly string[];
};

export function profileSideCommand(
	profile: Pick<ResolvedAgentProfile, 'command' | 'env'>,
	baseEnv: NodeJS.ProcessEnv = process.env,
): SideCommandTarget | null {
	const unwrapped = unwrapCommand(
		profile.command,
		profile.env?.['HOME'] || baseEnv['HOME'] || homedir(),
	);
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
	return {executable: target.command, env};
}
