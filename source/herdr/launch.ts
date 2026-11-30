// Starting the rail outside herdr, on the herdr backend.
//
// The tmux path re-execs Pappardelle inside a `pappardelle-<repo>` session and
// attaches to it. The herdr equivalent is a workspace whose root pane runs the
// same TUI command, with the user's terminal then attached to the herdr client
// that shows it.
//
// The workspace is labelled with the repo, so a second `pappardelle` in the
// same repo reuses it rather than stacking a duplicate beside it.

import {spawnSync} from 'node:child_process';
import {createLogger} from '../logger.ts';
import {runJsonCli, type CliOutput} from './cli.ts';
import {describeFailure, type HerdrResult} from './failure.ts';

const log = createLogger('herdr-launch');

export type LaunchDeps = {
	herdr: (args: readonly string[]) => Promise<HerdrResult<CliOutput>>;
};

function jsonObject(output: CliOutput): Record<string, unknown> {
	return output.kind === 'json' &&
		typeof output.value === 'object' &&
		output.value !== null
		? (output.value as Record<string, unknown>)
		: {};
}

function workspaceLabel(repoName: string): string {
	return `pappardelle:${repoName}`;
}

/**
 * Find the workspace already labelled for this repo, if a live one exists.
 */
export async function findRepoWorkspace(
	repoName: string,
	herdr: LaunchDeps['herdr'],
): Promise<string | null> {
	const listed = await herdr(['workspace', 'list']);
	if (!listed.ok) {
		log.debug(
			`Could not list herdr workspaces: ${describeFailure(listed.failure)}`,
		);
		return null;
	}

	const workspaces =
		(jsonObject(listed.value)['workspaces'] as
			| Array<Record<string, unknown>>
			| undefined) ?? [];
	const match = workspaces.find(
		workspace => workspace['label'] === workspaceLabel(repoName),
	);
	return typeof match?.['workspace_id'] === 'string'
		? match['workspace_id']
		: null;
}

/**
 * Create (or reuse) the repo's workspace and run `command` in its root pane.
 * Returns the workspace id, or null when herdr would not cooperate.
 */
export async function openRepoWorkspace(options: {
	repoName: string;
	cwd: string;
	command: string;
	env?: Record<string, string>;
	herdr: LaunchDeps['herdr'];
}): Promise<string | null> {
	const {repoName, cwd, command, env = {}, herdr} = options;

	const existing = await findRepoWorkspace(repoName, herdr);
	if (existing) {
		return existing;
	}

	const args = [
		'workspace',
		'create',
		'--label',
		workspaceLabel(repoName),
		'--cwd',
		cwd,
	];
	for (const [name, value] of Object.entries(env)) {
		args.push('--env', `${name}=${value}`);
	}

	const created = await herdr(args);
	if (!created.ok) {
		log.error(
			`Could not open a herdr workspace: ${describeFailure(created.failure)}`,
		);
		return null;
	}

	const answer = jsonObject(created.value);
	const workspace = answer['workspace'] as {workspace_id?: string} | undefined;
	const rootPane = answer['root_pane'] as {pane_id?: string} | undefined;
	const workspaceId = workspace?.workspace_id;
	const paneId = rootPane?.pane_id;
	if (!workspaceId || !paneId) return null;

	const ran = await herdr(['pane', 'run', paneId, command]);
	if (!ran.ok) {
		log.error(
			`Could not start the rail in herdr pane ${paneId}: ${describeFailure(ran.failure)}`,
		);
		return null;
	}

	await herdr(['workspace', 'focus', workspaceId]);
	return workspaceId;
}

/** `true` when the herdr CLI is on PATH, so the backend can actually run. */
async function herdrAvailable(): Promise<boolean> {
	const version = await runJsonCli('herdr', ['--version']);
	return version.ok;
}

/**
 * Start the rail in a herdr workspace and attach the terminal to it.
 *
 * Returns true once the client has been handed the terminal (which normally
 * ends this process), false when herdr could not be used at all.
 */
export async function launchHerdrWorkspace(
	repoName: string,
	command: string,
	cwd: string,
	env: Record<string, string>,
): Promise<boolean> {
	if (!(await herdrAvailable())) {
		console.error(
			'\x1b[31mError: backend is herdr but the `herdr` command is not installed.\x1b[0m',
		);
		console.error(
			'Install it from https://herdr.dev, or set PAPPARDELLE_BACKEND=tmux.',
		);
		return false;
	}

	const workspaceId = await openRepoWorkspace({
		repoName,
		cwd,
		command,
		env,
		herdr: async args => runJsonCli('herdr', args),
	});
	if (!workspaceId) {
		console.error(
			'\x1b[31mError: could not open a herdr workspace for this repo.\x1b[0m',
		);
		return false;
	}

	// Attach the terminal to the herdr client, as the tmux path attaches to its
	// session. stdio is inherited so the client owns the terminal from here on.
	spawnSync('herdr', [], {stdio: 'inherit', env: process.env});
	return true;
}
