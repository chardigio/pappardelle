import {test, expect} from 'bun:test';
import type {ProcessInfo, ProcessInspector} from './process-tree.ts';
import {
	chooseResumeRecord,
	ResumeRecords,
	type ResumeRecord,
	type ResumeState,
} from './program-resume.ts';

const UID = 501;
const PANE = 100;

function fakeTree(
	entries: Array<[pid: number, ppid: number, uid?: number, started?: string]>,
) {
	const tree = new Map<number, ProcessInfo>();
	for (const [pid, ppid, uid = UID, started = 'a'] of entries)
		tree.set(pid, {pid, ppid, uid, started});
	const cwds = new Map<number, string>();
	// Directories are not read until this resolves.
	let lookups: Promise<void> = Promise.resolve();
	const asked: Array<readonly number[] | undefined> = [];
	let isListable = true;
	const inspector: ProcessInspector = {
		processes(pids) {
			asked.push(pids);
			if (!isListable) return undefined;
			return new Map(
				[...tree].filter(([pid]) => pids === undefined || pids.includes(pid)),
			);
		},
		async cwd(pid) {
			await lookups;
			return cwds.get(pid);
		},
		session: () => undefined,
	};
	return {
		tree,
		cwds,
		asked,
		inspector,
		setListable(listable: boolean) {
			isListable = listable;
		},
		holdLookups() {
			const {promise, resolve} = Promise.withResolvers<void>();
			lookups = promise;
			return resolve;
		},
	};
}

function manualTimers() {
	const pending = new Set<{ms: number; run: () => void}>();
	return {
		after(ms: number, run: () => void) {
			const entry = {ms, run};
			pending.add(entry);
			return () => pending.delete(entry);
		},
		fire() {
			const due = [...pending];
			pending.clear();
			for (const entry of due) entry.run();
		},
		get pending() {
			return pending.size;
		},
	};
}

function setup(initial?: ResumeState, isListable = true) {
	const {tree, cwds, asked, inspector, holdLookups, setListable} = fakeTree([
		[PANE, 1],
		[200, PANE],
		[300, 200],
	]);
	setListable(isListable);
	const timers = manualTimers();
	const saves: ResumeState[] = [];
	const records = new ResumeRecords({
		panePid: PANE,
		uid: UID,
		inspector,
		timers,
		save: state => saves.push(structuredClone(state)),
		initial,
	});
	return {asked, tree, cwds, timers, saves, records, holdLookups, setListable};
}

/** `records.handle`, once what it started has settled. */
async function handled(
	records: ResumeRecords,
	report: Parameters<ResumeRecords['handle']>[0],
) {
	const outcome = records.handle(report);
	await Bun.sleep(0);
	return outcome;
}

const set = (pid: number, time: number, argv = ['vim'], cwd?: string) =>
	({type: 'set', pid, time, argv, ...(cwd ? {cwd} : {})}) as const;

test('a set from a descendant of the pane is kept with its depth and directory', async () => {
	const {records, saves, cwds} = setup();
	cwds.set(300, '/work');
	expect(await handled(records, set(300, 10))).toBe('accepted');
	expect(await handled(records, set(200, 11, ['claude'], '/repo'))).toBe(
		'accepted',
	);
	expect(saves.at(-1)!.records).toStrictEqual([
		{
			pid: 300,
			started: 'a',
			uid: UID,
			depth: 2,
			time: 10,
			argv: ['vim'],
			cwd: '/work',
			cwdSource: 'process',
		},
		{
			pid: 200,
			started: 'a',
			uid: UID,
			depth: 1,
			time: 11,
			argv: ['claude'],
			cwd: '/repo',
			cwdSource: 'report',
		},
	]);
});

test("an owner that is gone, another user's or outside the pane is rejected and loses its records", async () => {
	const {records, tree, saves} = setup();
	await handled(records, set(300, 10));
	tree.get(300)!.uid = 0;
	expect(await handled(records, set(300, 11))).toBe('rejected: owner');
	expect(saves.at(-1)!.records).toStrictEqual([]);
	tree.set(400, {pid: 400, ppid: 1, uid: UID, started: 'a'});
	expect(await handled(records, set(400, 12))).toBe('rejected: owner');
	expect(await handled(records, set(999, 12))).toBe('rejected: owner');
});

test('a report older than the last accepted one for its pid has no effect, whatever its kind', async () => {
	const {records, saves} = setup();
	await handled(records, set(200, 20, ['new']));
	const count = saves.length;
	expect(await handled(records, set(200, 19, ['old']))).toBe('ignored: stale');
	expect(await handled(records, {type: 'clear', pid: 200, time: 19})).toBe(
		'ignored: stale',
	);
	expect(
		await handled(records, {
			type: 'rejected',
			reason: 'cwd',
			pid: 200,
			time: 19,
		}),
	).toBe('ignored: stale');
	expect(saves.length).toBe(count);
	expect(await handled(records, set(200, 20, ['same second']))).toBe(
		'accepted',
	);
});

test("clear and rejection drop the pid's record but keep its time, so an older set cannot return", async () => {
	const {records, saves} = setup();
	await handled(records, set(200, 20));
	expect(await handled(records, {type: 'clear', pid: 200, time: 21})).toBe(
		'cleared',
	);
	expect(saves.at(-1)).toStrictEqual({records: [], times: {200: 21}});
	expect(await handled(records, set(200, 20))).toBe('ignored: stale');
	await handled(records, set(200, 22));
	expect(
		await handled(records, {
			type: 'rejected',
			reason: 'cwd',
			pid: 200,
			time: 23,
		}),
	).toBe('rejected: cwd');
	expect(saves.at(-1)).toStrictEqual({records: [], times: {200: 23}});
});

test('ignored reports and rejections without an owner change nothing', async () => {
	const {records, saves} = setup();
	await handled(records, set(200, 20));
	const count = saves.length;
	expect(await handled(records, {type: 'ignored', reason: 'mac'})).toBe(
		'ignored: mac',
	);
	expect(
		await handled(records, {type: 'rejected', reason: 'pid', time: 30}),
	).toBe('rejected: pid');
	expect(saves.length).toBe(count);
});

test('an owner that exits is dropped after the grace window, a reused pid counts as exited', async () => {
	const {records, tree, timers, saves} = setup();
	await handled(records, set(300, 10));
	await handled(records, set(200, 11));
	tree.delete(300);
	tree.get(200)!.started = 'b';
	records.checkOwners();
	records.checkOwners();
	expect(timers.pending).toBe(2);
	expect(saves.at(-1)!.records).toHaveLength(2);
	timers.fire();
	expect(saves.at(-1)!.records).toStrictEqual([]);
});

test('the owner check, which runs on a timer in every pane, asks for the owners only', async () => {
	const {records, asked} = setup();
	await handled(records, set(300, 10));
	await handled(records, set(200, 11));
	asked.length = 0;
	records.checkOwners();
	expect(asked).toStrictEqual([[300, 200]]);
});

test('a listing that failed says nothing about the owners, so no record is dropped', async () => {
	const {records, tree, timers, saves, setListable} = setup();
	await handled(records, set(300, 10));
	setListable(false);
	records.checkOwners();
	expect(timers.pending).toBe(0);
	setListable(true);
	tree.delete(300);
	records.checkOwners();
	timers.fire();
	expect(saves.at(-1)!.records).toStrictEqual([]);
});

test('a monitor that could not list the processes keeps the stored records until it can check them', () => {
	const stored = (pid: number): ResumeRecord => ({
		pid,
		started: 'a',
		uid: UID,
		depth: 1,
		time: 50,
		argv: [String(pid)],
		cwdSource: 'report',
	});
	const {records, tree, saves, asked, setListable} = setup(
		{records: [stored(200), stored(400), stored(999)], times: {}},
		false,
	);
	// Left over from the pane's last run, and still alive outside it.
	tree.set(400, {pid: 400, ppid: 1, uid: UID, started: 'a'});
	expect(saves).toStrictEqual([]);
	setListable(true);
	records.checkOwners();
	expect(saves.at(-1)!.records.map(record => record.pid)).toStrictEqual([200]);
	// Whether an owner is under the pane shows only in the full listing.
	expect(asked.at(-1)).toBeUndefined();
	records.checkOwners();
	expect(asked.at(-1)).toStrictEqual([200]);
});

test('a report whose owner could not be looked up is not kept, nor is the record it replaces', async () => {
	const {records, saves, setListable} = setup();
	await handled(records, set(300, 10, ['old']));
	setListable(false);
	expect(await handled(records, set(300, 11, ['new']))).toBe(
		'rejected: no process listing',
	);
	expect(saves.at(-1)!.records).toStrictEqual([]);
});

test('stopping cancels pending drops so the records outlive a dead server', async () => {
	const {records, tree, timers, saves} = setup();
	await handled(records, set(300, 10));
	tree.delete(300);
	records.checkOwners();
	records.stop();
	expect(timers.pending).toBe(0);
	expect(saves.at(-1)!.records).toHaveLength(1);
});

test("a monitor keeps the stored records of owners still under its pane, and drops the last run's", async () => {
	const gone: ResumeRecord = {
		pid: 999,
		started: 'a',
		uid: UID,
		depth: 1,
		time: 49,
		argv: ['old'],
		cwdSource: 'report',
	};
	const stored: ResumeRecord = {
		pid: 200,
		started: 'a',
		uid: UID,
		depth: 1,
		time: 50,
		argv: ['claude'],
		cwdSource: 'report',
		cwd: '/repo',
	};
	const {records, saves} = setup({
		records: [gone, stored],
		times: {200: 50, 300: 40},
	});
	expect(saves).toStrictEqual([{records: [stored], times: {200: 50, 300: 40}}]);
	expect(await handled(records, set(300, 39))).toBe('ignored: stale');
	await handled(records, set(300, 41));
	expect(saves.at(-1)!.records.map(record => record.pid)).toStrictEqual([
		200, 300,
	]);
});

test("the restore picks this user's shallowest record, the latest on a tie", () => {
	const record = (
		pid: number,
		depth: number,
		time: number,
		uid = UID,
	): ResumeRecord => ({
		pid,
		started: 'a',
		uid,
		depth,
		time,
		argv: [String(pid)],
		cwdSource: 'report',
	});
	expect(
		chooseResumeRecord([record(1, 2, 9), record(2, 1, 1), record(3, 1, 5)], UID)
			?.pid,
	).toBe(3);
	expect(
		chooseResumeRecord([record(1, 0, 9, 0), record(2, 3, 1)], UID)?.pid,
	).toBe(2);
	expect(chooseResumeRecord([record(1, 0, 9, 0)], UID)).toBeUndefined();
});

test("the owner's directory is left out when it holds a control character", async () => {
	const {records, saves, cwds} = setup();
	cwds.set(300, '/work/x\n/usr/bin/touch');
	expect(await handled(records, set(300, 10))).toBe('accepted');
	expect(saves.at(-1)!.records[0]).not.toHaveProperty('cwd');
	expect(saves.at(-1)!.records[0]!.cwdSource).toBe('process');
});

test('a later report from a pid wins over one still waiting for its directory', async () => {
	const {records, saves, cwds, holdLookups} = setup();
	cwds.set(300, '/work');
	const release = holdLookups();
	expect(records.handle(set(300, 10))).toBe('accepted');
	expect(records.handle({type: 'clear', pid: 300, time: 11})).toBe('cleared');
	release();
	await Bun.sleep(0);
	expect(saves.at(-1)).toStrictEqual({records: [], times: {300: 11}});
	expect(saves.some(state => state.records.length > 0)).toBe(false);
});

test('a report waiting for its directory when the monitor stops is still recorded', async () => {
	const {records, saves, cwds, holdLookups} = setup();
	cwds.set(300, '/work');
	const release = holdLookups();
	records.handle(set(300, 10));
	records.stop();
	release();
	await Bun.sleep(0);
	expect(saves.at(-1)!.records.map(record => record.cwd)).toStrictEqual([
		'/work',
	]);
});
