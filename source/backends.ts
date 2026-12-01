// Which program runs a space's terminals, by its `backend:` name. The only
// place a backend name picks an adapter, and the only reader of the env that
// says where tmux, herdr-core, herdr and the Herdr window are.

import {homedir} from 'node:os';
import path from 'node:path';
import type {TerminalBackendName} from './backend.ts';
import type {TerminalBackend} from './backend-port.ts';
import {herdrAppCliFor, shareHerdrAppCli} from './herdr/app.ts';
import {
	CoreConnection,
	coreStarter,
	shareCoreConnection,
} from './herdr/client.ts';
import {herdrRuntime, type CoreAddress} from './herdr/runtime.ts';
import type {Core} from './herdr/terminals.ts';
import type {SpaceIdentityDao} from './space-identity.ts';
import {defaultInnerTmuxRunner, defaultOuterTmuxRunner} from './tmux.ts';
import {tmuxRuntime, type TmuxRunners} from './tmux-runtime.ts';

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
	tmux: TmuxRunners;
	/** Opens the core connection; it starts the core when nothing listens. */
	connectCore: (address: CoreAddress) => Core;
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
			};
		}

		case 'herdr':
		case 'herdr-app': {
			return {
				name,
				runtime: herdrRuntime({
					core: deps.connectCore(deps.env.core),
					address: deps.env.core,
				}),
			};
		}
	}
}

/**
 * This process's real tmux servers and core, from its env. Layout code that
 * is not given a core or a window runner reaches the same ones through
 * `coreClient` and `herdrAppCli`.
 */
export function processBackendDeps(
	identities: BackendDeps['identities'],
	tmux: Partial<TmuxRunners> = {},
): BackendDeps {
	const env = readBackendEnv(process.env);
	shareHerdrAppCli(herdrAppCliFor(env.herdrApp.home));
	return {
		env,
		identities,
		tmux: {
			inner: defaultInnerTmuxRunner,
			outer: defaultOuterTmuxRunner,
			...tmux,
		},
		connectCore(address) {
			const connection = new CoreConnection({
				socket: address.socket,
				start: coreStarter(address.socket),
			});
			shareCoreConnection(connection);
			return connection;
		},
	};
}
