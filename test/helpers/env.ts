import fs from 'node:fs';
import path from 'node:path';

/**
 * Whether an inherited variable is a space's own. A run started inside a
 * space, or by a timer service, inherits that space's PAPPARDELLE_*, and the
 * state ones (PAPPARDELLE_STATE_DB, PAPPARDELLE_STATUS_SOCKET, ...) point past
 * any HOME at the real database. A test run keeps only its own
 * PAPPARDELLE_TEST_* switches.
 */
export function isHostPappardelleEnv(name: string): boolean {
	return (
		name.startsWith('PAPPARDELLE_') && !name.startsWith('PAPPARDELLE_TEST_')
	);
}

/**
 * What leads a process to a herdr-core, herdr server or Herdr window. The core
 * sets the HC_* ones in every terminal it runs and herdr the HERDR_* ones in
 * every pane, so a run started from either would reach the user's own.
 */
export const herdrHostEnv = [
	'HC_SOCKET',
	'HC_SESSION',
	'HC_TERMINAL_ID',
	'HC_TERMINAL_SOCKET',
	'HC_SCOPE',
	'HERDR_ENV',
	'HERDR_SOCKET_PATH',
	'HERDR_SESSION',
	'HERDR_PANE_ID',
	'HERDR_TAB_ID',
	'HERDR_WORKSPACE_ID',
	'HERDR_APP_HOME',
] as const;

/**
 * What leads a process to a Rex server, session, block or client. Rex sets
 * REX_SESSION and REX_BLOCK in every terminal block, so a test run started
 * from Rex would otherwise reach the user's own Rex server.
 */
export const rexHostEnv = [
	'REX_SERVER',
	'REX_SESSION',
	'REX_BLOCK',
	'REX_CLIENT',
	'REX_CONFIG',
] as const;

const droppedForTestRuns = new Set<string>([
	...herdrHostEnv,
	...rexHostEnv,
	// TMUX makes a tmux client talk to the server the run was started from.
	'TMUX',
	'TMUX_PANE',
	// These move the agents' config dirs off HOME, so they would point tests
	// at the developer's own Claude and Codex config.
	'CLAUDE_CONFIG_DIR',
	'CODEX_HOME',
	// tmux reads its config from XDG_CONFIG_HOME, so these would bring the
	// developer's config back past the throwaway HOME.
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'XDG_STATE_HOME',
	'XDG_CACHE_HOME',
	// Rex and the desktop's keyring keep their sockets in the runtime dir, and
	// the session bus names it again.
	'XDG_RUNTIME_DIR',
	'DBUS_SESSION_BUS_ADDRESS',
	'SSH_AUTH_SOCK',
	// The Claude session a run was started from, which takes messages here.
	'CLAUDE_CODE_MESSAGING_SOCKET',
]);

/**
 * Whether a test run keeps `name` from its processes: it leads back to the
 * developer's own servers, sessions, config or state, or holds a credential
 * that a real agent or tracker CLI would use.
 */
export function isDroppedForTestRuns(name: string): boolean {
	return (
		isHostPappardelleEnv(name) ||
		droppedForTestRuns.has(name) ||
		/API_KEY|ACCESS_KEY|SECRET|TOKEN|CREDENTIALS/.test(name)
	);
}

/**
 * A HOME for one test run, so nothing it starts reads or writes the
 * developer's ~/.pappardelle, ~/.claude.json or shell history. Under /tmp:
 * the sockets tests create under HOME would pass the ~104-byte unix socket
 * limit under macOS's long os.tmpdir().
 */
export function makeThrowawayHome(): string {
	const home = fs.mkdtempSync('/tmp/ph-');
	// Without a .zshrc, a zsh started in a test's tmux pane opens its first-run
	// wizard, which takes the keys the test types.
	fs.writeFileSync(path.join(home, '.zshrc'), '');
	return home;
}

/**
 * `searchPath` with the running bun's directory first. A version manager's
 * bun shim finds its config through HOME, so under a throwaway HOME it would
 * fail; whatever a test run starts that runs bun gets this one.
 */
export function pathWithBun(searchPath = process.env['PATH']): string {
	return [path.dirname(process.execPath), searchPath].join(path.delimiter);
}

/**
 * The environment a test run starts its processes with: `source` with
 * nothing {@link isDroppedForTestRuns} drops, and `home` as HOME. Bun reads
 * HOME once at startup, so it has to be in the environment the process starts
 * with.
 */
export function testRunEnv(
	home: string,
	source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return {
		...Object.fromEntries(
			Object.entries(source).filter(([name]) => !isDroppedForTestRuns(name)),
		),
		PATH: pathWithBun(source['PATH']),
		HOME: home,
		// zsh reads its rc files from ZDOTDIR, past HOME.
		ZDOTDIR: home,
		// Every git commit and fetch otherwise detaches a `git maintenance run
		// --auto`, which can still be writing into a test's repo after the test
		// removed it. Set through the environment rather than HOME's .gitconfig
		// so it also reaches the gits that tests start under a HOME of their own.
		GIT_CONFIG_COUNT: '1',
		GIT_CONFIG_KEY_0: 'maintenance.auto',
		GIT_CONFIG_VALUE_0: 'false',
	};
}

/** Copy `source` without the variables {@link isHostPappardelleEnv} drops. */
export function stripHostPappardelleEnv(
	source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(source).filter(([key]) => !isHostPappardelleEnv(key)),
	);
}
