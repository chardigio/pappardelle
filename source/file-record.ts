// A small JSON object one process keeps on disk: read once, then written whole
// on each change, one write at a time, the last one winning.

import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {readJsonFile} from './json-file.ts';
import {createLogger} from './logger.ts';

const log = createLogger('file-record');

/** A value as the file holds it, or undefined for one to leave out. */
type Parse<T> = (value: unknown) => T | undefined;

export type FileRecord<T> = {
	entries(): Array<[string, T]>;
	get(key: string): T | undefined;
	set(key: string, value: T): void;
	delete(key: string): void;
	/** Resolves once every change made so far is on disk. */
	written(): Promise<void>;
};

/** The entries of `file`, none when it is missing or can't be read. */
export async function readFileRecord<T>(
	file: string,
	parse: Parse<T>,
): Promise<Map<string, T>> {
	const entries = new Map<string, T>();
	const content = await readJsonFile(file);
	if (typeof content !== 'object' || content === null) return entries;
	for (const [key, raw] of Object.entries(content)) {
		const value = parse(raw);
		if (value !== undefined) entries.set(key, value);
	}

	return entries;
}

/** `what` names the record in the log line of a write that failed. */
export async function openFileRecord<T>(
	file: string,
	what: string,
	parse: Parse<T>,
): Promise<FileRecord<T>> {
	const entries = await readFileRecord(file, parse);
	let writing = Promise.resolve();
	const write = () => {
		const text = JSON.stringify(Object.fromEntries(entries));
		writing = writing
			.then(async () => {
				await mkdir(path.dirname(file), {recursive: true});
				const staged = `${file}.${process.pid}`;
				await writeFile(staged, text);
				await rename(staged, file);
			})
			.catch((error: unknown) => {
				log.warn(`Could not record ${what}`, error as Error);
			});
	};

	return {
		entries: () => [...entries],
		get: key => entries.get(key),
		set(key, value) {
			if (entries.get(key) === value) return;
			entries.set(key, value);
			write();
		},
		delete(key) {
			if (entries.delete(key)) write();
		},
		written: async () => writing,
	};
}
