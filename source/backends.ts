// Which program runs a space's terminals, by its `backend:` name. The only
// place a backend name picks an adapter, and the only reader of the env that
// says where tmux, herdr-core, herdr and the Herdr window are.

import {homedir} from 'node:os';
import path from 'node:path';
import type {TerminalBackendName} from './backend.ts';
import type {TerminalBackend} from './backend-port.ts';
import {herdrAppCliFor, type AppCli} from './herdr/app.ts';
import {appLayoutHost} from './herdr/app-host.ts';
import {CoreConnection, coreStarter} from './herdr/client.ts';
import {herdrLayoutHost} from './herdr/herdr-host.ts';
import {herdrCli, type HerdrCli} from './herdr/layout.ts';
import {herdrRuntime, type CoreAddress} from './herdr/runtime.ts';
import type {Core} from './herdr/terminals.ts';
import type {SpaceIdentityDao} from './space-identity.ts';
import type {StateDaos} from './state-daos.ts';
import {defaultInnerTmuxRunner, defaultOuterTmuxRunner} from './tmux.ts';
import {tmuxLayoutHost} from './tmux-host.ts';
import {tmuxRuntime, type TmuxRunners} from './tmux-runtime.ts';
import type {TuiMarkerDao} from './tui-marker.ts';

export type BackendEnv = {
	home: string;
	path: string;
	/** `TMUX` and `TMUX_PANE`: the tmux server and pane this process runs in. */
	tmux: {socket: string | null; pane: string | null};
	/** `HC_SOCKET`, else the session's socket under the state dir, as `hc` resolves it. */
	core: CoreAddress;
	/** `HC_TERMINAL_ID`: the hc terminal this process runs in. */
	terminalId: string | null;
	herdr: {
		/** `HERDR_SOCKET_PATH`, else `$HERDR_SESSION`'s socket, else the default session's. */
		socket: string;
		paneId: string | null;
		tabId: string | null;
		workspaceId: string | null;
	};
	/** `HERDR_APP_HOME`: which Herdr window `herdr-app` drives. */
	herdrApp: {home: string | null};
};

export function readBackendEnv(env: NodeJS.ProcessEnv): BackendEnv {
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
		tmux: {socket: tmuxSocket || null, pane: value('TMUX_PANE')},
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
			paneId: value('HERDR_PANE_ID'),
			tabId: value('HERDR_TAB_ID'),
			workspaceId: value('HERDR_WORKSPACE_ID'),
		},
		herdrApp: {home: value('HERDR_APP_HOME')},
	};
}

export type BackendDeps = {
	env: BackendEnv;
	identities: Pick<SpaceIdentityDao, 'get' | 'list'>;
	/** The rail's ready marker, which says whether a TUI still runs. */
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	tmux: TmuxRunners;
	/** Opens the core connection; it starts the core when nothing listens. */
	connectCore: (address: CoreAddress) => Core;
	herdr: HerdrCli;
	/** `herdr-app`, already pointed at the window `env.herdrApp` names. */
	herdrApp: AppCli;
};

export function createBackend(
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
				}),
				layout: tmuxLayoutHost({env: deps.env, tuiMarker: deps.tuiMarker}),
			};
		}

		case 'herdr': {
			const core = deps.connectCore(deps.env.core);
			const runtime = herdrRuntime({core, address: deps.env.core});
			return {
				name,
				runtime,
				layout: herdrLayoutHost({env: deps.env, runtime, cli: deps.herdr}),
			};
		}

		case 'herdr-app': {
			const core = deps.connectCore(deps.env.core);
			const runtime = herdrRuntime({core, address: deps.env.core});
			return {
				name,
				runtime,
				layout: appLayoutHost({
					env: deps.env,
					runtime,
					cli: deps.herdrApp,
					core,
				}),
			};
		}
	}
}

/** This process's real tmux servers, core, herdr and window, from its env. */
export function processBackendDeps(
	daos: Pick<StateDaos, 'spaceIdentities' | 'tuiMarker'>,
	tmux: Partial<TmuxRunners> = {},
): BackendDeps {
	const env = readBackendEnv(process.env);
	return {
		env,
		identities: daos.spaceIdentities,
		tuiMarker: daos.tuiMarker,
		herdr: herdrCli,
		herdrApp: herdrAppCliFor(env.herdrApp.home),
		tmux: {
			inner: defaultInnerTmuxRunner,
			outer: defaultOuterTmuxRunner,
			...tmux,
		},
		connectCore(address) {
			return new CoreConnection({
				socket: address.socket,
				start: coreStarter(address.socket),
			});
		},
	};
}
