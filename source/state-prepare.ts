// What a process does before its first read of the state database.

import {homedir} from 'node:os';
import {INNER_SOCKET} from './program-status-monitor.ts';
import type {IdentityDefaults} from './space-identity.ts';
import {findMainConfig} from './space-identity-sqlite.ts';
import {
	DEFAULT_STATE_DIR,
	prepareConnection,
	type StateDbPreparation,
	stateDbPath,
	statusSocketPath,
} from './state-db.ts';
import type {StateSettings} from './state-env.ts';
import {importJsonState} from './state-import.ts';
import {mainRootOf, readCheckout} from './space-target.ts';

/** Where a process keeps its state, for the stores and `prepareStateDb`. */
export type StatePlace = {
	/** The home whose `~/.worktrees` holds the spaces idow creates. */
	home?: string;
	/** The main checkout's root. Throws outside a git checkout. */
	mainRoot?: () => string;
} & (
	| {settings: StateSettings}
	/** A directory that holds the state files, the database and the status socket. */
	| {stateDir: string; innerSocket?: string}
);

export function placeOf(options: StatePlace): Omit<
	StateSettings,
	'innerSocket'
> & {
	stateDir: string;
	identity: Omit<IdentityDefaults, 'repo'>;
} {
	const {stateDir, innerSocket, ...paths} =
		'settings' in options
			? {stateDir: DEFAULT_STATE_DIR, ...options.settings}
			: {
					stateDir: options.stateDir,
					dbPath: stateDbPath(options.stateDir),
					movedDbPath: undefined,
					statusSocket: statusSocketPath(options.stateDir),
					innerSocket: options.innerSocket ?? INNER_SOCKET,
				};
	return {
		stateDir,
		...paths,
		identity: {
			home: options.home ?? homedir(),
			socket: innerSocket,
			// Read when asked: most processes never seed main's identity.
			mainRoot:
				options.mainRoot ?? (() => mainRootOf(readCheckout(process.env))),
		},
	};
}

/**
 * What a process awaits before its first read of the state database, as it
 * awaits its config: make the database private, run the one-time import, and
 * look for main's `.pappardelle.yml`. A failure is not thrown: each read
 * throws it until the database can be used.
 *
 * `dbPath` is for a process told the database's path by the one that
 * started it.
 */
export async function prepareStateDb(
	options: StatePlace & {dbPath?: string},
): Promise<StateDbPreparation> {
	const place = placeOf(options);
	await findMainConfig(place.identity.mainRoot);
	return prepareConnection(
		{
			dbPath: options.dbPath ?? place.dbPath,
			movedDbPath: place.movedDbPath,
		},
		async state => importJsonState(state, place.stateDir, place.identity),
	);
}
