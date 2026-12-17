// Telling other processes that the state database changed.
//
// SQLite has no notification across processes. Every writer rewrites a bell
// file next to the database after it commits, and a watcher sees that through
// fs.watch.

import {Database, type Statement} from 'bun:sqlite';
import {watch, type FSWatcher} from 'node:fs';
import path from 'node:path';

// A watch can drop an event (a full inotify queue, a filesystem without
// events), so the database is also looked at on a slow timer.
const FALLBACK_POLL_MS = 2000;
// Every commit rings, in every process that writes. Listeners run at most
// this often, on the first ring and after the last.
const MIN_CHECK_INTERVAL_MS = 5;

export function stateBellPath(dbPath: string): string {
	return `${dbPath}.bell`;
}

// Rung after each commit, so a watcher that reads data_version on the write
// sees the commit. A FileSink writes a regular file before write() returns,
// so the last commit's ring is on disk even when a CLI verb exits straight
// after. It doesn't truncate, which a watcher never notices: it reacts to the
// write, not to what the bell says.
export function ringStateBell(dbPath: string): void {
	try {
		const writer = Bun.file(stateBellPath(dbPath)).writer();
		writer.write(`${Date.now()}\n`);
		writer.end();
	} catch {
		// The slow poll still finds the change.
	}
}

type Watch = {
	listeners: Set<() => void>;
	close(): void;
};

type Source = {
	connection: Database;
	version: Statement<{data_version: number}, []>;
	seen: number;
};

const watches = new Map<string, Watch>();

function openSource(dbPath: string): Source | undefined {
	let connection: Database | undefined;
	try {
		// data_version only moves for commits made on other connections, so this
		// one is kept apart from the connection the process writes with.
		connection = new Database(dbPath, {readonly: true});
		const version = connection.query<{data_version: number}, []>(
			'PRAGMA data_version',
		);
		return {connection, version, seen: version.get()!.data_version};
	} catch {
		connection?.close();
		return undefined;
	}
}

function startWatch(dbPath: string): Watch {
	const listeners = new Set<() => void>();
	let source = openSource(dbPath);
	let checkedAt = 0;
	let trailing: ReturnType<typeof setTimeout> | undefined;

	const notify = () => {
		for (const listener of listeners) listener();
	};

	const check = () => {
		trailing = undefined;
		checkedAt = performance.now();
		if (!source) return;
		let current: number;
		try {
			current = source.version.get()!.data_version;
		} catch {
			// The file was replaced or damaged under this connection. The poll
			// opens it again when it can be read.
			source.connection.close();
			source = undefined;
			return;
		}

		if (current === source.seen) return;
		source.seen = current;
		notify();
	};

	const rung = () => {
		if (trailing) return;
		const wait = MIN_CHECK_INTERVAL_MS - (performance.now() - checkedAt);
		if (wait <= 0) check();
		else trailing = setTimeout(check, wait);
	};

	// A watch never makes the database's directory: one started as the
	// directory is removed would make it again. A directory not there yet is
	// watched once the poll finds the database.
	let watcher: FSWatcher | undefined;
	const watchDirectory = () => {
		if (watcher) return;
		try {
			// Any change next to the database, not only the bell's: macOS does not
			// always report the bell's name, and the check is one cheap read.
			watcher = watch(path.dirname(dbPath), rung);
		} catch {
			// Without a watch the poll below is the only signal.
		}
	};

	watchDirectory();

	const poll = setInterval(() => {
		if (source) {
			check();
			return;
		}

		source = openSource(dbPath);
		if (!source) return;
		watchDirectory();
		// Nothing was seen of the commits made while the database could not be
		// opened, so what the listeners last read may be out of date.
		notify();
	}, FALLBACK_POLL_MS);
	poll.unref();

	return {
		listeners,
		close() {
			clearInterval(poll);
			clearTimeout(trailing);
			watcher?.close();
			source?.connection.close();
		},
	};
}

/**
 * Call `listener` after any process commits a change to the database at
 * `dbPath`. It is not told what changed; it reads its own rows again.
 *
 * A database that cannot be opened is tried again on the poll, and the
 * listeners are called once when it opens.
 */
export function onStateDbChange(
	dbPath: string,
	listener: () => void,
): () => void {
	let entry = watches.get(dbPath);
	if (!entry) {
		entry = startWatch(dbPath);
		watches.set(dbPath, entry);
	}

	entry.listeners.add(listener);
	return () => {
		entry.listeners.delete(listener);
		if (entry.listeners.size === 0) {
			entry.close();
			watches.delete(dbPath);
		}
	};
}
