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
import {
	describeFailure,
	failed,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import type {Failed} from '../backend-port.ts';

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

/** The workspace already labelled for this repo, or null when there is none. */
export async function findRepoWorkspace(
	repoName: string,
	herdr: LaunchDeps['herdr'],
): Promise<HerdrResult<string | null>> {
	const listed = await herdr(['workspace', 'list']);
	if (!listed.ok) return listed;

	const workspaces =
		(jsonObject(listed.value)['workspaces'] as
			| Array<Record<string, unknown>>
			| undefined) ?? [];
	const match = workspaces.find(
		workspace => workspace['label'] === workspaceLabel(repoName),
	);
	return succeeded(
		typeof match?.['workspace_id'] === 'string' ? match['workspace_id'] : null,
	);
}

function launchFailure(message: string): HerdrResult<never> {
	return failed(
		reportedFailure({
			source: 'herdr',
			call: 'herdr workspace create',
			code: null,
			message,
		}),
	);
}

/** Create (or reuse) the repo's workspace and run `command` in its root pane. */
export async function openRepoWorkspace(options: {
	repoName: string;
	cwd: string;
	command: string;
	env?: Record<string, string>;
	herdr: LaunchDeps['herdr'];
}): Promise<HerdrResult<string>> {
	const {repoName, cwd, command, env = {}, herdr} = options;

	// A listing that failed says nothing about whether the workspace exists,
	// and creating one anyway would stack a duplicate beside it.
	const existing = await findRepoWorkspace(repoName, herdr);
	if (!existing.ok) return existing;
	if (existing.value) return succeeded(existing.value);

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
	if (!created.ok) return created;

	const answer = jsonObject(created.value);
	const workspace = answer['workspace'] as {workspace_id?: string} | undefined;
	const rootPane = answer['root_pane'] as {pane_id?: string} | undefined;
	const workspaceId = workspace?.workspace_id;
	const paneId = rootPane?.pane_id;
	if (!workspaceId || !paneId) {
		return launchFailure('the new workspace named no workspace or root pane');
	}

	const ran = await herdr(['pane', 'run', paneId, command]);
	if (!ran.ok) return ran;

	const focused = await herdr(['workspace', 'focus', workspaceId]);
	if (!focused.ok) log.warn(describeFailure(focused.failure));
	return succeeded(workspaceId);
}

export type WorkspaceAttach =
	| {kind: 'attached'; exitCode: number}
	| {kind: 'not-installed'}
	| Failed;

/**
 * Start the rail in a herdr workspace and hand the terminal to the herdr
 * client, as the tmux path attaches to its session. Ends when the client does.
 */
export async function attachHerdrWorkspace(
	repoName: string,
	command: string,
	cwd: string,
	env: Record<string, string>,
): Promise<WorkspaceAttach> {
	const version = await runJsonCli('herdr', ['--version']);
	if (!version.ok) {
		return version.failure.transport === 'spawn'
			? {kind: 'not-installed'}
			: {kind: 'failed', reason: describeFailure(version.failure)};
	}

	const workspace = await openRepoWorkspace({
		repoName,
		cwd,
		command,
		env,
		herdr: async args => runJsonCli('herdr', args),
	});
	if (!workspace.ok) {
		return {kind: 'failed', reason: describeFailure(workspace.failure)};
	}

	// stdio is inherited so the client owns the terminal from here on.
	const client = spawnSync('herdr', [], {stdio: 'inherit', env: process.env});
	if (client.error) {
		return {kind: 'failed', reason: `herdr: ${client.error.message}`};
	}

	if (client.status === null) {
		return {kind: 'failed', reason: `herdr ended by ${client.signal}`};
	}

	return {kind: 'attached', exitCode: client.status};
}

/** `attachHerdrWorkspace` for cli.tsx: true once the client had the terminal. */
export async function launchHerdrWorkspace(
	repoName: string,
	command: string,
	cwd: string,
	env: Record<string, string>,
): Promise<boolean> {
	const attached = await attachHerdrWorkspace(repoName, command, cwd, env);
	switch (attached.kind) {
		case 'attached': {
			return true;
		}

		case 'not-installed': {
			console.error(
				'\x1b[31mError: backend is herdr but the `herdr` command is not installed.\x1b[0m',
			);
			console.error(
				'Install it from https://herdr.dev, or set PAPPARDELLE_BACKEND=tmux.',
			);
			return false;
		}

		case 'failed': {
			console.error(
				`\x1b[31mError: could not open a herdr workspace for this repo: ${attached.reason}\x1b[0m`,
			);
			return false;
		}
	}
}
