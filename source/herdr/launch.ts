// Starting the rail outside herdr, on the herdr backend.
//
// The tmux path makes a `pappardelle-<repo>` session around the TUI and
// attaches to it. The herdr equivalent is a workspace labelled with the repo
// whose rail tab runs the same TUI command, with the user's terminal then
// handed to a herdr client showing it. A second `pappardelle` in the same repo
// finds the workspace by its label instead of stacking a duplicate beside it.

import {spawn, spawnSync} from 'node:child_process';
import type {Failed} from '../backend-port.ts';
import {isTuiDead, type TuiMarkerDao} from '../tui-marker.ts';
import {
	describeFailure,
	failed,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import type {HerdrNode} from './layout.ts';
import type {HerdrRpc} from './rpc.ts';

export type ServerStart = {kind: 'started'} | {kind: 'not-installed'} | Failed;
export type ClientExit =
	| {kind: 'exited'; code: number}
	| {kind: 'not-installed'}
	| Failed;

export type LaunchDeps = {
	rpc: HerdrRpc;
	/** Starts the herdr server the rpc talks to; called only when none answers. */
	startServer: () => Promise<ServerStart>;
	/** Hands this terminal to a herdr client until it exits. */
	attachClient: () => ClientExit;
	/** The rail's ready marker, which says whether a TUI still runs. */
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	isAlive?: (pid: number) => boolean;
};

export type RailLaunch = {
	repo: string;
	cwd: string;
	/** The TUI's command line, run by a shell. */
	command: string;
	env: Readonly<Record<string, string>>;
};

export type WorkspaceAttach =
	| {kind: 'attached'; exitCode: number}
	| {kind: 'not-installed'}
	| Failed;

function workspaceLabel(repoName: string): string {
	return `pappardelle:${repoName}`;
}

/**
 * The rail's pane. A shell is left behind when the TUI quits, so the next
 * `pappardelle` from outside finds the pane and runs the TUI in it again.
 */
export function railNode(launch: RailLaunch): HerdrNode {
	return {
		type: 'pane',
		label: 'rail',
		cwd: launch.cwd,
		command: [
			'/bin/sh',
			'-c',
			`${launch.command}; exec "\${SHELL:-/bin/sh}" -l`,
		],
		env: launch.env,
	};
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null
		? (value as Record<string, unknown>)
		: {};
}

async function listWorkspaces(
	deps: LaunchDeps,
): Promise<
	HerdrResult<Array<Record<string, unknown>>> | {kind: 'not-installed'}
> {
	let listed = await deps.rpc('workspace.list', {});
	if (!listed.ok && listed.failure.kind === 'server_not_running') {
		const started = await deps.startServer();
		if (started.kind === 'not-installed') return started;
		if (started.kind === 'failed') {
			return failed(
				reportedFailure({
					source: 'herdr',
					call: 'herdr server',
					code: 'server_not_running',
					message: started.reason,
				}),
			);
		}

		listed = await deps.rpc('workspace.list', {});
	}

	if (!listed.ok) return listed;
	const {workspaces} = listed.value;
	return succeeded(
		Array.isArray(workspaces) ? workspaces.map(entry => record(entry)) : [],
	);
}

/**
 * Bring the repo's rail up in its workspace: a workspace whose TUI runs is left
 * as it is; one whose TUI died gets the TUI again in its rail pane, or in a new
 * rail tab when that pane is gone; a repo with no workspace gets one.
 */
async function openRailWorkspace(
	launch: RailLaunch,
	deps: LaunchDeps,
): Promise<HerdrResult<void> | {kind: 'not-installed'}> {
	const listed = await listWorkspaces(deps);
	if ('kind' in listed) return listed;
	if (!listed.ok) return listed;

	const existing = listed.value.find(
		workspace => workspace['label'] === workspaceLabel(launch.repo),
	)?.['workspace_id'];
	if (typeof existing === 'string') {
		if (!isTuiDead(deps.tuiMarker, deps.isAlive)) {
			const focused = await deps.rpc('workspace.focus', {
				workspace_id: existing,
			});
			return focused.ok ? succeeded(undefined) : focused;
		}

		const railPane = deps.tuiMarker.read()?.paneId ?? '';
		const pane = await deps.rpc('pane.get', {pane_id: railPane});
		if (pane.ok && record(pane.value['pane'])['workspace_id'] === existing) {
			const ran = await deps.rpc('pane.send_input', {
				pane_id: railPane,
				text: launch.command,
				keys: ['Enter'],
			});
			if (!ran.ok) return ran;
			const focused = await deps.rpc('pane.focus', {pane_id: railPane});
			return focused.ok ? succeeded(undefined) : focused;
		}

		const applied = await deps.rpc('layout.apply', {
			workspace_id: existing,
			tab_label: 'rail',
			focus: true,
			root: railNode(launch),
		});
		return applied.ok ? succeeded(undefined) : applied;
	}

	const created = await deps.rpc('workspace.create', {
		cwd: launch.cwd,
		label: workspaceLabel(launch.repo),
		focus: true,
	});
	if (!created.ok) return created;
	const tab = record(created.value['tab'])['tab_id'];
	if (typeof tab !== 'string') {
		return failed(
			reportedFailure({
				source: 'herdr',
				call: 'workspace.create',
				code: null,
				message: 'the new workspace named no tab',
			}),
		);
	}

	// `workspace.create` takes no command, so its first tab is replaced by
	// the rail's.
	const applied = await deps.rpc('layout.apply', {
		tab_id: tab,
		tab_label: 'rail',
		focus: true,
		root: railNode(launch),
	});
	return applied.ok ? succeeded(undefined) : applied;
}

/**
 * Start or find the rail in a herdr workspace and hand the terminal to the
 * herdr client, as the tmux path attaches to its session. Ends when the
 * client does.
 */
export async function attachHerdrWorkspace(
	launch: RailLaunch,
	deps: LaunchDeps,
): Promise<WorkspaceAttach> {
	const opened = await openRailWorkspace(launch, deps);
	if ('kind' in opened) return opened;
	if (!opened.ok) {
		return {kind: 'failed', reason: describeFailure(opened.failure)};
	}

	const client = deps.attachClient();
	return client.kind === 'exited'
		? {kind: 'attached', exitCode: client.code}
		: client;
}

/**
 * The env a long-lived server (the herdr server, a herdr-core) is started
 * with. Every program it runs later inherits it, so nothing naming the space
 * or tmux pane of whoever happened to start it goes in.
 */
export function serverEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(env).filter(
			([name]) =>
				!name.startsWith('PAPPARDELLE_') &&
				name !== 'TMUX' &&
				name !== 'TMUX_PANE',
		),
	);
}

const SERVER_START_WAIT_MS = 10_000;
const SERVER_START_POLL_MS = 100;

/** Runs `herdr server` in the background and waits until `rpc` is answered. */
export function herdrServerStarter({
	session,
	rpc,
	env,
	now = Date.now,
	sleep = async ms =>
		new Promise(resolve => {
			setTimeout(resolve, ms);
		}),
}: {
	session: string | null;
	rpc: HerdrRpc;
	/** The env this process's children start from. */
	env: NodeJS.ProcessEnv;
	now?: () => number;
	sleep?: (ms: number) => Promise<unknown>;
}): () => Promise<ServerStart> {
	return async () => {
		const sessionArgs = session ? ['--session', session] : [];
		const spawned = await new Promise<ServerStart>(resolve => {
			const server = spawn('herdr', [...sessionArgs, 'server'], {
				detached: true,
				stdio: 'ignore',
				env: serverEnv(env),
			});
			server.once('error', (error: NodeJS.ErrnoException) => {
				resolve(
					error.code === 'ENOENT'
						? {kind: 'not-installed'}
						: {kind: 'failed', reason: `herdr server: ${error.message}`},
				);
			});
			server.once('spawn', () => {
				server.unref();
				resolve({kind: 'started'});
			});
		});
		if (spawned.kind !== 'started') return spawned;

		const deadline = now() + SERVER_START_WAIT_MS;
		while (now() < deadline) {
			const answered = await rpc('workspace.list', {});
			if (answered.ok || answered.failure.kind !== 'server_not_running')
				return spawned;
			await sleep(SERVER_START_POLL_MS);
		}

		return {
			kind: 'failed',
			reason: `herdr server did not answer within ${SERVER_START_WAIT_MS}ms`,
		};
	};
}

/** Runs the herdr client against `socket` with this terminal. */
export function herdrClient(
	socket: string,
	env: NodeJS.ProcessEnv,
): () => ClientExit {
	return () => {
		const client = spawnSync('herdr', [], {
			stdio: 'inherit',
			env: {...env, HERDR_SOCKET_PATH: socket},
		});
		if (client.error) {
			return (client.error as NodeJS.ErrnoException).code === 'ENOENT'
				? {kind: 'not-installed'}
				: {kind: 'failed', reason: `herdr: ${client.error.message}`};
		}

		return client.status === null
			? {kind: 'failed', reason: `herdr ended by ${client.signal}`}
			: {kind: 'exited', code: client.status};
	};
}
