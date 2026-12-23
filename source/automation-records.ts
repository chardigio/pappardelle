// What the automations child remembers from one run of it to the next, one
// record per table: read once, then changed in memory and saved behind.

import {createLogger} from './logger.ts';

const log = createLogger('automations');

export type ScriptGroup = {
	/** The `automationKey` of the script the group runs. */
	key: string;
	/** The leader's start time, which tells it from a process given its pid since. */
	started: string;
};

export interface RecordTable<K, V> {
	/** Throws when the database can't be read, which must not look like no entries. */
	read(): Map<K, V>;
	/** Stores what each key holds now, undefined for one that is gone, all or nothing. */
	save(changes: ReadonlyMap<K, V | undefined>): Promise<void>;
}

/** What a repo's automations child records. Only the child that holds the lock saves. */
export interface AutomationRecordsDao {
	/** When each scheduled automation last started, by `automationKey`. */
	readonly lastRuns: RecordTable<string, number>;
	/** Why each failing automation failed, by `automationKey`. */
	readonly failures: RecordTable<string, string>;
	/** The process groups of the scripts that run, by their leaders' pids. */
	readonly scriptGroups: RecordTable<number, ScriptGroup>;
}

export type KeptRecord<K, V> = {
	entries(): Array<[K, V]>;
	get(key: K): V | undefined;
	set(key: K, value: V): void;
	delete(key: K): void;
	/** Resolves once every change made so far is stored, or could not be. */
	saved(): Promise<void>;
};

/** `what` names the record in the log line of a save that failed. */
export function keepRecord<K, V>(
	table: RecordTable<K, V>,
	what: string,
): KeptRecord<K, V> {
	const entries = table.read();
	let unsaved = new Map<K, V | undefined>();
	let saving: Promise<void> | undefined;
	const saveAll = async () => {
		while (unsaved.size > 0) {
			const changes = unsaved;
			unsaved = new Map();
			try {
				await table.save(changes);
			} catch (error) {
				log.warn(`Could not record ${what}`, error as Error);
				// The next save takes them along, under what changed since.
				unsaved = new Map([...changes, ...unsaved]);
				break;
			}
		}

		saving = undefined;
	};

	const save = async () => {
		if (unsaved.size > 0) saving ??= saveAll();
		await saving;
	};

	return {
		entries: () => [...entries],
		get: key => entries.get(key),
		set(key, value) {
			if (entries.get(key) === value) return;
			entries.set(key, value);
			unsaved.set(key, value);
			void save();
		},
		delete(key) {
			if (!entries.delete(key)) return;
			unsaved.set(key, undefined);
			void save();
		},
		saved: save,
	};
}
