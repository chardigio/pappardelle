// A Codex TUI given any `-c` override, which every Pappardelle launch passes
// (effort, the companion rules), runs its threads in-process even when the
// app-server daemon is up, so its prompts can only be read from the screen.
// `--remote` attaches it to the daemon instead, but the daemon drops the
// `developer_instructions` override; the rules then reach it through the
// worktree's project config, which install-agent-rules.sh writes.

import {homedir} from 'node:os';
import path from 'node:path';
import {codexControlSocket} from './codex-app-server.ts';
import {codexHome, MCP_SERVER, registeredServer} from './codex-config.ts';
import {quoteLaunchValue, unwrapCommand} from './config-launch-flags.ts';
import {createLogger} from './logger.ts';
import {pathExists} from './path-exists.ts';
import {processFailure, runProcess, succeeded} from './subprocess.ts';

const log = createLogger('codex-daemon');

/** Starting cold, the daemon installs itself first, which takes a few seconds. */
export const DAEMON_START_TIMEOUT_MS = 15_000;

/** Mirrors the first line install-agent-rules.sh writes. */
export const CODEX_RULES_MARKER =
	"# Pappardelle's companion rules for this space's Codex, rewritten at each launch.";

function unwrapCodex(command: string, env: NodeJS.ProcessEnv) {
	return unwrapCommand(command, env['HOME'] || homedir());
}

async function projectConfigIsOurs(worktree: string): Promise<boolean> {
	let text: string;
	try {
		text = await Bun.file(path.join(worktree, '.codex', 'config.toml')).text();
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
	const unwrapped = unwrapCodex(command, env);
	if (!unwrapped) return '';
	const daemonEnv = {...env, ...unwrapped.env};
	if (!(await projectConfigIsOurs(worktree))) {
		log.info(
			`${worktree}/.codex/config.toml isn't Pappardelle's, so Codex runs without its daemon there`,
		);
		return '';
	}

	const started = await runProcess(
		unwrapped.word,
		['app-server', 'daemon', 'start'],
		{cwd: worktree, env: daemonEnv, timeoutMs},
	);
	if (!succeeded(started)) {
		log.warn(
			`Codex's app-server daemon didn't start (${processFailure(started)}), so Codex runs in-process and its prompts are read from the screen`,
		);
		return '';
	}

	return `--remote ${quoteLaunchValue(`unix://${codexControlSocket(daemonEnv)}`)}`;
}

/**
 * The args that hand a Codex partner's PAPPARDELLE_* variables to its
 * Pappardelle MCP server, or '' where Codex has no such server: it refuses to
 * start on settings for one it doesn't know. Codex passes a server none of
 * them by itself, and a partner runs in the main checkout, so without its name
 * the server would answer it as the main space. They keep Codex in-process:
 * the daemon runs one server for every thread.
 */
export async function codexPartnerArgs(
	command: string,
	env: NodeJS.ProcessEnv,
): Promise<string> {
	const home = codexHome({...env, ...unwrapCodex(command, env)?.env});
	const file = path.join(home, 'config.toml');
	if (!(await pathExists(file))) return '';
	let server;
	try {
		server = registeredServer(await Bun.file(file).text());
	} catch (error) {
		log.warn(
			`Could not read ${file}, so this partner's MCP server takes it for the main space`,
			error instanceof Error ? error : undefined,
		);
		return '';
	}

	if (!server) return '';
	// The override replaces the list the user gave the server.
	const names = new Set([
		...(server.env_vars ?? []).filter(name => typeof name === 'string'),
		...Object.keys(env).filter(name => name.startsWith('PAPPARDELLE_')),
	]);
	return `-c ${quoteLaunchValue(
		`mcp_servers.${MCP_SERVER}.env_vars=${JSON.stringify([...names])}`,
	)}`;
}
