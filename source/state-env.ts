// Where the environment puts Pappardelle's state, its status daemon and its
// inner tmux server.

import path from 'node:path';
import {defaultStateDbPath, statusSocketPath} from './state-db.ts';

// Dedicated tmux socket for per-issue claude/companion sessions. The root
// `pappardelle-{repo}` session and its layout panes stay on the default
// socket; everything the viewer panes attach to lives here. Routing inner
// sessions onto a distinct socket lets the nested attach succeed without
// `TMUX=`, which in turn lets `$TMUX` propagate correctly to subprocesses
// like Claude Code's Agent Teams feature.
export const INNER_SOCKET = 'pappardelle_inner';

export function readInnerSocket(env: NodeJS.ProcessEnv): string {
	// An empty value means unset, as for the variables below.
	return env['PAPPARDELLE_TMUX_SOCKET'] || INNER_SOCKET;
}

export type StateSettings = {
	/** The database: PAPPARDELLE_STATE_DB, else the default one. */
	dbPath: string;
	/** PAPPARDELLE_STATE_DB, whose directory may not be Pappardelle's own. */
	movedDbPath: string | undefined;
	/**
	 * The status daemon's socket: PAPPARDELLE_STATUS_SOCKET, else beside the
	 * database, so whatever moves the database moves the daemon with it. The
	 * hook reads the same variables.
	 */
	statusSocket: string;
	/** The inner tmux server's socket: PAPPARDELLE_TMUX_SOCKET, else its default. */
	innerSocket: string;
};

/** Read once, after anything that adds to the environment, such as an .envrc. */
export function readStateSettings(env: NodeJS.ProcessEnv): StateSettings {
	// An empty value means unset, as it does to install.sh and the hooks.
	const movedDbPath = env['PAPPARDELLE_STATE_DB'] || undefined;
	const dbPath = movedDbPath ?? defaultStateDbPath();
	return {
		dbPath,
		movedDbPath,
		statusSocket:
			env['PAPPARDELLE_STATUS_SOCKET'] ||
			statusSocketPath(path.dirname(dbPath)),
		innerSocket: readInnerSocket(env),
	};
}
