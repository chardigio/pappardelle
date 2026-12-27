import type {
	AgentListing,
	RestartOutcome,
	TerminalBackend,
} from './backend-port.ts';
import type {TerminalBackendName} from './backend.ts';
import {listKnownRepos} from './state-db.ts';
import {cliFilePath} from './runtime.ts';
import {homedir} from 'node:os';
import {
	attachOuterSession,
	currentDefaultServerSession,
	defaultServerTmuxEnv,
	defaultServerTmuxRunner,
	innerTmuxArgs,
	innerTmuxRunner,
	isInTmux,
	isOnInnerServer,
	type OuterTmuxRunner,
} from './tmux.ts';
import {shellQuote} from './shell-quote.ts';
import {exitCode, startDetached} from './subprocess.ts';
import {
	listRunningTuis,
	listSessionNames,
	plural,
	restartAndVerifyTui,
	restartTuiArgs,
	restartTuis,
	type RestartTiming,
	tuiLaunchCommand,
	tuiListPane,
} from './tui-sessions.ts';
import {keysToBringBack, type RestoredSpacesDao} from './restored-spaces.ts';
import type {SpaceIdentityDao} from './space-identity.ts';
import {stateDaosByRepo} from './state-daos.ts';
import type {StateSettings} from './state-env.ts';
import {prepareStateDb} from './state-prepare.ts';
import {liveSpaceKeys, reportedAgents} from './tmux-runtime.ts';
import {DEFAULT_REPO_STATE_ROOT, type TuiMarkerDao} from './tui-marker.ts';
import {confirm} from './confirm.ts';
import {runStatusTmux} from './program-status-monitor.ts';
import {tmuxArgv} from './tmux-argv.ts';

// `pappardelle restart` reruns this repo's TUI in its pane, on the build that
// ran the command, and waits for it to report ready.
// `pappardelle restart --hard` also ends every agent/companion session (the
// inner tmux server). It records the spaces it took down, so each repo's next
// TUI starts them again, and each agent resumes its own conversation.

export type RestartCommandDeps = {
	tmux: OuterTmuxRunner;
	innerTmux: OuterTmuxRunner;
	repoStateRoot: string;
	/** Every repo with Pappardelle state, whose TUIs may be running. */
	knownRepos: () => Promise<string[]>;
	tuiMarker: (repo: string) => Pick<TuiMarkerDao, 'read'>;
	identities: (repo: string) => Pick<SpaceIdentityDao, 'list'>;
	restoredSpaces: (repo: string) => Pick<RestoredSpacesDao, 'mark'>;
	/** The repo's agents, listed before the kill. */
	agents: (repo: string) => Promise<AgentListing>;
	launchCommand: string;
	cliPath: string;
	timing?: Partial<RestartTiming>;
	currentSession: () => Promise<string | null>;
	onInnerServer: boolean;
	innerSocket: string;
	inTmux: boolean;
	attach: (sessionName: string) => number;
	runDetached: (steps: string[][]) => void;
	isTTY: boolean;
	confirm: (question: string) => Promise<boolean>;
	print: (line: string) => void;
};

/** The backend a restart reaches the rail through. */
export type RailBackend = Pick<TerminalBackend, 'name' | 'railTools'>;

export function railNotSupported(
	command: string,
	backend: TerminalBackendName,
): string {
	return `${command} is not supported under backend: ${backend}`;
}

/** `pappardelle restart`: rerun this repo's rail, where its backend can. */
export async function restartRail(
	rail: RailBackend,
	print: (line: string) => void,
): Promise<number> {
	if (!rail.railTools) {
		print(railNotSupported('pappardelle restart', rail.name));
		return 1;
	}

	const restarted = await rail.railTools.restart();
	if (restarted.kind === 'restarted') return 0;
	print(restarted.reason);
	return 1;
}

export async function restartRepo(
	repoName: string,
	deps: RestartCommandDeps,
): Promise<RestartOutcome> {
	const tui = listRunningTuis(deps.tmux, await deps.knownRepos()).find(
		running => running.repo === repoName,
	);
	if (!tui) {
		deps.print(
			`No running Pappardelle TUI for ${repoName}. Start one with pappardelle.`,
		);
		return {kind: 'restarted'};
	}

	const restarted = await restartAndVerifyTui(
		tui,
		deps.launchCommand,
		deps.cliPath,
		deps,
	);
	if (restarted.kind === 'failed' || deps.inTmux || !deps.isTTY)
		return restarted;
	const status = deps.attach(tui.session);
	return status === 0
		? restarted
		: {
				kind: 'failed',
				reason: `Restarted ${tui.session}, but tmux attach exited ${status}`,
			};
}

export async function hardRestart(
	yes: boolean,
	deps: RestartCommandDeps,
): Promise<number> {
	const running = listRunningTuis(deps.tmux, await deps.knownRepos());
	const innerSessions = listSessionNames(deps.innerTmux);
	const innerCount = innerSessions.length;

	if (!yes) {
		if (!deps.isTTY) {
			deps.print(
				'restart --hard needs --yes when not run from a terminal; it ends every agent session.',
			);
			return 1;
		}

		const restartPart =
			running.length === 0
				? ''
				: ` and restart ${running.length} ${plural(
						running.length,
						'TUI',
					)} (${running.map(tui => tui.session).join(', ')})`;
		const ok = await deps.confirm(
			`End ${innerCount} agent/companion ${plural(
				innerCount,
				'session',
			)} (agents resume their conversations)${restartPart}? [y/N] `,
		);
		if (!ok) return 0;
	}

	await markTakenDown(new Set(innerSessions), deps);

	// The inner server dies before any TUI restarts. A TUI respawned first could
	// attach its viewers to the old sessions, and its cached selection would
	// then keep the dead viewers on screen after the kill.
	if (deps.onInnerServer) {
		// Killing the inner server ends this process, so a detached child runs
		// the kill and the restarts, and nothing is left to confirm them.
		const restarts: string[][] = [];
		for (const tui of running) {
			const pane = tuiListPane(
				tui.session,
				deps.tmux,
				deps.tuiMarker(tui.repo).read()?.paneId,
			);
			if (pane.ok) {
				restarts.push(restartTuiArgs(pane.paneId, deps.launchCommand));
			} else {
				deps.print(`Couldn't restart ${tui.session}: ${pane.reason}`);
			}
		}

		deps.print(
			`Ending agent sessions and restarting ${restarts.length} ${plural(
				restarts.length,
				'TUI',
			)}...`,
		);
		deps.runDetached([
			innerTmuxArgs(['kill-server'], deps.innerSocket),
			...restarts,
		]);
		return restarts.length === running.length ? 0 : 1;
	}

	deps.innerTmux(['kill-server']);
	const failed = await restartTuis(running, deps.launchCommand, deps);
	return failed.length > 0 ? 1 : 0;
}

/** The spaces of every repo whose sessions the kill ends, for its next TUI. */
async function markTakenDown(
	live: ReadonlySet<string>,
	deps: Pick<
		RestartCommandDeps,
		'knownRepos' | 'identities' | 'restoredSpaces' | 'agents' | 'print'
	>,
): Promise<void> {
	for (const repo of await deps.knownRepos()) {
		const listed = deps.identities(repo).list();
		if (listed.kind === 'unreadable') {
			deps.print(
				`Couldn't read ${repo}'s spaces; its next TUI starts only the space it shows: ${String(listed.error)}`,
			);
			continue;
		}

		await deps
			.restoredSpaces(repo)
			.mark(
				keysToBringBack(
					liveSpaceKeys(listed.identities, live),
					listed.identities,
					await deps.agents(repo),
				),
			);
	}
}

export async function defaultRestartCommandDeps(
	settings: StateSettings,
): Promise<RestartCommandDeps> {
	const cliPath = cliFilePath();
	// A hard restart reaches every repo's TUI, from any directory.
	await prepareStateDb({settings});
	const daosFor = stateDaosByRepo({settings});
	return {
		tmux: defaultServerTmuxRunner,
		innerTmux: innerTmuxRunner(settings.innerSocket),
		innerSocket: settings.innerSocket,
		repoStateRoot: DEFAULT_REPO_STATE_ROOT,
		knownRepos: async () => listKnownRepos(settings.dbPath),
		tuiMarker: repo => daosFor(repo).tuiMarker,
		identities: repo => daosFor(repo).spaceIdentities,
		restoredSpaces: repo => daosFor(repo).restoredSpaces,
		agents: async repo =>
			reportedAgents({
				identities: daosFor(repo).spaceIdentities,
				snapshots: daosFor(repo).programStatus,
				run: runStatusTmux,
				innerSocket: settings.innerSocket,
			}),
		launchCommand: await tuiLaunchCommand({
			execPath: process.execPath,
			cliPath,
			args: [],
			home: homedir(),
		}),
		cliPath,
		currentSession: async () => currentDefaultServerSession(process.env),
		onInnerServer: await isOnInnerServer(process.env, settings.innerSocket),
		inTmux: isInTmux(),
		attach(sessionName) {
			return exitCode(attachOuterSession(sessionName)) ?? 1;
		},
		runDetached(steps) {
			const script = steps
				.map(argv =>
					['tmux', ...tmuxArgv(argv)].map(arg => shellQuote(arg)).join(' '),
				)
				.join('; ');
			startDetached('/bin/sh', ['-c', script], {
				env: defaultServerTmuxEnv(process.env),
			});
		},
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		async confirm(question) {
			return confirm(question);
		},
		print(line) {
			console.log(line);
		},
	};
}
