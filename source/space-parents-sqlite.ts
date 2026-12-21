// Parent links as rows. A row outlives both of its spaces, and only a move
// replaces or removes it.

import {
	baseBranchOf,
	type LinkRecord,
	type LinkRefusal,
	type LinkReplace,
	type SpaceParent,
	type SpaceParentDao,
	type SpaceParentList,
} from './space-parents.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import type {SqliteSpaceStateDao} from './space-state-sqlite.ts';
import type {StateDb, Unreadable} from './state-db.ts';
import {onStateDbChange} from './state-db-watch.ts';
import type {Stations} from './station.ts';

type ParentRow = {key: string; parent_key: string} & (
	| {parent_kind: 'space'; base_branch: string}
	| {parent_kind: 'partner'; base_branch: null}
);

export class SqliteSpaceParentDao implements SpaceParentDao {
	constructor(
		private readonly openDb: () => StateDb,
		private readonly repo: string,
		private readonly spaceState: Pick<SqliteSpaceStateDao, 'clearStationChef'>,
	) {}

	list(): SpaceParentList {
		try {
			const parents = this.openDb()
				.db.query<ParentRow, [string]>(
					`SELECT key, parent_key, parent_kind, base_branch FROM space_parents
					WHERE repo = ? ORDER BY rowid`,
				)
				.all(this.repo)
				.map(
					(row): SpaceParent =>
						row.parent_kind === 'space'
							? {
									key: row.key,
									parent: row.parent_key,
									kind: 'space',
									baseBranch: row.base_branch,
								}
							: {key: row.key, parent: row.parent_key, kind: 'partner'},
				);
			return {kind: 'parents', parents};
		} catch (error) {
			return {kind: 'unreadable', error};
		}
	}

	async record(link: SpaceParent): Promise<LinkRecord> {
		return this.openDb().write((): LinkRecord => {
			const refusal = this.refusal(link);
			if (refusal) return {kind: 'refused', reason: refusal};
			this.openDb()
				.db.query(
					`INSERT INTO space_parents
						(repo, key, parent_key, parent_kind, base_branch)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT (repo, key) DO NOTHING`,
				)
				.run(this.repo, link.key, link.parent, link.kind, baseBranchOf(link));
			return {kind: 'written'};
		});
	}

	async replace(link: SpaceParent): Promise<LinkReplace> {
		return this.openDb().write((): LinkReplace => {
			const refusal = this.refusal(link);
			if (refusal) return {kind: 'refused', reason: refusal};
			this.openDb()
				.db.query(
					`INSERT INTO space_parents
					(repo, key, parent_key, parent_kind, base_branch)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (repo, key) DO UPDATE SET
					parent_key = excluded.parent_key,
					parent_kind = excluded.parent_kind,
					base_branch = excluded.base_branch`,
				)
				.run(this.repo, link.key, link.parent, link.kind, baseBranchOf(link));
			return {
				kind: 'written',
				stationChefCleared: this.spaceState.clearStationChef(link.key),
			};
		});
	}

	async remove(key: string): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query('DELETE FROM space_parents WHERE repo = ? AND key = ?')
				.run(this.repo, key);
		});
	}

	watch(listener: () => void): () => void {
		const listed = () => {
			const list = this.list();
			return list.kind === 'parents' ? JSON.stringify(list.parents) : undefined;
		};

		let dbPath: string;
		try {
			dbPath = this.openDb().path;
		} catch {
			return () => {};
		}

		let last = listed();
		return onStateDbChange(dbPath, () => {
			const now = listed();
			if (now === undefined || now === last) return;
			last = now;
			listener();
		});
	}

	// Checked in the write's own transaction, so an open and a move that race
	// can't leave a link two levels deep.
	private refusal(link: SpaceParent): LinkRefusal | undefined {
		const {db} = this.openDb();
		const has = (sql: string, key: string) =>
			db.query(sql).get(this.repo, key) !== null;
		if (
			has('SELECT 1 FROM space_parents WHERE repo = ? AND key = ?', link.parent)
		)
			return 'parent-is-child';
		if (
			has(
				'SELECT 1 FROM space_parents WHERE repo = ? AND parent_key = ?',
				link.key,
			)
		)
			return 'child-is-parent';
		return undefined;
	}
}

export type StationsLookup =
	| {kind: 'stations'; stations: Stations}
	| Unreadable;

/** The repo's open and starting spaces and the parent links between them. */
export function readStations(daos: {
	registry: Pick<SpaceRegistryDao, 'protectedSpaces' | 'phase'>;
	spaceParents: Pick<SpaceParentDao, 'list'>;
}): StationsLookup {
	const owned = daos.registry.protectedSpaces();
	if (!owned.ok) return {kind: 'unreadable', error: owned.error};
	const open = new Set<string>();
	const starting = new Set<string>();
	for (const key of owned.keys) {
		const lookup = daos.registry.phase(key);
		if (lookup.kind === 'unreadable') return lookup;
		if (lookup.kind === 'unknown') continue;
		if (lookup.phase === 'open') open.add(key);
		if (lookup.phase === 'starting') starting.add(key);
	}

	const listed = daos.spaceParents.list();
	if (listed.kind === 'unreadable') return listed;
	return {
		kind: 'stations',
		stations: {
			open,
			starting,
			parents: new Map(listed.parents.map(link => [link.key, link])),
		},
	};
}
