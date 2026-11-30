import {Buffer} from 'node:buffer';
import {test, expect} from 'bun:test';
import {
	TerminalStatusParser,
	type ProgramReport,
	type ProgramStatusInfo,
} from './program-status.ts';
import {spaceStatusReports, StatusReporter} from './status-report.ts';
import type {StatusNotificationsMode} from './status-notifications.ts';
import type {SpaceData} from './types.ts';

function space(
	name: string,
	programStatus?: ProgramStatusInfo,
	extra: Partial<SpaceData> = {},
): SpaceData {
	return {name, worktreePath: null, programStatus, ...extra};
}

const label = (row: SpaceData) =>
	row.name === 'main' ? '⌂ pappardelle' : row.name;
const reports = (
	rows: SpaceData[],
	unread: string[] = [],
	scope: StatusNotificationsMode = 'all',
) => spaceStatusReports(rows, new Set(unread), label, scope);
// Child ids lead with the space's rail position, such as 01.A.
const stateOf = (list: ProgramReport[], key: string) =>
	list.find(report => report.id.endsWith(`.${key}`))?.state;

test('unread reports done, and a native done that has been seen reports idle', () => {
	const list = reports(
		[space('A', {status: 'idle'}), space('B', {status: 'done'})],
		['A'],
	);
	expect(stateOf(list, 'A')).toBe('done');
	expect(stateOf(list, 'B')).toBe('idle');
});

test('an unread space stays done while its status is unknown', () => {
	expect(stateOf(reports([space('A', {status: 'unknown'})], ['A']), 'A')).toBe(
		'done',
	);
});

test('pending rows, unknown statuses and ids outside the grammar get no record', () => {
	const list = reports([
		space('A', {status: 'unknown'}),
		space('B'),
		space('C', {status: 'working'}, {isPending: true}),
		space('has space', {status: 'working'}),
	]);
	expect(list).toStrictEqual([]);
});

test('a blocked space carries its kind, message and app, titled with its issue', () => {
	const [child] = reports([
		space(
			'STA-1',
			{
				status: 'blocked',
				kind: 'permission',
				message: 'Approve deploy',
				app: 'codex',
				progress: 30,
			},
			{
				trackerIssue: {
					identifier: 'STA-1',
					title: 'Ship it',
					state: {name: 'Open', type: 'started', color: 'gray'},
				},
			},
		),
	]);
	expect(child).toStrictEqual({
		state: 'blocked',
		id: '01.STA-1',
		kind: 'permission',
		progress: 30,
		title: 'STA-1 Ship it',
		message: 'Approve deploy',
	});
});

test('the root record carries the most urgent space, ties going to the higher row', () => {
	const list = reports([
		space('main', {status: 'working', message: 'Reading'}),
		space('A', {status: 'blocked', kind: 'question'}),
		space('B', {status: 'blocked', kind: 'permission'}),
	]);
	expect(list.at(-1)).toStrictEqual({
		state: 'blocked',
		id: '',
		app: 'pappardelle',
		kind: 'question',
		message: 'A: blocked',
	});
	const working = reports([
		space('main', {status: 'working', message: 'Reading'}),
	]);
	expect(working.at(-1)?.message).toBe('⌂ pappardelle: Reading');
	expect(working[0]?.title).toBe('⌂ pappardelle');
});

test('children carry no app, so the terminal shows the root app whichever agent reported', () => {
	const list = reports([
		space('A', {status: 'working', app: 'claude-code'}),
		space('B', {status: 'idle', app: 'codex'}),
	]);
	expect(list.slice(0, -1).map(report => report.app)).toStrictEqual([
		undefined,
		undefined,
	]);
	expect(list.at(-1)?.app).toBe('pappardelle');
});

test('under the sous_chef scope only the main space reports states the terminal rings for', () => {
	const rows = [
		space('main', {status: 'idle'}, {isMainWorktree: true}),
		space('A', {
			status: 'blocked',
			kind: 'permission',
			message: 'Approve rm build/',
			progress: 40,
		}),
		space('B', {status: 'idle'}),
		space('C', {status: 'working', message: 'Running tests'}),
	];
	const list = reports(rows, ['main', 'B'], 'sous_chef');
	expect(
		list.map(({id, state, kind, progress, message}) => ({
			id,
			state,
			kind,
			progress,
			message,
		})),
	).toStrictEqual([
		{
			id: '01.A',
			state: 'idle',
			kind: undefined,
			progress: undefined,
			message: 'blocked: Approve rm build/',
		},
		{
			id: '02.B',
			state: 'idle',
			kind: undefined,
			progress: undefined,
			message: 'done',
		},
		{
			id: '03.C',
			state: 'working',
			kind: undefined,
			progress: undefined,
			message: 'Running tests',
		},
		// The root is the sous-chef, not the blocked space, and stands in for its child.
		{
			id: '',
			state: 'done',
			kind: undefined,
			progress: undefined,
			message: '⌂ pappardelle: done',
		},
	]);
});

test("the terminal's sort by id keeps the rail's order", () => {
	const keys = Array.from({length: 12}, (_, index) => `S-${12 - index}`);
	const ids = reports(keys.map(key => space(key, {status: 'idle'})))
		.slice(0, -1)
		.map(report => report.id);
	expect(ids.toSorted()).toStrictEqual(ids);
	expect(ids.map(id => id.slice(id.indexOf('.') + 1))).toStrictEqual(keys);
});

test('a quiet space alone gets no root record, and off reports nothing', () => {
	const rows = [space('A', {status: 'blocked', kind: 'question'})];
	expect(
		reports(rows, [], 'sous_chef').map(report => [report.id, report.state]),
	).toStrictEqual([['01.A', 'idle']]);
	expect(reports(rows, [], 'off')).toStrictEqual([]);
});

function recorder(accept: () => boolean = () => true) {
	const written: ProgramReport[] = [];
	const parser = new TerminalStatusParser(event => {
		if (event.type === 'report') written.push(event.report);
	});
	const reporter = new StatusReporter(sequence => {
		if (!accept()) return false;
		parser.feed(Buffer.from(sequence));
		return true;
	});
	return {written, reporter};
}

const idle = (id: string): ProgramReport => ({state: 'idle', id});
const root: ProgramReport = {state: 'idle', id: '', app: 'pappardelle'};

test('only records that changed are sent, children before the root', () => {
	const {written, reporter} = recorder();
	reporter.update([idle('A'), idle('B'), root]);
	written.length = 0;
	reporter.update([
		idle('A'),
		{state: 'working', id: 'B'},
		{...root, state: 'working'},
	]);
	expect(written.map(report => [report.id, report.state])).toStrictEqual([
		['B', 'working'],
		['', 'working'],
	]);
});

test('a space that went away is cleared, and no spaces clears everything', () => {
	const {written, reporter} = recorder();
	reporter.update([idle('A'), idle('B'), root]);
	written.length = 0;
	reporter.update([idle('A'), root]);
	expect(written).toStrictEqual([{state: 'clear', id: 'B'}]);
	written.length = 0;
	reporter.update([]);
	expect(written).toStrictEqual([{state: 'clear', id: ''}]);
});

test('a report the renderer refused is sent again at the next update', () => {
	let open = true;
	const {written, reporter} = recorder(() => open);
	reporter.update([idle('A'), root]);
	written.length = 0;
	open = false;
	reporter.update([{state: 'working', id: 'A'}, root]);
	open = true;
	reporter.update([{state: 'working', id: 'A'}, root]);
	expect(written).toStrictEqual([{state: 'working', id: 'A'}]);
});

test('resync clears the terminal and sends everything again', () => {
	const {written, reporter} = recorder();
	reporter.update([idle('A'), root]);
	written.length = 0;
	reporter.resync([idle('A'), root]);
	expect(written).toStrictEqual([{state: 'clear', id: ''}, idle('A'), root]);
});

test('nothing is sent after the quit clear, so a late status change cannot bring records back', () => {
	const {written, reporter} = recorder();
	reporter.update([idle('A'), root]);
	expect(reporter.clear()).toBe(true);
	written.length = 0;
	reporter.update([{state: 'working', id: 'A'}, root]);
	reporter.resync([idle('A'), root]);
	expect(written).toStrictEqual([]);
});

test('the first update clears what an earlier TUI left before sending, even when the renderer comes late', () => {
	let open = false;
	const {written, reporter} = recorder(() => open);
	reporter.update([idle('A'), root]);
	open = true;
	reporter.update([idle('A'), root]);
	expect(written).toStrictEqual([{state: 'clear', id: ''}, idle('A'), root]);
});
