// The tool calls an agent started and hasn't finished, as its hook keeps them
// (plugins/pappardelle/hooks/pending_calls.py): one JSON file per call under
// the space's status key.

import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import type {Unavailable} from './backend-port.ts';
import {DEFAULT_STATE_DIR} from './state-db.ts';

export type PendingCall = {
	id: string;
	tool: string;
	input: unknown;
	cwd: string | null;
	/** When the call started, in epoch ms. */
	at: number;
};

export type PendingCallsDao = {
	list(statusKey: string): Promise<PendingCall[] | Unavailable>;
};

export const PENDING_CALLS_DIR = path.join(
	DEFAULT_STATE_DIR,
	'hook-scratch',
	'pending-calls',
);

function callOf(id: string, text: string): PendingCall | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}

	if (typeof value !== 'object' || value === null) return null;
	const {tool, input, cwd, at} = value as Record<string, unknown>;
	if (typeof tool !== 'string' || typeof at !== 'number') return null;
	return {id, tool, input, cwd: typeof cwd === 'string' ? cwd : null, at};
}

export function fileCallsDao(dir = PENDING_CALLS_DIR): PendingCallsDao {
	return {
		async list(statusKey) {
			const directory = path.join(dir, statusKey);
			let names: string[];
			try {
				names = await readdir(directory);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
				return {
					kind: 'unavailable',
					reason: `the pending calls in ${directory} can't be read: ${(error as Error).message}`,
				};
			}

			const calls = await Promise.all(
				names
					.filter(name => name.endsWith('.json') && !name.startsWith('.'))
					.map(async name => {
						try {
							return callOf(
								name.slice(0, -'.json'.length),
								await readFile(path.join(directory, name), 'utf8'),
							);
						} catch {
							// Finished and deleted between the listing and the read.
							return null;
						}
					}),
			);
			return calls.filter(call => call !== null);
		},
	};
}
