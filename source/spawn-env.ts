import {BACKEND_ENV_VAR, type TerminalBackendName} from './backend.ts';
import {bunForChildren, isStandalone} from './runtime.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';

/**
 * Build env object for spawning the idow script.
 * Passes PAPPARDELLE_PROJECT_ROOT so the shell scripts resolve config
 * from the user's project directory, not the pappardelle source repo, and
 * PAPPARDELLE_MAIN_REPO_ROOT so nothing downstream re-derives it — idow hands
 * it on to the workspace's tmux sessions, where the Claude Code hooks read it
 * instead of resolving the main checkout on every tool use.
 *
 * PAPPARDELLE_REGISTER_SPACE tells idow that a Pappardelle that lists spaces
 * started it, so idow records the space before it starts any session.
 *
 * PAPPARDELLE_BACKEND carries the backend this process resolved, so idow and
 * the sessions it starts never resolve one of their own.
 */
export function buildSpawnEnv(
	repoRoot: string,
	mainRepoRoot: string,
	backend: TerminalBackendName,
): NodeJS.ProcessEnv {
	return {
		...process.env,
		PAPPARDELLE_BUN: bunForChildren(),
		PAPPARDELLE_EXECUTABLE: isStandalone ? process.execPath : undefined,
		PAPPARDELLE_PROJECT_ROOT: repoRoot,
		PAPPARDELLE_REGISTER_SPACE: '1',
		PAPPARDELLE_MAIN_REPO_ROOT: mainRepoRoot,
		[BACKEND_ENV_VAR]: backend,
	};
}

/**
 * The variables that name a space, which `callerFromEnv` reads back. The main
 * space's PAPPARDELLE_SPACE is empty, set rather than left out so a value the
 * server running it inherited never names another space: the hook finds main
 * from its stored worktree.
 */
export function spaceEnv(
	spaceKey: string,
	repoName: string,
): Record<string, string> {
	return {
		PAPPARDELLE_REPO: repoName,
		PAPPARDELLE_SPACE: spaceKey === MAIN_WORKTREE_KEY ? '' : spaceKey,
	};
}

/**
 * The env of a space's agent, companion and splits. Mirrors SESSION_ENV in
 * start-agent-session.sh, which covers sessions that idow makes; this covers
 * the ones the TUI makes itself (the main space, and any space whose sessions
 * are gone after a reboot).
 *
 * The variables go on each program because the server running it is
 * long-lived: its own environment is whatever the process that started it
 * had.
 *
 * PAPPARDELLE_REPO qualifies the hook's status key, since spaces of two repos
 * can share a key. PAPPARDELLE_BACKEND tells anything the program runs which
 * backend holds it, so none resolves one of its own.
 */
export function sessionEnv(
	spaceKey: string,
	repoName: string,
	mainRepoRoot: string | undefined,
	backend: TerminalBackendName,
): Record<string, string> {
	return {
		...spaceEnv(spaceKey, repoName),
		...(mainRepoRoot ? {PAPPARDELLE_MAIN_REPO_ROOT: mainRepoRoot} : {}),
		[BACKEND_ENV_VAR]: backend,
	};
}

/**
 * The env only the agent gets, mirroring AGENT_SESSION_ENV in
 * start-agent-session.sh. The agent profile's env comes first, so
 * pappardelle's own variables win a name clash. Pi and agy report their status
 * to the pane monitor only when asked, since tmux cannot answer the terminal
 * probe they would otherwise send; the monitor captures the reports without
 * changing the terminal transport.
 *
 * A profile that sets HOME would move the hooks' default database, at
 * HOME/.pappardelle/state.db, away from the one pappardelle reads, so the agent
 * is pointed at `stateDb`. It would also move every other file pappardelle
 * keeps under the home (config, send locks, supervise logs) and the home the
 * agent's own `pappardelle` calls hand another space's agent CLI, so the shim
 * gives pappardelle `userHome` back as HOME.
 */
export function agentSessionEnv(
	profileEnv: Record<string, string> | undefined,
	pappardelle: {stateDb: string; userHome: string},
): Record<string, string> {
	return {
		...profileEnv,
		...(profileEnv?.['HOME'] === undefined
			? {}
			: {
					PAPPARDELLE_STATE_DB: pappardelle.stateDb,
					PAPPARDELLE_USER_HOME: pappardelle.userHome,
				}),
		PI_PROGRAM_STATUS: '1',
		AGY_CLI_OSC7501: 'on',
	};
}
