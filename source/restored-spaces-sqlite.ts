// The spaces a hard restart took down, one row each.

import type {RestoredSpacesDao} from './restored-spaces.ts';
import type {StateDb} from './state-db.ts';

export class SqliteRestoredSpacesDao implements RestoredSpacesDao {
	constructor(
		private readonly openDb: () => StateDb,
		private readonly repo: string,
	) {}

	async mark(keys: readonly string[]): Promise<void> {
		if (keys.length === 0) return;
		await this.openDb().write(() => {
			const insert = this.openDb().db.query(
				'INSERT OR IGNORE INTO restored_spaces (repo, key) VALUES (?, ?)',
			);
			for (const key of keys) insert.run(this.repo, key);
		});
	}

	async take(): Promise<string[]> {
		return this.openDb().write(() =>
			this.openDb()
				.db.query<{key: string}, [string]>(
					'DELETE FROM restored_spaces WHERE repo = ? RETURNING key',
				)
				.all(this.repo)
				.map(row => row.key),
		);
	}
}
