import {readFileSync} from 'node:fs';
import path from 'node:path';
import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {questionScreen, reportOf} from '../test/helpers/relay-screens.ts';
import {openBareStateDb} from '../test/helpers/state-db.ts';
import {storeTest} from '../test/helpers/store-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {SqliteQuestionRelayDao} from './question-relays-sqlite.ts';
import {closeStateDb} from './state-db.ts';
import {
	answerInTranscript,
	isOpenRelay,
	relayDialog,
	relayedPrompt,
	relayHeader,
	relayStatus,
	type QuestionRelay,
} from './question-relays.ts';

const fixture = (name: string) =>
	readFileSync(`test/fixtures/agent-screens/${name}.txt`, 'utf8');

const toppings = {
	tabs: ['Toppings'],
	question: 'Which toppings do you want?',
	options: ['Cheese', 'Olives'],
};

function relayOf(
	key: string,
	screen: string,
	fields: Partial<QuestionRelay> = {},
): QuestionRelay {
	const prompt = relayedPrompt(reportOf(key, screen));
	if (!prompt) throw new Error(`${key} shows nothing to relay`);
	return {
		...prompt,
		key,
		group: 'r1',
		header: relayHeader(key),
		relayer: 'main',
		state: {kind: 'open'},
		createdAt: '2026-12-02T12:00:00.000Z',
		dialogEndedAt: null,
		...fields,
	};
}

test('a space is headed by its short number', () => {
	expect(relayHeader('STA-696')).toBe('696');
	expect(relayHeader('pappardelle-dq9')).toBe('dq9');
});

test('a relayed question still shows while the chef moves through it, and is gone once answered', () => {
	const relay = relayOf('STA-1', questionScreen(toppings));
	const moved = reportOf('STA-1', questionScreen({...toppings, cursor: 2}));
	expect(relayStatus(relay, moved)).toBe('shows');
	const next = reportOf(
		'STA-1',
		questionScreen({...toppings, question: 'And the crust?'}),
	);
	expect(relayStatus(relay, next)).toBe('gone');
	expect(relayStatus(relay, reportOf('STA-1', '● Done\n\n❯ '))).toBe('gone');
	expect(relayStatus(relay, reportOf('STA-1', '', 'no_session'))).toBe(
		'exited',
	);
});

test('a dialog of several questions still shows on any of its tabs', () => {
	const relay = relayOf('STA-1', fixture('claude-question-two'));
	expect(
		relayStatus(relay, reportOf('STA-1', fixture('claude-question-two-right'))),
	).toBe('shows');
});

test('a blocked space whose prompt did not parse is unknown, not gone', () => {
	const relay = relayOf('STA-1', fixture('claude-permission-bash'));
	expect(relayStatus(relay, reportOf('STA-1', 'redrawing', 'permission'))).toBe(
		'unknown',
	);
	expect(
		relayStatus(relay, reportOf('STA-1', fixture('claude-permission-bash'))),
	).toBe('shows');
});

test('a prompt reads the same in a narrower pane', () => {
	const at = (name: string) => relayedPrompt(reportOf('STA-1', fixture(name)));
	// Claude wraps a tip into the description, and a long label into the row
	// under it, at narrow widths.
	expect(at('claude-permission-tip-40')?.fingerprint).toBe(
		at('claude-permission-tip-120')!.fingerprint,
	);
	expect(at('claude-question-long-label-35')?.fingerprint).toBe(
		at('claude-question-long-label-120')!.fingerprint,
	);
});

test('a permission prompt cut off at its top cannot be relayed', () => {
	expect(
		relayedPrompt(reportOf('STA-1', fixture('claude-permission-cut-off'))),
	).toBe(null);
});

test("main's dialog of several questions is the relay's when its tabs are the group's headers", () => {
	const relays = [
		relayOf('STA-696', questionScreen(toppings)),
		relayOf('STA-699', questionScreen(toppings)),
	];
	const dialog = (tabs: string[], extra: Record<string, unknown> = {}) =>
		relayDialog(
			relays,
			reportOf(
				'main',
				questionScreen({
					tabs,
					question: '696, pizza: Which toppings do you want?',
					options: ['Cheese', 'Olives'],
					...extra,
				}),
			),
		);
	expect(dialog(['696', '699'])).toBe('match');
	expect(dialog(['699', '696'])).toBe('match');
	// Another question asked alongside them: not the relay's dialog.
	expect(dialog(['696', '699', 'Deploy'])).toBe('none');
	expect(dialog(['696'])).toBe('none');
	// 696 asked two questions, each relayed under its header.
	expect(dialog(['696', '696', '699'])).toBe('match');
	expect(dialog(['696', '699'], {cursor: 3, text: 'mushr'})).toBe('typing');
});

test("main's single question is the relay's when it carries the space's question and options", () => {
	const relays = [relayOf('STA-696', questionScreen(toppings))];
	const main = (question: string, options = ['Cheese', 'Olives']) =>
		relayDialog(
			relays,
			reportOf('main', questionScreen({tabs: ['696'], question, options})),
		);
	expect(main('696, pizza: Which toppings do you want?')).toBe('match');
	expect(main('696, pizza: Which crust do you want?')).toBe('none');
	expect(relayDialog(relays, reportOf('main', '❯ '))).toBe('none');
});

test("the chef's answer is read from the transcript entry after the relay that holds its question", () => {
	const relay = {
		question: 'Which toppings do you want?',
		createdAt: '2026-12-02T12:00:00.000Z',
	};
	const entry = (timestamp: string, answers: Record<string, string>) =>
		JSON.stringify({timestamp, toolUseResult: {questions: [], answers}});
	const jsonl = [
		entry('2026-12-02T11:00:00.000Z', {
			'Which toppings do you want?': 'Olives',
		}),
		entry('2026-12-02T12:05:00.000Z', {'Which crust?': 'Thin'}),
		entry('2026-12-02T12:06:00.000Z', {
			'Which toppings do you want?': 'Cheese',
		}),
	].join('\n');
	expect(answerInTranscript(jsonl, relay)).toBe('Cheese');
	expect(answerInTranscript(jsonl.split('\n')[0]!, relay)).toBe(null);
	expect(
		answerInTranscript(
			entry('2026-12-02T12:06:00.000Z', {
				'Which toppings do you want?': 'Cheese',
				'Which crust?': 'Thin',
			}),
			relay,
		),
	).toBe('"Which toppings do you want?"="Cheese", "Which crust?"="Thin"');
});

storeTest(
	'question relays are kept per space and dropped by group',
	async state => {
		const store = state.daos.questionRelays;
		const relay = relayOf('STA-1', questionScreen(toppings));
		await store.save([
			relay,
			{
				...relay,
				key: 'STA-2',
				header: '2',
				state: {kind: 'answering', since: '2026-12-02T12:01:00.000Z'},
			},
			{
				...relay,
				key: 'STA-3',
				header: '3',
				group: 'r2',
				state: {kind: 'resolved', outcome: 'closed', told: true},
			},
		]);
		expect(store.get('STA-3')?.state).toStrictEqual({
			kind: 'resolved',
			outcome: 'closed',
			told: true,
		});
		expect(store.group('r1').map(row => row.key)).toStrictEqual([
			'STA-1',
			'STA-2',
		]);
		await store.save([{...relay, group: 'r2'}]);
		expect(store.group('r2').map(row => row.key)).toStrictEqual([
			'STA-1',
			'STA-3',
		]);
		await store.deleteGroups(['r2']);
		expect(store.list().map(row => row.key)).toStrictEqual(['STA-2']);
		expect(store.get('STA-2')).toStrictEqual({
			...relay,
			key: 'STA-2',
			header: '2',
			state: {kind: 'answering', since: '2026-12-02T12:01:00.000Z'},
		});
	},
);

storeTest('a relay moves only from the state it was read in', async state => {
	const store = state.daos.questionRelays;
	const open = relayOf('STA-1', questionScreen(toppings));
	await store.save([open]);
	const answering = {
		kind: 'answering',
		since: '2026-12-02T12:01:00.000Z',
	} as const;
	expect(await store.transition(open, answering)).toBe(true);
	// The watcher, still holding the open row, is too late.
	expect(
		await store.transition(open, {
			kind: 'resolved',
			outcome: 'closed',
			told: false,
		}),
	).toBe(false);
	await store.markDialogEnded('r1', '2026-12-02T12:02:00.000Z');
	await store.markDialogEnded('r1', '2026-12-02T12:09:00.000Z');
	expect(
		await store.transition({...open, state: answering}, {kind: 'answered'}),
	).toBe(true);
	expect(store.get('STA-1')).toStrictEqual({
		...open,
		state: {kind: 'answered'},
		dialogEndedAt: '2026-12-02T12:02:00.000Z',
	});
	expect(
		await store.transition(
			{...open, group: 'r2', state: {kind: 'answered'}},
			{kind: 'open'},
		),
	).toBe(false);
});

test('a relay is open until it is answered, ends in its space or expires', () => {
	const now = new Date('2026-12-02T12:05:00.000Z');
	const relay = relayOf('STA-1', questionScreen(toppings));
	expect(isOpenRelay(relay, now)).toBe(true);
	expect(
		isOpenRelay(
			{...relay, state: {kind: 'answering', since: '2026-12-02T12:04:59.000Z'}},
			now,
		),
	).toBe(true);
	expect(isOpenRelay({...relay, state: {kind: 'answered'}}, now)).toBe(false);
	expect(
		isOpenRelay(
			{...relay, state: {kind: 'resolved', outcome: 'closed', told: false}},
			now,
		),
	).toBe(false);
	expect(
		isOpenRelay({...relay, createdAt: '2026-12-01T12:00:00.000Z'}, now),
	).toBe(false);
});

storeTest('a relay keeps the space that relayed it', async state => {
	const store = state.daos.questionRelays;
	const relay = relayOf('KID-1', questionScreen(toppings), {
		relayer: 'EPIC-1',
	});
	await store.save([relay]);
	expect(store.get('KID-1')).toStrictEqual(relay);
	expect(store.group('r1')[0]?.relayer).toBe('EPIC-1');
});

test("a relay stored before relays named their relayer is main's", async () => {
	const dbPath = path.join(tempDir('relay-migrate-'), 'state.sqlite');
	const raw = new Database(dbPath, {create: true});
	raw.run(`CREATE TABLE question_relays (
		repo TEXT NOT NULL,
		key TEXT NOT NULL,
		group_id TEXT NOT NULL,
		header TEXT NOT NULL,
		fingerprint TEXT NOT NULL,
		question TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN ('open', 'answering', 'answered', 'resolved')),
		since TEXT,
		outcome TEXT CHECK (outcome IN ('closed', 'exited')),
		told INTEGER CHECK (told IN (0, 1)),
		created_at TEXT NOT NULL,
		dialog_ended_at TEXT,
		PRIMARY KEY (repo, key)
	) STRICT`);
	raw.run(
		`INSERT INTO question_relays
			(repo, key, group_id, header, fingerprint, question, state, created_at)
		VALUES ('repo', 'STA-1', 'r1', '1', 'f', 'Which crust?', 'open', '2026-12-02T12:00:00.000Z')`,
	);
	raw.run('PRAGMA user_version = 17');
	raw.close();

	const stateDb = await openBareStateDb(dbPath);
	teardown(async () => {
		await closeStateDb(dbPath);
	});
	const store = new SqliteQuestionRelayDao(() => stateDb, 'repo');
	expect(store.get('STA-1')?.relayer).toBe('main');
});
