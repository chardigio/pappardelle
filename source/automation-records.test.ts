import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {testState} from '../test/helpers/state.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {until} from '../test/helpers/wait.ts';
import {keepRecord} from './automation-records.ts';
import {createStateDaos} from './state-daos.ts';
import {stateDbPath} from './state-db.ts';

test("a repo's records come back as they were left, and another repo's are not among them", async () => {
	const {daos, stateDir} = await testState();
	const other = createStateDaos({repo: 'other', stateDir}).automationRecords;
	await other.failures.save(new Map([['reviewer/poll', 'exit 1']]));
	const record = keepRecord(daos.automationRecords.failures, 'failures');
	record.set('reviewer/poll', 'exit 2');
	record.set('reviewer/poll', 'exit 3');
	record.set('reviewer/feed', 'exit 4');
	record.delete('reviewer/feed');
	await record.saved();

	expect([...daos.automationRecords.failures.read()]).toEqual([
		['reviewer/poll', 'exit 3'],
	]);
	expect([...other.failures.read()]).toEqual([['reviewer/poll', 'exit 1']]);
});

// The write lock is held for longer than a save waits for it.
test('changes the database refused are stored once it takes them, with no change after them', async () => {
	const {daos, stateDir} = await testState();
	const table = daos.automationRecords.lastRuns;
	const other = new Database(stateDbPath(stateDir));
	teardown(() => {
		other.close();
	});
	const record = keepRecord(table, 'last runs', 10);
	other.run('BEGIN IMMEDIATE');
	record.set('a', 1);
	record.set('b', 1);
	// Made while the first save waits.
	record.set('b', 2);
	await record.saved();
	expect(table.read().size).toBe(0);

	other.run('COMMIT');
	await until(() => table.read().size > 0, {what: 'the changes'});
	expect(Object.fromEntries(table.read())).toEqual({a: 1, b: 2});
}, 15_000);

test('changes made while a save waits are tried before the record counts as saved', async () => {
	const {daos, stateDir} = await testState();
	const table = daos.automationRecords.lastRuns;
	const other = new Database(stateDbPath(stateDir));
	teardown(() => {
		other.close();
	});
	const record = keepRecord(table, 'last runs');
	other.run('BEGIN IMMEDIATE');
	record.set('a', 1);
	record.set('b', 1);
	// Past the first save's deadline, and within the next one's.
	setTimeout(() => {
		other.run('COMMIT');
	}, 3000);
	await record.saved();
	expect(Object.fromEntries(table.read())).toEqual({a: 1, b: 1});
}, 15_000);
