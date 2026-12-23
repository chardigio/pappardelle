// The automations child's records as rows, one table each.

import type {
	AutomationRecordsDao,
	RecordTable,
	ScriptGroup,
} from './automation-records.ts';
import type {StateDb} from './state-db.ts';

type Column = string | number;

/** How a table holds an entry: `id` beside the repo, and `columns` for its value. */
type TableShape<V, Row> = {
	table: string;
	id: string;
	columns: readonly string[];
	toColumns(value: V): Column[];
	toValue(row: Row): V;
};

export class SqliteRecordTable<K extends Column, V, Row> implements RecordTable<
	K,
	V
> {
	constructor(
		private readonly openDb: () => StateDb,
		private readonly repo: string,
		private readonly shape: TableShape<V, Row>,
	) {}

	read(): Map<K, V> {
		const {table, id, columns, toValue} = this.shape;
		return new Map(
			this.openDb()
				.db.query<Row & {id: K}, [string]>(
					`SELECT ${id} AS id, ${columns.join(', ')} FROM ${table}
					WHERE repo = ? ORDER BY rowid`,
				)
				.all(this.repo)
				.map(row => [row.id, toValue(row)]),
		);
	}

	async save(changes: ReadonlyMap<K, V | undefined>): Promise<void> {
		await this.openDb().write(() => {
			this.put(changes);
		});
	}

	/** `save`, for a caller inside a write transaction. */
	put(changes: ReadonlyMap<K, V | undefined>): void {
		const {table, id, columns, toColumns} = this.shape;
		const {db} = this.openDb();
		const upsert = db.query(
			`INSERT INTO ${table} (repo, ${id}, ${columns.join(', ')})
			VALUES (?, ?, ${columns.map(() => '?').join(', ')})
			ON CONFLICT (repo, ${id}) DO UPDATE SET
				${columns.map(name => `${name} = excluded.${name}`).join(', ')}`,
		);
		const remove = db.query(
			`DELETE FROM ${table} WHERE repo = ? AND ${id} = ?`,
		);
		for (const [key, value] of changes) {
			if (value === undefined) remove.run(this.repo, key);
			else upsert.run(this.repo, key, ...toColumns(value));
		}
	}

	/** Replace every entry. For a caller inside a write transaction. */
	replace(entries: ReadonlyMap<K, V>): void {
		this.openDb()
			.db.query(`DELETE FROM ${this.shape.table} WHERE repo = ?`)
			.run(this.repo);
		this.put(entries);
	}
}

export class SqliteAutomationRecordsDao implements AutomationRecordsDao {
	readonly lastRuns: SqliteRecordTable<string, number, {started_at: number}>;
	readonly failures: SqliteRecordTable<string, string, {reason: string}>;
	readonly scriptGroups: SqliteRecordTable<
		number,
		ScriptGroup,
		{automation: string; started: string}
	>;

	constructor(openDb: () => StateDb, repo: string) {
		this.lastRuns = new SqliteRecordTable(openDb, repo, {
			table: 'automation_last_runs',
			id: 'automation',
			columns: ['started_at'],
			toColumns: startedAt => [startedAt],
			toValue: row => row.started_at,
		});
		this.failures = new SqliteRecordTable(openDb, repo, {
			table: 'automation_failures',
			id: 'automation',
			columns: ['reason'],
			toColumns: reason => [reason],
			toValue: row => row.reason,
		});
		this.scriptGroups = new SqliteRecordTable(openDb, repo, {
			table: 'automation_script_groups',
			id: 'pid',
			columns: ['automation', 'started'],
			toColumns: ({key, started}) => [key, started],
			toValue: row => ({key: row.automation, started: row.started}),
		});
	}
}
