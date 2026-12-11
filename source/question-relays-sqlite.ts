// Question relays as rows: only unfinished ones are kept.

import type {
	QuestionRelay,
	QuestionRelayDao,
	RelayOutcome,
	RelayPages,
	RelayState,
} from './question-relays.ts';
import {createLogger} from './logger.ts';
import {GuardedReads, type StateDb} from './state-db.ts';

const log = createLogger('question-relays');

type RelayRow = {
	key: string;
	group_id: string;
	header: string;
	fingerprint: string;
	question: string;
	state: 'open' | 'answering' | 'answered' | 'resolved';
	since: string | null;
	outcome: RelayOutcome | null;
	told: number | null;
	created_at: string;
	dialog_ended_at: string | null;
	pages: string;
};

const COLUMNS =
	'key, group_id, header, fingerprint, question, state, since, outcome, told, created_at, dialog_ended_at, pages';

function toRelay(row: RelayRow): QuestionRelay {
	return {
		key: row.key,
		group: row.group_id,
		header: row.header,
		fingerprint: row.fingerprint,
		question: row.question,
		pages: JSON.parse(row.pages) as RelayPages,
		state:
			row.state === 'answering'
				? {kind: 'answering', since: row.since!}
				: row.state === 'resolved'
					? {kind: 'resolved', outcome: row.outcome!, told: row.told === 1}
					: {kind: row.state},
		createdAt: row.created_at,
		dialogEndedAt: row.dialog_ended_at,
	};
}

type StateColumns = [
	state: RelayRow['state'],
	since: string | null,
	outcome: RelayOutcome | null,
	told: number | null,
];

function stateColumns(state: RelayState): StateColumns {
	return [
		state.kind,
		state.kind === 'answering' ? state.since : null,
		state.kind === 'resolved' ? state.outcome : null,
		state.kind === 'resolved' ? Number(state.told) : null,
	];
}

export class SqliteQuestionRelayDao implements QuestionRelayDao {
	private readonly reads = new GuardedReads(log, 'question relays');

	constructor(
		private readonly openDb: () => StateDb,
		private readonly repo: string,
	) {}

	async save(relays: readonly QuestionRelay[]): Promise<void> {
		await this.openDb().write(() => {
			for (const relay of relays) this.put(relay);
		});
	}

	async transition(relay: QuestionRelay, to: RelayState): Promise<boolean> {
		return this.openDb().write(
			() =>
				this.openDb()
					.db.query(
						`UPDATE question_relays SET state = ?, since = ?, outcome = ?, told = ?
						WHERE repo = ? AND key = ? AND group_id = ?
						AND state = ? AND since IS ? AND outcome IS ? AND told IS ?`,
					)
					.run(
						...stateColumns(to),
						this.repo,
						relay.key,
						relay.group,
						...stateColumns(relay.state),
					).changes === 1,
		);
	}

	async markDialogEnded(group: string, at: string): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query(
					'UPDATE question_relays SET dialog_ended_at = ? WHERE repo = ? AND group_id = ? AND dialog_ended_at IS NULL',
				)
				.run(at, this.repo, group);
		});
	}

	get(key: string): QuestionRelay | null {
		return this.reads.or(null, () => {
			const row = this.openDb()
				.db.query<
					RelayRow,
					[string, string]
				>(`SELECT ${COLUMNS} FROM question_relays WHERE repo = ? AND key = ?`)
				.get(this.repo, key);
			return row ? toRelay(row) : null;
		});
	}

	group(group: string): QuestionRelay[] {
		return this.reads.or([], () =>
			this.openDb()
				.db.query<RelayRow, [string, string]>(
					`SELECT ${COLUMNS} FROM question_relays WHERE repo = ? AND group_id = ? ORDER BY key`,
				)
				.all(this.repo, group)
				.map(row => toRelay(row)),
		);
	}

	list(): QuestionRelay[] {
		return this.reads.or([], () =>
			this.openDb()
				.db.query<RelayRow, [string]>(
					`SELECT ${COLUMNS} FROM question_relays WHERE repo = ? ORDER BY key`,
				)
				.all(this.repo)
				.map(row => toRelay(row)),
		);
	}

	async deleteGroups(groups: readonly string[]): Promise<void> {
		if (groups.length === 0) return;
		await this.openDb().write(() => {
			const query = this.openDb().db.query(
				'DELETE FROM question_relays WHERE repo = ? AND group_id = ?',
			);
			for (const group of groups) query.run(this.repo, group);
		});
	}

	async deleteRelays(keys: readonly string[]): Promise<void> {
		if (keys.length === 0) return;
		await this.openDb().write(() => {
			const query = this.openDb().db.query(
				'DELETE FROM question_relays WHERE repo = ? AND key = ?',
			);
			for (const key of keys) query.run(this.repo, key);
		});
	}

	private put(relay: QuestionRelay): void {
		this.openDb()
			.db.query(
				`INSERT OR REPLACE INTO question_relays (repo, ${COLUMNS})
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				this.repo,
				relay.key,
				relay.group,
				relay.header,
				relay.fingerprint,
				relay.question,
				...stateColumns(relay.state),
				relay.createdAt,
				relay.dialogEndedAt,
				JSON.stringify(relay.pages),
			);
	}
}
