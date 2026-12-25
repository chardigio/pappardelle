import path from 'node:path';
import {expect, test} from 'bun:test';
import {DEFAULT_STATE_DIR} from './state-db.ts';
import {readStateSettings} from './state-env.ts';

test('the status socket is beside the database, unless its own variable names another place', () => {
	const moved = {PAPPARDELLE_STATE_DB: '/moved/state.db'};

	expect(readStateSettings(moved)).toMatchObject({
		dbPath: '/moved/state.db',
		movedDbPath: '/moved/state.db',
		statusSocket: '/moved/status-1.sock',
	});
	expect(
		readStateSettings({
			...moved,
			PAPPARDELLE_STATUS_SOCKET: '/named/daemon.sock',
		}).statusSocket,
	).toBe('/named/daemon.sock');
});

test('a test run has its status socket with its database, outside the user’s state directory', () => {
	const {dbPath, statusSocket} = readStateSettings({});

	expect(path.dirname(statusSocket)).toBe(path.dirname(dbPath));
	expect(path.dirname(dbPath)).not.toBe(DEFAULT_STATE_DIR);
});

test('an empty variable is the default database and socket, not a temporary database', () => {
	expect(
		readStateSettings({
			PAPPARDELLE_STATE_DB: '',
			PAPPARDELLE_STATUS_SOCKET: '',
		}),
	).toStrictEqual(readStateSettings({}));
});

test('an empty inner tmux socket is kept, not replaced by the default one', () => {
	expect(readStateSettings({}).innerSocket).toBe('pappardelle_inner');
	expect(readStateSettings({PAPPARDELLE_TMUX_SOCKET: ''}).innerSocket).toBe('');
});
