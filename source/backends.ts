// Which program runs a space's terminals, by its `backend:` name. The only
// place a backend name picks an adapter, and the only reader of the env that
// says where tmux, herdr-core, herdr and the Herdr window are.

import {
	configuredAttachPartners,
	withAttachPartners,
	type AttachLookup,
} from './partner-runtime.ts';
import {homedir} from 'node:os';
import path from 'node:path';
import type {TerminalBackendName} from './backend.ts';
import type {RailTools, TerminalBackend} from './backend-port.ts';
import {runStatusTmux} from './program-status-monitor.ts';
import {confirm} from './confirm.ts';
import type {RepoOfProcess} from './space-target.ts';
import type {ConfigRepository} from './config-repository.ts';
import {herdrAppCliFor, type AppCli} from './herdr/app.ts';
import {appLayoutHost} from './herdr/app-host.ts';
import {CoreConnection, coreStarter, type CoreEvents} from './herdr/client.ts';
import {
	HERDR_GLANCE_INTERVAL_MS,
	herdrLayoutHost,
	type HerdrPlace,
} from './herdr/herdr-host.ts';
import {herdrClient, herdrServerStarter} from './herdr/launch.ts';
import {herdrRpc, type HerdrRpc} from './herdr/rpc.ts';
import {herdrRuntime, type CoreAddress} from './herdr/runtime.ts';
import type {RexPlace} from './rex/blocks.ts';
import {
	rexCliClient,
	unknownServerRexClient,
	type RexClient,
} from './rex/client.ts';
import {rexLayoutHost} from './rex/host.ts';
import {rexRailTools} from './rex/rail-tools.ts';
import {
	rexRuntime,
	type RexProgramStatusSource,
	type RexResume,
} from './rex/runtime.ts';
import {
	defaultRestartCommandDeps,
	hardRestart,
	restartRepo,
} from './restart-command.ts';
import {cliFilePath} from './runtime.ts';
import {stateDaosByRepo, type StateDaos} from './state-daos.ts';
import {
	readInnerSocket,
	readStateSettings,
	type StateSettings,
} from './state-env.ts';
import {
	defaultOuterTmuxRunner,
	defaultServerTmuxRunner,
	tmuxSpaces,
	isOnDefaultServer,
	innerTmuxRunner,
	isOnInnerServer,
	supervisedInnerTmuxRunner,
	supervisedServerTmuxRunner,
	type OuterTmuxRunner,
	type TmuxSpaces,
} from './tmux.ts';
import {tmuxDetails} from './tmux-details.ts';
import {tmuxLayoutHost} from './tmux-host.ts';
import {tmuxRailTools} from './tmux-rail-tools.ts';
import {innerSendRunner} from './tmux-send.ts';
import {
	tmuxRuntime,
	type TmuxPlace,
	type TmuxRunners,
	type TmuxStatus,
} from './tmux-runtime.ts';
import type {TuiMarker, TuiMarkerDao} from './tui-marker.ts';
import {tuiLaunchCommand} from './tui-sessions.ts';

export type BackendEnv = {
	home: string;
	path: string;
	/** `TMUX` and `TMUX_PANE`: the tmux server and pane this process runs in. */
	tmux: TmuxPlace;
	/** `HC_SOCKET`, else the session's socket under the state dir, as `hc` resolves it. */
	core: CoreAddress;
	/** `HC_TERMINAL_ID`: the hc terminal this process runs in. */
	terminalId: string | null;
	herdr: HerdrPlace;
	/** `HERDR_APP_HOME`: which Herdr window `herdr-app` drives. */
	herdrApp: {home: string | null};
	/** `REX_SERVER`, `REX_SESSION`, and `REX_BLOCK`. */
	rex: RexPlace;
	/** The env the programs this process starts begin from. */
	inherited: NodeJS.ProcessEnv;
};

export async function readBackendEnv(
	env: NodeJS.ProcessEnv,
): Promise<BackendEnv> {
	const value = (name: string) => env[name] || null;
	const home = env['HOME'] || homedir();
	const stateHome = env['XDG_STATE_HOME'] || path.join(home, '.local', 'state');
	const session = env['HC_SESSION'] || 'default';
	const herdrDir = path.join(
		env['XDG_CONFIG_HOME'] || path.join(home, '.config'),
		'herdr',
	);
	const herdrSession = env['HERDR_SESSION'];
	const [tmuxSocket] = (env['TMUX'] ?? '').split(',');
	return {
		home,
		path: env['PATH'] ?? '',
		tmux: {
			socket: tmuxSocket || null,
			pane: value('TMUX_PANE'),
			tmpdir: value('TMUX_TMPDIR'),
			onInner: await isOnInnerServer(env, readInnerSocket(env)),
			onDefault: await isOnDefaultServer(env),
		},
		core: {
			socket:
				env['HC_SOCKET'] ||
				path.join(stateHome, 'herdr-core', session, `${session}.sock`),
			session,
			stateHome,
		},
		terminalId: value('HC_TERMINAL_ID'),
		herdr: {
			socket:
				env['HERDR_SOCKET_PATH'] ||
				(herdrSession
					? path.join(herdrDir, 'sessions', herdrSession, 'herdr.sock')
					: path.join(herdrDir, 'herdr.sock')),
			session: herdrSession || null,
			paneId: value('HERDR_PANE_ID'),
			tabId: value('HERDR_TAB_ID'),
			workspaceId: value('HERDR_WORKSPACE_ID'),
		},
		herdrApp: {home: value('HERDR_APP_HOME')},
		rex: {
			server: value('REX_SERVER'),
			sessionId: value('REX_SESSION'),
			blockId: value('REX_BLOCK'),
		},
		inherited: env,
	};
}

/** What this process reads of its environment, once. */
export type Settings = {state: StateSettings; backend: BackendEnv};

/** Read once, after anything that adds to the environment, such as an .envrc. */
export async function readSettings(env: NodeJS.ProcessEnv): Promise<Settings> {
	return {state: readStateSettings(env), backend: await readBackendEnv(env)};
}

export type BackendDeps = {
	settings: Settings;
	/** The repo's spaces, as tmux.ts reads them. */
	spaces: TmuxSpaces;
	/** The rail's ready marker, which says whether a TUI still runs. */
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	/** `server`: the user's own tmux server, where the rails' sessions are. */
	tmux: TmuxRunners & {server?: OuterTmuxRunner; status: TmuxStatus};
	/** Opens a core connection; it starts the core when nothing listens. */
	connectCore: (address: CoreAddress) => CoreEvents;
	/** Requests to the herdr server the settings name. */
	herdr: HerdrRpc;
	/** `herdr-app`, already pointed at the window the settings name. */
	herdrApp: AppCli;
	/** Client talking to the Rex server (`rex api call`, `send-key`, `events`). */
	rex?: RexClient;
	/** Daemon-backed program status store for Rex's OSC 7501 pass-through filter. */
	programStatus?: RexProgramStatusSource;
	/** The resume records of Rex blocks, which Rex is the terminal of. */
	resume?: RexResume;
	/** The attach partner behind a space key; none when absent. */
	attachPartners?: AttachLookup;
	checkout: RepoOfProcess;
};

function realRexClient({state, backend}: Settings): RexClient {
	return rexCliClient({
		server: backend.rex.server,
		env: backend.inherited,
		stateDb: state.dbPath,
	});
}

/** What reaches the rail from outside the TUI, or null where nothing can. */
export function railToolsFor(
	name: TerminalBackendName,
	/** Read when a tool runs, so a verb outside a repo can still list the tools. */
	repo: () => string,
	settings: Settings,
	reach: {server?: OuterTmuxRunner; client?: RexClient} = {},
): RailTools | null {
	switch (name) {
		case 'tmux': {
			return tmuxRailTools({
				server: reach.server ?? defaultServerTmuxRunner,
				restart: async () =>
					restartRepo(repo(), await defaultRestartCommandDeps(settings.state)),
				hardRestart: async yes =>
					hardRestart(yes, await defaultRestartCommandDeps(settings.state)),
				now: () => new Date(),
				sleep: Bun.sleep,
			});
		}

		case 'rex': {
			const daosFor = stateDaosByRepo({settings: settings.state});
			const cliPath = cliFilePath();
			const client = reach.client ?? realRexClient(settings);
			const place = settings.backend.rex;
			return rexRailTools({
				client,
				place,
				repo,
				tuiMarker: repo => daosFor(repo).tuiMarker,
				restoredSpaces: repo => daosFor(repo).restoredSpaces,
				identities: repo => daosFor(repo).spaceIdentities,
				agents: async repo =>
					rexRuntime({
						client,
						place,
						launch: {backend: name, mainRepoRoot: () => undefined},
						programStatus: daosFor(repo).programStatus,
						statusFilter: true,
					}).agents(repo),
				launchCommand: async () =>
					tuiLaunchCommand({
						execPath: process.execPath,
						cliPath,
						args: [],
						home: homedir(),
					}),
				isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
				confirm,
				print(line) {
					console.log(line);
				},
				now: () => new Date(),
				sleep: Bun.sleep,
			});
		}

		case 'herdr':
		case 'herdr-app': {
			return null;
		}
	}
}

/** The core both herdr backends run their programs in, and the runtime over it. */
function herdrCoreRuntime(name: 'herdr' | 'herdr-app', deps: BackendDeps) {
	const {backend: env} = deps.settings;
	const core = deps.connectCore(env.core);
	const runtime = herdrRuntime({
		core,
		address: env.core,
		terminalId: env.terminalId,
		launch: {backend: name, mainRepoRoot: () => deps.checkout.mainRoot},
		events: () => deps.connectCore(env.core),
	});
	return {core, runtime};
}

/**
 * The backend, with attach partners read and typed into where they run: on
 * their own tmux servers, under every backend.
 */
export function createBackend(
	name: TerminalBackendName,
	deps: BackendDeps,
): TerminalBackend {
	const backend = bareBackend(name, deps);
	return {
		...backend,
		runtime: withAttachPartners(
			backend.runtime,
			deps.attachPartners ?? (async () => new Map()),
		),
	};
}

function bareBackend(
	name: TerminalBackendName,
	deps: BackendDeps,
): TerminalBackend {
	const {settings} = deps;
	const {state, backend: env} = settings;
	const repo = () => deps.checkout.repoName;
	switch (name) {
		case 'tmux': {
			return {
				name,
				runtime: tmuxRuntime({
					spaces: deps.spaces,
					runners: deps.tmux,
					place: env.tmux,
					status: deps.tmux.status,
				}),
				layout: tmuxLayoutHost({
					spaces: deps.spaces,
					place: env.tmux,
					tuiMarker: deps.tuiMarker,
					repo: deps.checkout.repoName,
				}),
				railTools: railToolsFor(name, repo, settings, {
					server: deps.tmux.server,
				}),
				tmuxDetails: tmuxDetails({
					identities: deps.spaces.daos.spaceIdentities,
					runner: deps.tmux.inner,
				}),
			};
		}

		case 'herdr': {
			const {core, runtime} = herdrCoreRuntime(name, deps);
			return {
				name,
				runtime,
				layout: herdrLayoutHost({
					place: env.herdr,
					runtime,
					rpc: deps.herdr,
					core,
					tuiMarker: deps.tuiMarker,
					startServer: herdrServerStarter({
						session: env.herdr.session,
						rpc: deps.herdr,
						env: env.inherited,
					}),
					attachClient: herdrClient(env.herdr.socket, env.inherited),
					cwd: process.cwd(),
					glanceIntervalMs: HERDR_GLANCE_INTERVAL_MS,
				}),
				railTools: railToolsFor(name, repo, settings),
				tmuxDetails: null,
			};
		}

		case 'herdr-app': {
			const {core, runtime} = herdrCoreRuntime(name, deps);
			return {
				name,
				runtime,
				layout: appLayoutHost({
					terminalId: env.terminalId,
					runtime,
					cli: deps.herdrApp,
					core,
				}),
				railTools: railToolsFor(name, repo, settings),
				tmuxDetails: null,
			};
		}

		case 'rex': {
			const client = deps.rex ?? realRexClient(settings);
			const runtime = rexRuntime({
				client,
				place: env.rex,
				launch: {backend: name, mainRepoRoot: () => deps.checkout.mainRoot},
				programStatus: deps.programStatus,
				statusFilter: Boolean(deps.programStatus),
				resume: deps.resume,
			});
			return {
				name,
				runtime,
				layout: rexLayoutHost({
					place: env.rex,
					runtime,
					client,
					tuiMarker: deps.tuiMarker,
					stateDb: state.dbPath,
				}),
				railTools: railToolsFor(name, repo, settings, {client}),
				tmuxDetails: null,
			};
		}
	}
}

/**
 * The Rex server a process that isn't the rail finds the repo's spaces on:
 * its own `REX_SERVER`, else the one the rail recorded in its marker, where
 * none means the default server. Codex starts MCP servers with almost no env,
 * and a rex call without a server goes to the default one, wherever the
 * spaces are.
 */
function spacesRexServer(
	own: string | null,
	rail: TuiMarker | null,
): {kind: 'known'; server: string | null} | {kind: 'unknown'} {
	if (own) return {kind: 'known', server: own};
	if (!rail?.backendEnv) return {kind: 'unknown'};
	return {kind: 'known', server: rail.backendEnv['REX_SERVER'] ?? null};
}

function onRexServer(backend: BackendEnv, server: string | null): BackendEnv {
	return {...backend, rex: {...backend.rex, server}};
}

/**
 * The settings `restart --hard` reaches the rails with: on the Rex server
 * `restart` would ask, and unchanged where neither the env nor a rail names
 * one, since a hard restart runs from any directory.
 */
export function withRailRexServer(
	settings: Settings,
	rail: TuiMarker | null,
): Settings {
	const rexServer = spacesRexServer(settings.backend.rex.server, rail);
	return rexServer.kind === 'known'
		? {...settings, backend: onRexServer(settings.backend, rexServer.server)}
		: settings;
}

/**
 * This process's real tmux servers, core, herdr and window, from its settings.
 * The rail passes `rail`: it starts the program status monitors (see
 * `TmuxStatus`), and its own env says which Rex server it runs on. Supervision
 * passes `supervised`: it reads and types into other spaces but never ends a
 * server, so its runners refuse to.
 */
export async function processBackendDeps(
	daos: Pick<
		StateDaos,
		| 'registry'
		| 'spaceState'
		| 'spaceIdentities'
		| 'tuiMarker'
		| 'programStatus'
		| 'resumeRecords'
		| 'stateDir'
		| 'dbPath'
	>,
	options: {
		settings: Settings;
		config: Pick<ConfigRepository, 'current'>;
		checkout: RepoOfProcess;
		supervised?: boolean;
		rail?: boolean;
	},
): Promise<BackendDeps> {
	const {state, backend: own} = options.settings;
	const {innerSocket} = state;
	const spaces = tmuxSpaces({
		daos,
		config: options.config,
		checkout: options.checkout,
		innerSocket,
	});
	const rexServer = options.rail
		? {kind: 'known' as const, server: own.rex.server}
		: spacesRexServer(own.rex.server, daos.tuiMarker.read());
	const env: BackendEnv =
		rexServer.kind === 'known' ? onRexServer(own, rexServer.server) : own;
	return {
		settings: {state, backend: env},
		spaces,
		tuiMarker: daos.tuiMarker,
		herdr: herdrRpc(env.herdr.socket),
		herdrApp: herdrAppCliFor(env.herdrApp.home, env.inherited),
		rex:
			rexServer.kind === 'known'
				? realRexClient({state, backend: env})
				: unknownServerRexClient(
						'REX_SERVER is unset and no Pappardelle TUI of this repo has recorded the Rex server its spaces run on',
					),
		programStatus: daos.programStatus,
		resume: {panes: spaces.resumePanes, mirror: Boolean(options.rail)},
		attachPartners: configuredAttachPartners(options.config),
		checkout: options.checkout,
		tmux: {
			...(options.supervised
				? {
						inner: supervisedInnerTmuxRunner(innerSocket),
						outer: supervisedServerTmuxRunner,
						server: supervisedServerTmuxRunner,
					}
				: {
						inner: innerTmuxRunner(innerSocket),
						outer: defaultOuterTmuxRunner,
						server: defaultServerTmuxRunner,
					}),
			send: innerSendRunner(innerSocket),
			status: {
				snapshots: daos.programStatus,
				monitors: options.rail ? 'start' : 'read',
				run: runStatusTmux,
			},
		},
		connectCore(address) {
			return new CoreConnection({
				socket: address.socket,
				start: coreStarter(address.socket, {env: env.inherited}),
			});
		},
	};
}
