// Space identities as rows. A row outlives its space, so a key opened again
// keeps its names, and a closed space can still be named.

import path from 'node:path';
import {
	defaultIdentity,
	identityAt,
	sessionNamesFor,
	type IdentityDefaults,
	type SpaceIdentity,
	type SpaceIdentityDao,
	type SpaceIdentityList,
	type SpaceIdentityLookup,
} from './space-identity.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {StateDb} from './state-db.ts';

type IdentityRow = {
	key: string;
	worktree_path: string;
	tmux_socket: string;
	agent_session: string;
	companion_session: string;
};

const COLUMNS =
	'key, worktree_path, tmux_socket, agent_session, companion_session';

// The main checkouts that had .pappardelle.yml when prepareStateDb looked.
const configuredMains = new Set<string>();

/** Look for main's .pappardelle.yml, which seeding main's identity asks about. */
export async function findMainConfig(mainRoot: () => string): Promise<void> {
	let root: string;
	try {
		root = mainRoot();
	} catch {
		return;
	}

	if (await Bun.file(path.join(root, '.pappardelle.yml')).exists())
		configuredMains.add(root);
	else configuredMains.delete(root);
}

export class SqliteSpaceIdentityDao implements SpaceIdentityDao {
	constructor(
		private readonly openDb: () => StateDb,
		private readonly defaults: IdentityDefaults,
	) {}

	get(key: string): SpaceIdentityLookup {
		try {
			const row = this.synced()
				.db.query<
					IdentityRow,
					[string, string]
				>(`SELECT ${COLUMNS} FROM space_identities WHERE repo = ? AND key = ?`)
				.get(this.defaults.repo, key);
			return row
				? {kind: 'identity', identity: this.identity(row)}
				: {kind: 'unknown'};
		} catch (error) {
			return {kind: 'unreadable', error};
		}
	}

	list(): SpaceIdentityList {
		try {
			return {kind: 'identities', identities: this.rows()};
		} catch (error) {
			return {kind: 'unreadable', error};
		}
	}

	async atPath(at: string): Promise<SpaceIdentityLookup> {
		let identities: SpaceIdentity[];
		try {
			// Closed rows are kept forever, and a closed space holds no caller.
			identities = this.synced()
				.db.query<IdentityRow, [string]>(
					`SELECT ${COLUMNS} FROM space_identities i
					WHERE i.repo = ?1 AND (i.key = 'main' OR EXISTS (
						SELECT 1 FROM spaces s WHERE s.repo = i.repo AND s.key = i.key))`,
				)
				.all(this.defaults.repo)
				.map(row => this.identity(row));
		} catch (error) {
			return {kind: 'unreadable', error};
		}

		const identity = await identityAt(at, identities);
		return identity ? {kind: 'identity', identity} : {kind: 'unknown'};
	}

	async record(identity: SpaceIdentity): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query(
					`INSERT INTO space_identities (repo, ${COLUMNS})
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT (repo, key) DO NOTHING`,
				)
				.run(...this.values(identity));
		});
	}

	async moveCheckout(identity: SpaceIdentity): Promise<void> {
		await this.openDb().write(() => {
			const {db} = this.openDb();
			db.query(
				`UPDATE space_identities SET worktree_path = ?3, tmux_socket = ?4
				WHERE repo = ?1 AND key <> ?2 AND worktree_path = (
					SELECT worktree_path FROM space_identities WHERE repo = ?1 AND key = ?2)`,
			).run(
				identity.repo,
				identity.key,
				identity.worktreePath,
				identity.tmux.socket,
			);
			db.query(
				`INSERT INTO space_identities (repo, ${COLUMNS})
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT (repo, key) DO UPDATE SET
						worktree_path = excluded.worktree_path,
						tmux_socket = excluded.tmux_socket`,
			).run(...this.values(identity));
		});
	}

	async respellFormatSessions(): Promise<void> {
		await this.openDb().write(() => {
			const {db} = this.openDb();
			const keys = db
				.query<{key: string}, [string]>(
					`SELECT key FROM space_identities
					WHERE repo = ? AND (instr(agent_session, '#') > 0 OR instr(companion_session, '#') > 0)`,
				)
				.all(this.defaults.repo);
			// A name another repo's space already holds is left as it is.
			const respell = db.query(
				`UPDATE OR IGNORE space_identities SET agent_session = ?, companion_session = ?
				WHERE repo = ? AND key = ?`,
			);
			for (const {key} of keys) {
				const sessions = sessionNamesFor(key, this.defaults.repo);
				respell.run(
					sessions.agent,
					sessions.companion,
					this.defaults.repo,
					key,
				);
			}
		});
	}

	/**
	 * Give keys imported from the registry file the identity idow gave them,
	 * inside the transaction that imports them. A key that already has one
	 * keeps it.
	 */
	fillMissing(keys: readonly string[]): void {
		const insert = this.openDb().db.query(
			`INSERT OR IGNORE INTO space_identities (repo, ${COLUMNS})
			VALUES (?, ?, ?, ?, ?, ?)`,
		);
		for (const key of keys)
			insert.run(...this.values(defaultIdentity(this.defaults, key)));
	}

	private synced(): StateDb {
		const state = this.openDb();
		this.ensureMain(state);
		return state;
	}

	/**
	 * Seed main's identity on the first read that finds none, when this
	 * checkout belongs to the repo and had Pappardelle config when the process
	 * prepared the database, or has open spaces.
	 */
	private ensureMain(state: StateDb): void {
		const existing = state.db
			.query<
				{found: number},
				[string, string]
			>('SELECT 1 AS found FROM space_identities WHERE repo = ? AND key = ?')
			.get(this.defaults.repo, MAIN_WORKTREE_KEY);
		if (existing) return;

		let mainRoot: string;
		try {
			mainRoot = this.defaults.mainRoot();
		} catch {
			return;
		}

		if (path.basename(mainRoot) !== this.defaults.repo) return;
		if (!configuredMains.has(mainRoot)) {
			const hasSpaces = state.db
				.query<
					{found: number},
					[string]
				>('SELECT 1 AS found FROM spaces WHERE repo = ? LIMIT 1')
				.get(this.defaults.repo);
			if (!hasSpaces) return;
		}

		state.db
			.query(
				`INSERT OR IGNORE INTO space_identities (repo, ${COLUMNS})
				VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(...this.values(defaultIdentity(this.defaults, MAIN_WORKTREE_KEY)));
	}

	private rows(): SpaceIdentity[] {
		return this.synced()
			.db.query<IdentityRow, [string]>(
				`SELECT ${COLUMNS} FROM space_identities WHERE repo = ? ORDER BY rowid`,
			)
			.all(this.defaults.repo)
			.map(row => this.identity(row));
	}

	private identity(row: IdentityRow): SpaceIdentity {
		return {
			repo: this.defaults.repo,
			key: row.key,
			worktreePath: row.worktree_path,
			tmux: {
				socket: row.tmux_socket,
				agentSession: row.agent_session,
				companionSession: row.companion_session,
			},
		};
	}

	private values(
		identity: SpaceIdentity,
	): [string, string, string, string, string, string] {
		return [
			identity.repo,
			identity.key,
			identity.worktreePath,
			identity.tmux.socket,
			identity.tmux.agentSession,
			identity.tmux.companionSession,
		];
	}
}
