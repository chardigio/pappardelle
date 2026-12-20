// What a process does before its first read of the state database.

import {homedir} from 'node:os';
import {statusSocket} from './program-status-monitor.ts';
import type {IdentityDefaults} from './space-identity.ts';
import {findMainConfig} from './space-identity-sqlite.ts';
import {
	DEFAULT_STATE_DIR,
	prepareConnection,
	type StateDbPreparation,
	stateDbPath,
} from './state-db.ts';
import {importJsonState} from './state-import.ts';
import {mainRootOf, readCheckout} from './space-target.ts';

/** Where a process keeps its state, for the stores and `prepareStateDb`. */
export type StatePlace = {
	/** Where the state files and the database live. */
	stateDir?: string;
	/** The home whose `~/.worktrees` holds the spaces idow creates. */
	home?: string;
	/** The environment that names the inner tmux socket. */
	env?: NodeJS.ProcessEnv;
	/** The main checkout's root. Throws outside a git checkout. */
	mainRoot?: () => string;
};

export function placeOf(options: StatePlace): {
	stateDir: string;
	dbPath: string;
	identity: Omit<IdentityDefaults, 'repo'>;
} {
	return {
		stateDir: options.stateDir ?? DEFAULT_STATE_DIR,
		dbPath: stateDbPath(options.stateDir),
		identity: {
			home: options.home ?? homedir(),
			socket: statusSocket(options.env),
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
	options: StatePlace & {dbPath?: string} = {},
): Promise<StateDbPreparation> {
	const place = placeOf(options);
	await findMainConfig(place.identity.mainRoot);
	return prepareConnection(options.dbPath ?? place.dbPath, async state =>
		importJsonState(state, place.stateDir, place.identity),
	);
}
