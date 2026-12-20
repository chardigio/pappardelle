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
import {runStatusTmux, statusSocket} from './program-status-monitor.ts';
import {confirm} from './confirm.ts';
import type {Checkout} from './space-target.ts';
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
import {ResumePanes} from './resume-panes.ts';
import {
	defaultRestartCommandDeps,
	hardRestart,
	restartRepo,
} from './restart-command.ts';
import {cliFilePath} from './runtime.ts';
import type {SpaceIdentityDao} from './space-identity.ts';
import {stateDaosByRepo, type StateDaos} from './state-daos.ts';
import {
	defaultInnerTmuxRunner,
	defaultOuterTmuxRunner,
	defaultServerTmuxRunner,
	isOnDefaultServer,
	isOnInnerServer,
	supervisedInnerTmuxRunner,
	supervisedServerTmuxRunner,
	type OuterTmuxRunner,
} from './tmux.ts';
import {tmuxDetails} from './tmux-details.ts';
import {tmuxLayoutHost} from './tmux-host.ts';
import {tmuxRailTools} from './tmux-rail-tools.ts';
import {defaultInnerSendRunner} from './tmux-send.ts';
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
			innerSocket: statusSocket(env),
			tmpdir: value('TMUX_TMPDIR'),
			onInner: await isOnInnerServer(env),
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

export type BackendDeps = {
	env: BackendEnv;
	identities: Pick<SpaceIdentityDao, 'get' | 'list'>;
	/** The rail's ready marker, which says whether a TUI still runs. */
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	/** `server`: the user's own tmux server, where the rails' sessions are. */
	tmux: TmuxRunners & {server?: OuterTmuxRunner; status: TmuxStatus};
	/** Opens a core connection; it starts the core when nothing listens. */
	connectCore: (address: CoreAddress) => CoreEvents;
	/** Requests to the herdr server at `env.herdr.socket`. */
	herdr: HerdrRpc;
	/** `herdr-app`, already pointed at the window `env.herdrApp` names. */
	herdrApp: AppCli;
	/** Client talking to the Rex server (`rex api call`, `send-key`, `events`). */
	rex?: RexClient;
	/** Daemon-backed program status store for Rex's OSC 7501 pass-through filter. */
	programStatus?: RexProgramStatusSource;
	/** The resume records of Rex blocks, which Rex is the terminal of. */
	resume?: RexResume;
	/** The attach partner behind a space key; none when absent. */
	attachPartners?: AttachLookup;
	/** The repo this process runs for, and its main checkout when the process runs in it. */
	checkout: RepoOfProcess;
};

export type RepoOfProcess = Pick<Checkout, 'repoName'> &
	Partial<Pick<Checkout, 'mainRoot'>>;

/** What reaches the rail from outside the TUI, or null where nothing can. */
export function railToolsFor(
	name: TerminalBackendName,
	/** Read when a tool runs, so a verb outside a repo can still list the tools. */
	repo: () => string,
	server: OuterTmuxRunner = defaultServerTmuxRunner,
	rexOptions?: {client?: RexClient; place?: RexPlace},
): RailTools | null {
	switch (name) {
		case 'tmux': {
			return tmuxRailTools({
				server,
				restart: async () =>
					restartRepo(repo(), await defaultRestartCommandDeps()),
				hardRestart: async yes =>
					hardRestart(yes, await defaultRestartCommandDeps()),
				now: () => new Date(),
				sleep: Bun.sleep,
			});
		}

		case 'rex': {
			const place: RexPlace = rexOptions?.place ?? {
				server: process.env['REX_SERVER'] || null,
				sessionId: process.env['REX_SESSION'] || null,
				blockId: process.env['REX_BLOCK'] || null,
			};
			const client =
				rexOptions?.client ??
				rexCliClient({server: place.server, env: process.env});
			const daosFor = stateDaosByRepo();
			const cliPath = cliFilePath();
			return rexRailTools({
				client,
				place,
				repo,
				tuiMarker: repo => daosFor(repo).tuiMarker,
				restoredSpaces: repo => daosFor(repo).restoredSpaces,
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
	const core = deps.connectCore(deps.env.core);
	const runtime = herdrRuntime({
		core,
		address: deps.env.core,
		terminalId: deps.env.terminalId,
		launch: {backend: name, mainRepoRoot: () => deps.checkout.mainRoot},
		events: () => deps.connectCore(deps.env.core),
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
	switch (name) {
		case 'tmux': {
			return {
				name,
				runtime: tmuxRuntime({
					identities: deps.identities,
					runners: deps.tmux,
					place: deps.env.tmux,
					status: deps.tmux.status,
				}),
				layout: tmuxLayoutHost({
					place: deps.env.tmux,
					tuiMarker: deps.tuiMarker,
					repo: deps.checkout.repoName,
				}),
				railTools: railToolsFor(
					name,
					() => deps.checkout.repoName,
					deps.tmux.server,
				),
				tmuxDetails: tmuxDetails({
					identities: deps.identities,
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
					place: deps.env.herdr,
					runtime,
					rpc: deps.herdr,
					core,
					tuiMarker: deps.tuiMarker,
					startServer: herdrServerStarter({
						session: deps.env.herdr.session,
						rpc: deps.herdr,
						env: deps.env.inherited,
					}),
					attachClient: herdrClient(deps.env.herdr.socket, deps.env.inherited),
					cwd: process.cwd(),
					glanceIntervalMs: HERDR_GLANCE_INTERVAL_MS,
				}),
				railTools: railToolsFor(name, () => deps.checkout.repoName),
				tmuxDetails: null,
			};
		}

		case 'herdr-app': {
			const {core, runtime} = herdrCoreRuntime(name, deps);
			return {
				name,
				runtime,
				layout: appLayoutHost({
					terminalId: deps.env.terminalId,
					runtime,
					cli: deps.herdrApp,
					core,
				}),
				railTools: railToolsFor(name, () => deps.checkout.repoName),
				tmuxDetails: null,
			};
		}

		case 'rex': {
			const client =
				deps.rex ??
				rexCliClient({
					server: deps.env.rex.server,
					env: deps.env.inherited,
				});
			const runtime = rexRuntime({
				client,
				place: deps.env.rex,
				launch: {backend: name, mainRepoRoot: () => deps.checkout.mainRoot},
				programStatus: deps.programStatus,
				statusFilter: Boolean(deps.programStatus),
				resume: deps.resume,
			});
			return {
				name,
				runtime,
				layout: rexLayoutHost({
					place: deps.env.rex,
					runtime,
					client,
					tuiMarker: deps.tuiMarker,
				}),
				railTools: railToolsFor(name, () => deps.checkout.repoName, undefined, {
					client,
					place: deps.env.rex,
				}),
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

/**
 * This process's real tmux servers, core, herdr and window, from its env.
 * The rail passes `rail`: it starts the program status monitors (see
 * `TmuxStatus`), and its own env says which Rex server it runs on. Supervision
 * passes `supervised`: it reads and types into other spaces but never ends a
 * server, so its runners refuse to.
 */
export async function processBackendDeps(
	daos: Pick<
		StateDaos,
		| 'spaceIdentities'
		| 'tuiMarker'
		| 'programStatus'
		| 'resumeRecords'
		| 'stateDir'
		| 'dbPath'
	>,
	options: {
		config: Pick<ConfigRepository, 'current'>;
		checkout: RepoOfProcess;
		supervised?: boolean;
		rail?: boolean;
	},
): Promise<BackendDeps> {
	const own = await readBackendEnv(process.env);
	const rexServer = options.rail
		? {kind: 'known' as const, server: own.rex.server}
		: spacesRexServer(own.rex.server, daos.tuiMarker.read());
	const env: BackendEnv =
		rexServer.kind === 'known'
			? {...own, rex: {...own.rex, server: rexServer.server}}
			: own;
	return {
		env,
		identities: daos.spaceIdentities,
		tuiMarker: daos.tuiMarker,
		herdr: herdrRpc(env.herdr.socket),
		herdrApp: herdrAppCliFor(env.herdrApp.home, env.inherited),
		rex:
			rexServer.kind === 'known'
				? rexCliClient({server: env.rex.server, env: env.inherited})
				: unknownServerRexClient(
						'REX_SERVER is unset and no Pappardelle TUI of this repo has recorded the Rex server its spaces run on',
					),
		programStatus: daos.programStatus,
		resume: {panes: new ResumePanes(daos), mirror: Boolean(options.rail)},
		attachPartners: configuredAttachPartners(options.config),
		checkout: options.checkout,
		tmux: {
			...(options.supervised
				? {
						inner: supervisedInnerTmuxRunner,
						outer: supervisedServerTmuxRunner,
						server: supervisedServerTmuxRunner,
					}
				: {
						inner: defaultInnerTmuxRunner,
						outer: defaultOuterTmuxRunner,
						server: defaultServerTmuxRunner,
					}),
			send: defaultInnerSendRunner,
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
