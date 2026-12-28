import {setTimeout as delay} from 'node:timers/promises';
import {expect, test} from 'bun:test';
import {
	serveTestHub,
	testSocketPath,
} from '../../test/helpers/status-daemon.ts';
import {unreadOutput} from '../../test/helpers/unread-output.ts';
import {internalEntryCommand} from '../runtime.ts';

test('a program waits for a terminal that is not reading, instead of its output piling up in the status filter', async () => {
	// Listening, so the filter starts no status daemon.
	const socket = testSocketPath();
	serveTestHub(socket);
	const filtered = unreadOutput(
		[
			...internalEntryCommand(
				'--internal-status-filter',
				'rex/status-filter-cli',
			),
			'repo',
			'key',
		],
		{PAPPARDELLE_STATUS_SOCKET: socket},
	);
	await filtered.started();
	await delay(1500);
	expect(filtered.isAllWritten()).toBe(false);
	await filtered.read();
}, 30_000);
