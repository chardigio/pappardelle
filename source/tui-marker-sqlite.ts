// The TUI's ready marker as a row.

import {createLogger} from './logger.ts';
import {GuardedReads, type StateDb} from './state-db.ts';
import type {TuiMarker, TuiMarkerDao} from './tui-marker.ts';

const log = createLogger('tui-marker');

type MarkerRow = {
	pid: number;
	cli_path: string;
	sha: string;
	pane_id: string;
	started_at: number;
	backend_env: string | null;
};

export class SqliteTuiMarkerDao implements TuiMarkerDao {
	private readonly reads = new GuardedReads(log, 'the TUI marker');

	constructor(
		private readonly openDb: () => StateDb,
		private readonly repo: string,
	) {}

	read(): TuiMarker | null {
		return this.reads.or(null, () => {
			const row = this.openDb()
				.db.query<
					MarkerRow,
					[string]
				>('SELECT pid, cli_path, sha, pane_id, started_at, backend_env FROM tui_markers WHERE repo = ?')
				.get(this.repo);
			return (
				row && {
					pid: row.pid,
					cliPath: row.cli_path,
					sha: row.sha,
					paneId: row.pane_id,
					startedAt: row.started_at,
					backendEnv:
						row.backend_env === null
							? null
							: (JSON.parse(row.backend_env) as Record<string, string>),
				}
			);
		});
	}

	async write(marker: TuiMarker): Promise<void> {
		await this.openDb().write(() => {
			this.put(marker);
		});
	}

	/** For a caller inside a write transaction. */
	put(marker: TuiMarker): void {
		this.openDb()
			.db.query(
				`INSERT OR REPLACE INTO tui_markers
					(repo, pid, cli_path, sha, pane_id, started_at, backend_env)
				VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				this.repo,
				marker.pid,
				marker.cliPath,
				marker.sha,
				marker.paneId,
				marker.startedAt,
				marker.backendEnv === null ? null : JSON.stringify(marker.backendEnv),
			);
	}

	/** For a caller inside a write transaction. */
	delete(): void {
		this.openDb()
			.db.query('DELETE FROM tui_markers WHERE repo = ?')
			.run(this.repo);
	}
}
