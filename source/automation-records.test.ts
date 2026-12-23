import {expect, test} from 'bun:test';
import {testState} from '../test/helpers/state.ts';
import {until} from '../test/helpers/wait.ts';
import {keepRecord, type RecordTable} from './automation-records.ts';
import {createStateDaos} from './state-daos.ts';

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

test('changes a save could not store go with the next one, under what changed since', async () => {
	const stored = new Map<string, number>();
	let locked = true;
	let refused = 0;
	const table: RecordTable<string, number> = {
		read: () => new Map(),
		async save(changes) {
			await Bun.sleep(1);
			if (locked) {
				refused++;
				throw new Error('database is locked');
			}

			for (const [key, value] of changes)
				if (value === undefined) stored.delete(key);
				else stored.set(key, value);
		},
	};
	const record = keepRecord(table, 'last runs');
	record.set('a', 1);
	record.set('b', 1);
	await until(() => refused > 0, {what: 'a refused save'});
	await record.saved();
	locked = false;
	record.set('b', 2);
	await record.saved();

	expect(Object.fromEntries(stored)).toEqual({a: 1, b: 2});
});
