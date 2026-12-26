// The SQLite database that holds Pappardelle's state.

import {Database} from 'bun:sqlite';
import {appendFile, chmod, mkdir, readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {createLogger} from './logger.ts';
import {ringStateBell} from './state-db-watch.ts';

const log = createLogger('state-db');

export const DEFAULT_STATE_DIR = path.join(homedir(), '.pappardelle');

// The TUI renders on the thread that runs these queries. A write that finds
// another process holding the lock gives up after this long and is retried
// on a timer, so a frame is never held for a whole transaction elsewhere.
const BUSY_TIMEOUT_MS = 20;
const BUSY_RETRY_MS = 25;
const WRITE_DEADLINE_MS = 2000;
// Opening may wait for another process's migration, which runs once.
const OPEN_BUSY_TIMEOUT_MS = 5000;
const CHECKPOINT_INTERVAL_MS = 30_000;

/**
 * Ordered schema changes. `PRAGMA user_version` counts how many have been
 * applied, so entries are only ever appended.
 */
const MIGRATIONS: string[] = [
	`CREATE TABLE json_sync (
		path TEXT PRIMARY KEY,
		ino TEXT NOT NULL,
		size INTEGER NOT NULL,
		mtime_ns TEXT NOT NULL,
		malformed INTEGER NOT NULL DEFAULT 0 CHECK (malformed IN (0, 1))
	) STRICT`,
	`CREATE TABLE spaces (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('starting', 'open', 'closing')),
		owner_pid INTEGER,
		PRIMARY KEY (repo, key)
	) STRICT;
	CREATE TABLE space_identities (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		worktree_path TEXT NOT NULL,
		tmux_socket TEXT NOT NULL,
		agent_session TEXT NOT NULL,
		companion_session TEXT NOT NULL,
		PRIMARY KEY (repo, key)
	) STRICT;
	CREATE UNIQUE INDEX space_identities_agent
		ON space_identities (agent_session, tmux_socket)`,
	`CREATE TABLE space_state (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		profile TEXT,
		issue_title TEXT,
		pipeline TEXT CHECK (pipeline IN (
			'passing', 'failing', 'progressing_clean', 'progressing_dirty', 'none'
		)),
		unresolved_comment_count INTEGER,
		pr_number INTEGER,
		has_conflict INTEGER CHECK (has_conflict IN (0, 1)),
		recap_custom_title TEXT,
		recap_last_prompt TEXT,
		recap_last_assistant_excerpt TEXT,
		agent_profile TEXT,
		agent_is_claude INTEGER CHECK (agent_is_claude IN (0, 1)),
		updated_at TEXT,
		PRIMARY KEY (repo, key),
		CHECK ((agent_profile IS NULL) = (agent_is_claude IS NULL))
	) STRICT;
	CREATE TABLE space_pr_links (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		host TEXT NOT NULL,
		project TEXT NOT NULL,
		local_branch TEXT NOT NULL,
		remote_branch TEXT NOT NULL,
		url TEXT NOT NULL,
		number INTEGER NOT NULL,
		seq INTEGER NOT NULL,
		PRIMARY KEY (repo, key, host, project, local_branch)
	) STRICT;
	CREATE TABLE issue_meta (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		created_by_pappardelle INTEGER NOT NULL
			CHECK (created_by_pappardelle IN (0, 1)),
		created_at TEXT NOT NULL,
		PRIMARY KEY (repo, key)
	) STRICT`,
	`CREATE TABLE highlight_targets (
		repo TEXT PRIMARY KEY,
		key TEXT NOT NULL,
		focus INTEGER NOT NULL CHECK (focus IN (0, 1)),
		requested_at INTEGER NOT NULL
	) STRICT;
	CREATE TABLE state_colors (
		repo TEXT NOT NULL,
		name TEXT NOT NULL,
		color TEXT NOT NULL,
		PRIMARY KEY (repo, name)
	) STRICT;
	CREATE TABLE watchlist_reservations (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		source TEXT NOT NULL,
		owner_pid INTEGER NOT NULL,
		PRIMARY KEY (repo, key)
	) STRICT`,
	`CREATE TABLE agent_sessions (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		agent_profile TEXT NOT NULL,
		session_id TEXT NOT NULL,
		pid INTEGER,
		started TEXT,
		PRIMARY KEY (repo, key, agent_profile)
	) STRICT;
	CREATE TABLE companion_widths (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		cells INTEGER CHECK (cells > 0),
		percent TEXT CHECK (percent GLOB '[0-9]*%'),
		PRIMARY KEY (repo, key),
		CHECK ((cells IS NULL) <> (percent IS NULL))
	) STRICT;
	CREATE TABLE companion_requests (
		repo TEXT NOT NULL,
		id TEXT NOT NULL,
		space TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('width', 'layout')),
		asked INTEGER NOT NULL DEFAULT 1,
		ack_result TEXT CHECK (ack_result IN (
			'applied', 'stored', 'no-pane', 'deferred', 'failed'
		)),
		ack_columns INTEGER,
		PRIMARY KEY (repo, id),
		CHECK (ack_columns IS NULL OR ack_result IS NOT NULL)
	) STRICT;
	CREATE TABLE schedules (
		repo TEXT NOT NULL,
		id TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('at', 'after_limit', 'keep_going')),
		key TEXT NOT NULL,
		at TEXT,
		message TEXT,
		arm INTEGER,
		every_seconds INTEGER,
		nudge TEXT,
		until TEXT,
		idle_checks INTEGER,
		PRIMARY KEY (repo, id),
		CHECK (
			(
				kind = 'keep_going'
				AND every_seconds IS NOT NULL AND nudge IS NOT NULL
				AND idle_checks IS NOT NULL
				AND at IS NULL AND message IS NULL AND arm IS NULL
			) OR (
				kind IN ('at', 'after_limit')
				AND at IS NOT NULL AND message IS NOT NULL AND arm IS NOT NULL
				AND every_seconds IS NULL AND nudge IS NULL AND until IS NULL
				AND idle_checks IS NULL
			)
		)
	) STRICT;
	CREATE TABLE queued_messages (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		text TEXT NOT NULL,
		PRIMARY KEY (repo, key)
	) STRICT;
	CREATE TABLE pr_link_stamp (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		touched_at INTEGER NOT NULL
	) STRICT`,
	`CREATE TABLE tui_markers (
		repo TEXT PRIMARY KEY,
		pid INTEGER NOT NULL,
		cli_path TEXT NOT NULL,
		sha TEXT NOT NULL,
		pane_id TEXT NOT NULL,
		started_at INTEGER NOT NULL
	) STRICT;
	CREATE TABLE update_check (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		checked_at INTEGER NOT NULL,
		latest_version TEXT NOT NULL
	) STRICT`,
	`CREATE TABLE holds (
		repo TEXT NOT NULL,
		id TEXT NOT NULL,
		key TEXT NOT NULL,
		tool TEXT NOT NULL,
		command TEXT NOT NULL,
		file_path TEXT,
		cwd TEXT,
		approvable INTEGER NOT NULL CHECK (approvable IN (0, 1)),
		reason TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('open', 'approved', 'dismissed', 'used')),
		created_at TEXT NOT NULL,
		resolved_at TEXT,
		PRIMARY KEY (repo, id)
	) STRICT`,
	`ALTER TABLE schedules ADD COLUMN defer_reason TEXT;
	ALTER TABLE schedules ADD COLUMN defer_count INTEGER`,
	// Present once the JSON files from before the database held all the state
	// have been imported. json_sync is emptied then, not dropped, so that a
	// build from before reads its files as gone, not as changed.
	`CREATE TABLE json_import (imported_at INTEGER NOT NULL) STRICT`,
	// A resumable pane's current token hash, and a split's arrangement so a
	// split opened with \`companion run\` can be made again.
	`CREATE TABLE resume_panes (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		pane TEXT NOT NULL,
		token_hash TEXT NOT NULL,
		split TEXT CHECK (split IN ('right', 'down')),
		size TEXT,
		split_order INTEGER,
		PRIMARY KEY (repo, key, pane)
	) STRICT;
	CREATE TABLE resume_records (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		pane TEXT NOT NULL,
		pid INTEGER NOT NULL,
		started TEXT NOT NULL,
		uid INTEGER NOT NULL,
		depth INTEGER NOT NULL,
		time INTEGER NOT NULL,
		argv TEXT NOT NULL,
		cwd TEXT,
		cwd_source TEXT NOT NULL CHECK (cwd_source IN ('report', 'process')),
		PRIMARY KEY (repo, key, pane, pid),
		FOREIGN KEY (repo, key, pane) REFERENCES resume_panes ON DELETE CASCADE
	) STRICT;
	CREATE TABLE resume_times (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		pane TEXT NOT NULL,
		pid INTEGER NOT NULL,
		time INTEGER NOT NULL,
		PRIMARY KEY (repo, key, pane, pid),
		FOREIGN KEY (repo, key, pane) REFERENCES resume_panes ON DELETE CASCADE
	) STRICT`,
	// The command a `companion run` split was opened with, which brings it back
	// after a restart when it left no record.
	`ALTER TABLE resume_panes ADD COLUMN command TEXT`,
	// The question relays the sous-chef has open: one per space.
	`CREATE TABLE question_relays (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		group_id TEXT NOT NULL,
		header TEXT NOT NULL,
		fingerprint TEXT NOT NULL,
		question TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('open', 'answering', 'answered', 'resolved')),
		since TEXT,
		outcome TEXT CHECK (outcome IN ('closed', 'exited')),
		told INTEGER CHECK (told IN (0, 1)),
		created_at TEXT NOT NULL,
		dialog_ended_at TEXT,
		PRIMARY KEY (repo, key),
		CHECK ((state = 'answering') = (since IS NOT NULL)),
		CHECK ((state = 'resolved') = (outcome IS NOT NULL)),
		CHECK ((state = 'resolved') = (told IS NOT NULL))
	) STRICT`,
	// The env a `pappardelle` started apart from the TUI needs to reach its
	// spaces, kept as JSON.
	`ALTER TABLE tui_markers ADD COLUMN backend_env TEXT`,
	// The Rex session that holds a repo's blocks, by server. `server` is
	// REX_SERVER, or '' for the default server.
	`CREATE TABLE rex_sessions (
		server TEXT NOT NULL,
		repo TEXT NOT NULL,
		session_id TEXT NOT NULL,
		PRIMARY KEY (server, repo)
	) STRICT`,
	// The spaces `pappardelle restart --hard` took down, for the repo's next
	// TUI to start again.
	`CREATE TABLE restored_spaces (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		PRIMARY KEY (repo, key)
	) STRICT`,
	`ALTER TABLE highlight_targets ADD COLUMN until_listed INTEGER NOT NULL
		DEFAULT 0 CHECK (until_listed IN (0, 1))`,
	// The space a space was opened under. A row outlives both of its spaces,
	// so a child opened again is still its parent's, until a move replaces or
	// removes it. Main is no one's child or parent.
	`CREATE TABLE space_parents (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		parent_key TEXT NOT NULL,
		base_branch TEXT NOT NULL,
		PRIMARY KEY (repo, key),
		CHECK (key <> parent_key),
		CHECK (key <> 'main' AND parent_key <> 'main')
	) STRICT`,
	`ALTER TABLE space_state ADD COLUMN line_cook INTEGER
		CHECK (line_cook IN (0, 1))`,
	// The space that recorded each relay. Until a parent could relay its
	// children, every relay was main's.
	`ALTER TABLE question_relays ADD COLUMN relayer TEXT NOT NULL DEFAULT 'main'`,
	// A partner agent can be a parent, and it has no branch for its child to
	// start from. SQLite can't drop a column's NOT NULL, so the table is
	// rebuilt.
	`CREATE TABLE space_parents_rebuilt (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		parent_key TEXT NOT NULL,
		parent_kind TEXT NOT NULL CHECK (parent_kind IN ('space', 'partner')),
		base_branch TEXT,
		PRIMARY KEY (repo, key),
		CHECK (key <> parent_key),
		CHECK (key <> 'main' AND parent_key <> 'main'),
		CHECK ((parent_kind = 'space') = (base_branch IS NOT NULL))
	) STRICT`,
	`INSERT INTO space_parents_rebuilt
		SELECT repo, key, parent_key, 'space', base_branch FROM space_parents`,
	'DROP TABLE space_parents',
	'ALTER TABLE space_parents_rebuilt RENAME TO space_parents',
	'ALTER TABLE space_state RENAME COLUMN line_cook TO station_chef',
	// What the automations child keeps between its runs. `automation` is
	// `<partner>/<name>`.
	`CREATE TABLE automation_last_runs (
		repo TEXT NOT NULL,
		automation TEXT NOT NULL,
		started_at INTEGER NOT NULL,
		PRIMARY KEY (repo, automation)
	) STRICT;
	CREATE TABLE automation_failures (
		repo TEXT NOT NULL,
		automation TEXT NOT NULL,
		reason TEXT NOT NULL,
		PRIMARY KEY (repo, automation)
	) STRICT;
	CREATE TABLE automation_script_groups (
		repo TEXT NOT NULL,
		pid INTEGER NOT NULL,
		automation TEXT NOT NULL,
		started TEXT NOT NULL,
		PRIMARY KEY (repo, pid)
	) STRICT`,
];

let defaultPathForTests: string | undefined;

/**
 * Move the default database for this process only. A test process uses it so
 * that nothing it runs reaches the developer's own database, while the CLIs
 * it starts under a throwaway HOME still find theirs there.
 */
export function setDefaultStateDbPathForTests(
	dbPath: string | undefined,
): void {
	defaultPathForTests = dbPath;
}

/** The database a state directory holds. */
export function stateDbPath(stateDir: string): string {
	return path.join(stateDir, 'state.db');
}

/** The database when PAPPARDELLE_STATE_DB doesn't move it. */
export function defaultStateDbPath(): string {
	return defaultPathForTests ?? stateDbPath(DEFAULT_STATE_DIR);
}

// The number is the protocol's. A daemon that an update left running keeps
// its old file name, so a newer client never speaks to it.
const STATUS_SOCKET_NAME = 'status-1.sock';

/** The status daemon's socket in a state directory, beside its database. */
export function statusSocketPath(stateDir: string): string {
	return path.join(stateDir, STATUS_SOCKET_NAME);
}

export function isBusyError(error: unknown): boolean {
	const code = (error as {code?: unknown} | null)?.code;
	return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

/** Run `attempt` again on a timer while another process holds the write lock. */
export async function retryBusy<T>(
	attempt: () => T | Promise<T>,
	deadlineMs = WRITE_DEADLINE_MS,
): Promise<T> {
	const deadline = performance.now() + deadlineMs;
	for (;;) {
		try {
			return await attempt();
		} catch (error) {
			if (!isBusyError(error) || performance.now() >= deadline) throw error;
			await Bun.sleep(BUSY_RETRY_MS);
		}
	}
}

/** A lookup in a store that could not be read, which must never look empty. */
export type Unreadable = {kind: 'unreadable'; error: unknown};

export class StateDb {
	constructor(
		readonly db: Database,
		readonly path: string,
	) {}

	/** One write transaction, attempted once: throws SQLITE_BUSY when another process holds the write lock. */
	tryWrite<T>(body: () => T): T {
		return this.notifying(() => this.db.transaction(body).immediate());
	}

	/** A write transaction that waits out other writers without blocking. */
	async write<T>(body: () => T): Promise<T> {
		return retryBusy(() => this.tryWrite(body));
	}

	/**
	 * `tryWrite`, waiting for the write lock as long as opening waits for a
	 * migration. For the one-time import, which every process that opens the
	 * database must find done before it reads.
	 */
	writeOnOpen<T>(body: () => T): T {
		this.db.run(`PRAGMA busy_timeout = ${OPEN_BUSY_TIMEOUT_MS}`);
		try {
			return this.tryWrite(body);
		} finally {
			this.db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
		}
	}

	/** Ring the bell for watchers in other processes when rows changed. */
	private notifying<T>(run: () => T): T {
		const before = this.totalChanges();
		const result = run();
		if (this.totalChanges() !== before) ringStateBell(this.path);
		return result;
	}

	private totalChanges(): number {
		return this.db
			.query<{changes: number}, []>('SELECT total_changes() AS changes')
			.get()!.changes;
	}
}

/**
 * One store's reads while the database cannot be opened or read. The rail
 * reads while it renders, where a throw replaces the whole view, so a read
 * answers what it answers for a record that is not there, and the failure is
 * logged once: the rail reads every space again on each refresh.
 */
export class GuardedReads {
	private reported = false;

	constructor(
		private readonly log: Pick<ReturnType<typeof createLogger>, 'warn'>,
		private readonly what: string,
	) {}

	/** What `read` returns, or `unknown` when it throws. */
	or<T, U>(unknown: U, read: () => T): T | U {
		try {
			return read();
		} catch (error) {
			if (!this.reported) {
				this.reported = true;
				this.log.warn(
					`Could not read ${this.what} from the state database`,
					error instanceof Error ? error : undefined,
				);
			}

			return unknown;
		}
	}
}

const connections = new Map<string, StateDb>();

/** Apply any schema changes this build has that the file does not. */
function migrate(db: Database): void {
	const version = () =>
		db.query<{user_version: number}, []>('PRAGMA user_version').get()!
			.user_version;
	if (version() >= MIGRATIONS.length) return;
	db.transaction(() => {
		// Another process may have migrated while this one waited for the lock.
		for (let index = version(); index < MIGRATIONS.length; index++) {
			db.run(MIGRATIONS[index]!);
		}

		db.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
	}).immediate();
}

/**
 * Put a new database into write-ahead mode. While another process is doing
 * the same to the same new file, SQLite refuses at once instead of waiting
 * out busy_timeout, so this asks again until that process is done.
 */
function enableWal(db: Database): void {
	const deadline = performance.now() + OPEN_BUSY_TIMEOUT_MS;
	for (;;) {
		const mode = db
			.query<{journal_mode: string}, []>('PRAGMA journal_mode')
			.get();
		if (mode?.journal_mode === 'wal') return;
		try {
			db.run('PRAGMA journal_mode = WAL');
			return;
		} catch (error) {
			if (!isBusyError(error) || performance.now() >= deadline) throw error;
			Bun.sleepSync(BUSY_RETRY_MS);
		}
	}
}

/**
 * Only this user may read the database: it holds resume records, commands
 * that run as the user, and the spec says other users must not read them.
 * SQLite gives the -wal and -shm files the database's mode when it makes
 * them, so the file is made 0600 before SQLite opens it.
 */
async function keepPrivate({dbPath, movedDbPath}: StateDbPlace): Promise<void> {
	const dir = path.dirname(dbPath);
	await mkdir(dir, {recursive: true, mode: 0o700});
	// A database moved by PAPPARDELLE_STATE_DB may sit in a directory that
	// isn't Pappardelle's, such as /tmp, so only the files are made private.
	if (
		movedDbPath === undefined ||
		path.resolve(movedDbPath) !== path.resolve(dbPath)
	)
		await chmod(dir, 0o700);
	await appendFile(dbPath, '', {mode: 0o600});
	await Promise.all(
		[dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(async file => {
			try {
				await chmod(file, 0o600);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}),
	);
}

/** A database to prepare, and the one PAPPARDELLE_STATE_DB names, if any. */
export type StateDbPlace = {dbPath: string; movedDbPath: string | undefined};

/** How a process's preparation of one database went (`prepareConnection`). */
export type StateDbPreparation =
	| {kind: 'prepared'}
	| {kind: 'failed'; error: unknown};

type PreparationState =
	| {kind: 'preparing'; done: Promise<StateDbPreparation>}
	/** Prepared again after a failure, whose error reads still get meanwhile. */
	| {kind: 'retrying'; done: Promise<StateDbPreparation>; error: unknown}
	| {kind: 'prepared'}
	| {kind: 'failed'; error: unknown; retry: () => void};

const preparations = new Map<string, PreparationState>();

/**
 * Get the database at `dbPath` ready for openStateDb: make it private, open
 * it and run `firstOpen` on the connection before anything reads it. Once a
 * process, which awaits it before its first read. After a failure each read
 * throws its error and starts the preparation again, so a file fixed while
 * the process runs is read again.
 */
export async function prepareConnection(
	place: StateDbPlace,
	firstOpen: (state: StateDb) => Promise<void>,
): Promise<StateDbPreparation> {
	const {dbPath} = place;
	const current = preparations.get(dbPath);
	if (current?.kind === 'prepared') return current;
	if (current?.kind === 'preparing') return current.done;
	// A read started this attempt, and one that failed is tried again for a
	// caller that waits for it.
	if (current?.kind === 'retrying') {
		const result = await current.done;
		return result.kind === 'prepared'
			? result
			: prepareConnection(place, firstOpen);
	}

	const retrying = current?.kind === 'failed';
	const done = (async (): Promise<StateDbPreparation> => {
		try {
			await keepPrivate(place);
			await firstOpen(connect(dbPath));
			preparations.set(dbPath, {kind: 'prepared'});
			return {kind: 'prepared'};
		} catch (error) {
			// Info, not a warning: the stores that read it warn on screen, once
			// each, and each read tries again while the file cannot be used.
			if (!retrying)
				log.info(
					`Could not prepare the state database ${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
				);
			preparations.set(dbPath, {
				kind: 'failed',
				error,
				retry() {
					void prepareConnection(place, firstOpen);
				},
			});
			return {kind: 'failed', error};
		}
	})();
	preparations.set(
		dbPath,
		current?.kind === 'failed'
			? {kind: 'retrying', done, error: current.error}
			: {kind: 'preparing', done},
	);
	return done;
}

/** The process's connection to the database at `dbPath`, opened on first use. */
function connect(dbPath: string): StateDb {
	const existing = connections.get(dbPath);
	if (existing) return existing;
	const db = new Database(dbPath, {create: true, strict: true});
	try {
		db.run(`PRAGMA busy_timeout = ${OPEN_BUSY_TIMEOUT_MS}`);
		enableWal(db);
		db.run('PRAGMA synchronous = NORMAL');
		db.run('PRAGMA foreign_keys = ON');
		migrate(db);
		db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
	} catch (error) {
		// Every read tries again while the file cannot be used, and each
		// attempt would otherwise leave a file handle open.
		db.close();
		throw error;
	}

	const state = new StateDb(db, dbPath);
	connections.set(dbPath, state);
	return state;
}

/**
 * The process's connection to the database at `dbPath`, which
 * `prepareConnection` got ready. Throws before then, and while the
 * preparation has failed.
 */
export function openStateDb(dbPath: string): StateDb {
	const preparation = preparations.get(dbPath);
	switch (preparation?.kind) {
		case 'prepared': {
			return connect(dbPath);
		}

		case 'failed': {
			preparation.retry();
			throw preparation.error;
		}

		case 'retrying': {
			throw preparation.error;
		}

		case 'preparing':
		case undefined: {
			throw new Error(
				`The state database ${dbPath} was opened before prepareStateDb finished`,
			);
		}
	}
}

/**
 * Every repo with Pappardelle state, by the name its sessions carry: those
 * the database at `dbPath` holds, and those with a directory under
 * `<stateDir>/repos` from before it held them. None when neither can be read.
 */
export async function listKnownRepos(
	dbPath: string,
	stateDir = DEFAULT_STATE_DIR,
): Promise<string[]> {
	const repos = new Set<string>();
	try {
		for (const entry of await readdir(path.join(stateDir, 'repos'), {
			withFileTypes: true,
		}))
			if (entry.isDirectory()) repos.add(entry.name);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
			log.warn(
				`Could not list the repos in ${stateDir}`,
				error instanceof Error ? error : undefined,
			);
	}

	try {
		for (const {repo} of openStateDb(dbPath)
			.db.query<{repo: string}, []>(
				`SELECT repo FROM spaces UNION SELECT repo FROM space_identities
				UNION SELECT repo FROM tui_markers`,
			)
			.all())
			repos.add(repo);
	} catch (error) {
		log.warn(
			'Could not read the repos the state database knows',
			error instanceof Error ? error : undefined,
		);
	}

	return [...repos].sort();
}

const checkpointTimers = new WeakMap<StateDb, ReturnType<typeof setInterval>>();

/** Move what the write-ahead log holds into the database file, as far as readers allow. */
export function checkpoint(state: StateDb): void {
	try {
		state.db.run('PRAGMA wal_checkpoint(PASSIVE)');
	} catch (error) {
		log.warn(
			'Could not checkpoint the state database',
			error instanceof Error ? error : undefined,
		);
	}
}

/**
 * Stop this connection checkpointing inside its commits, and checkpoint on a
 * timer instead. For the TUI, which renders on the thread that commits.
 *
 * While other processes write without a pause, the log stays past the size
 * that triggers a checkpoint, so every commit on a connection with the
 * default setting attempts one. A checkpoint is two fsyncs, 4 to 7 ms
 * measured. Hooks and CLI verbs keep the default and do most of the
 * checkpointing.
 */
export function checkpointOutsideWrites(state: StateDb): void {
	if (checkpointTimers.has(state)) return;
	state.db.run('PRAGMA wal_autocheckpoint = 0');
	const timer = setInterval(() => {
		checkpoint(state);
	}, CHECKPOINT_INTERVAL_MS);
	timer.unref();
	checkpointTimers.set(state, timer);
}

/**
 * Close and forget a connection and its preparation, so a test can remove
 * its directory. Waits for a preparation in flight first: a read that found
 * the last one failed starts another, which would make the directory again
 * after it is removed.
 */
export async function closeStateDb(dbPath: string): Promise<void> {
	for (
		let current = preparations.get(dbPath);
		current?.kind === 'preparing' || current?.kind === 'retrying';
		current = preparations.get(dbPath)
	)
		await current.done;

	preparations.delete(dbPath);
	const state = connections.get(dbPath);
	if (!state) return;
	clearInterval(checkpointTimers.get(state));
	checkpointTimers.delete(state);
	state.db.close();
	connections.delete(dbPath);
}
