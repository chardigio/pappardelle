// Parent links as rows. A row outlives both of its spaces.

import type {
	SpaceParent,
	SpaceParentDao,
	SpaceParentList,
} from './space-parents.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import type {StateDb, Unreadable} from './state-db.ts';
import type {Stations} from './station.ts';

type ParentRow = {key: string; parent_key: string; base_branch: string};

export class SqliteSpaceParentDao implements SpaceParentDao {
	constructor(
		private readonly openDb: () => StateDb,
		private readonly repo: string,
	) {}

	list(): SpaceParentList {
		try {
			const parents = this.openDb()
				.db.query<ParentRow, [string]>(
					`SELECT key, parent_key, base_branch FROM space_parents
					WHERE repo = ? ORDER BY rowid`,
				)
				.all(this.repo)
				.map(row => ({
					key: row.key,
					parent: row.parent_key,
					baseBranch: row.base_branch,
				}));
			return {kind: 'parents', parents};
		} catch (error) {
			return {kind: 'unreadable', error};
		}
	}

	async record(link: SpaceParent): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query(
					`INSERT INTO space_parents (repo, key, parent_key, base_branch)
					VALUES (?, ?, ?, ?)
					ON CONFLICT (repo, key) DO NOTHING`,
				)
				.run(this.repo, link.key, link.parent, link.baseBranch);
		});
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
