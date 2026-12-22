// The id of the Rex session holding each repo's blocks. Rex's Claude Code
// SessionStart hook tells every agent to `rex session rename` the session it
// runs in, and every space's agent runs in the repo's session, so its label
// alone can't be relied on to find it again.

import {createLogger} from '../logger.ts';
import {openStateDb} from '../state-db.ts';
import type {RexPlace} from './blocks.ts';
import {rexStateDb, type RexClient} from './client.ts';

const log = createLogger('rex-repo-sessions');

// An in-memory fake's session ids repeat from one fake to the next, so one
// fake's id must never be taken for another's.
const fakeSessions = new WeakMap<RexClient, Map<string, string>>();

function serverKey(place: RexPlace): string {
	return place.server ?? '';
}

export function recallRepoSession(
	repo: string,
	place: RexPlace,
	client: RexClient,
): string | null {
	const stateDb = rexStateDb(client);
	if (stateDb === undefined) return fakeSessions.get(client)?.get(repo) ?? null;
	try {
		return (
			openStateDb(stateDb)
				.db.query<
					{session_id: string},
					[string, string]
				>('SELECT session_id FROM rex_sessions WHERE server = ? AND repo = ?')
				.get(serverKey(place), repo)?.session_id ?? null
		);
	} catch (error) {
		log.warn(
			`Could not read the Rex session for ${repo}`,
			error instanceof Error ? error : undefined,
		);
		return null;
	}
}

export async function rememberRepoSession(
	repo: string,
	place: RexPlace,
	client: RexClient,
	sessionId: string,
): Promise<void> {
	const stateDb = rexStateDb(client);
	if (stateDb === undefined) {
		let map = fakeSessions.get(client);
		if (!map) {
			map = new Map();
			fakeSessions.set(client, map);
		}

		map.set(repo, sessionId);
		return;
	}

	try {
		const state = openStateDb(stateDb);
		await state.write(() => {
			state.db
				.query(
					'INSERT OR REPLACE INTO rex_sessions (server, repo, session_id) VALUES (?, ?, ?)',
				)
				.run(serverKey(place), repo, sessionId);
		});
	} catch (error) {
		log.warn(
			`Could not record Rex session ${sessionId} for ${repo}`,
			error instanceof Error ? error : undefined,
		);
	}
}
