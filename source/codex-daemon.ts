// A Codex TUI given any `-c` override, which every Pappardelle launch passes
// (effort, the companion rules), runs its threads in-process even when the
// app-server daemon is up, so its prompts can only be read from the screen.
// `--remote` attaches it to the daemon instead, but the daemon drops the
// `developer_instructions` override; the rules then reach it through the
// worktree's project config, which install-agent-rules.sh writes.

import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {codexControlSocket} from './codex-app-server.ts';
import {quoteLaunchValue, unwrapCommand} from './config-launch-flags.ts';
import {createLogger} from './logger.ts';

const execFileAsync = promisify(execFile);
const log = createLogger('codex-daemon');

/** Starting cold, the daemon installs itself first, which takes a few seconds. */
export const DAEMON_START_TIMEOUT_MS = 15_000;

/** Mirrors the first line install-agent-rules.sh writes. */
export const CODEX_RULES_MARKER =
	"# Pappardelle's companion rules for this space's Codex, rewritten at each launch.";

function projectConfigIsOurs(worktree: string): boolean {
	let text: string;
	try {
		text = readFileSync(path.join(worktree, '.codex', 'config.toml'), 'utf8');
	} catch {
		return true;
	}

	return text.split('\n', 1)[0] === CODEX_RULES_MARKER;
}

/**
 * The args that attach a Codex agent to its app-server daemon, after starting
 * the daemon if it isn't running, or '' to launch it in-process as before:
 * when the daemon won't start, or the worktree has a project config of its
 * own the rules can't go in. `env` is what the agent runs with, so the daemon
 * and the TUI share its CODEX_HOME.
 */
export async function codexRemoteArgs(
	command: string,
	worktree: string,
	env: NodeJS.ProcessEnv,
	{timeoutMs = DAEMON_START_TIMEOUT_MS}: {timeoutMs?: number} = {},
): Promise<string> {
	const unwrapped = unwrapCommand(command);
	if (!unwrapped) return '';
	const daemonEnv = {...env, ...unwrapped.env};
	if (!projectConfigIsOurs(worktree)) {
		log.info(
			`${worktree}/.codex/config.toml isn't Pappardelle's, so Codex runs without its daemon there`,
		);
		return '';
	}

	try {
		await execFileAsync(unwrapped.word, ['app-server', 'daemon', 'start'], {
			cwd: worktree,
			env: daemonEnv,
			timeout: timeoutMs,
		});
	} catch (error) {
		log.warn(
			"Codex's app-server daemon didn't start, so Codex runs in-process and its prompts are read from the screen",
			error instanceof Error ? error : undefined,
		);
		return '';
	}

	return `--remote ${quoteLaunchValue(`unix://${codexControlSocket(daemonEnv)}`)}`;
}
