import {readFileSync} from 'node:fs';
import {stripVTControlCharacters} from 'node:util';
import {expect, test} from 'bun:test';
import {questionScreen, reportOf} from '../test/helpers/relay-screens.ts';
import {storeTest} from '../test/helpers/store-test.ts';
import {
	answerInTranscript,
	askedInTranscript,
	askedPrompt,
	pagesOf,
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
		state: {kind: 'open'},
		pages: {},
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

test("main's dialog is the relay's when its tabs are the relays' headers, however the sous-chef words it", () => {
	const relays = [relayOf('STA-696', questionScreen(toppings))];
	const main = (tab: string, question: string) =>
		relayDialog(
			relays,
			reportOf(
				'main',
				questionScreen({tabs: [tab], question, options: ['Cheese', 'Olives']}),
			),
		);
	expect(main('696', '696, pizza: Which toppings do you want?')).toBe('match');
	expect(main('696', '696, pizza: cheese, olives or both on top?')).toBe(
		'match',
	);
	expect(main('Deploy', '696, pizza: Which toppings do you want?')).toBe(
		'none',
	);
	expect(relayDialog(relays, reportOf('main', '❯ '))).toBe('none');
});

test("an agy sous-chef's dialog, which has no tabs, is the relay's when it carries the space's question", () => {
	const relays = [
		relayOf(
			'STA-696',
			questionScreen({...toppings, question: 'Which color do you choose?'}),
		),
	];
	expect(relayDialog(relays, reportOf('main', fixture('agy-question')))).toBe(
		'match',
	);
	const other = [relayOf('STA-696', questionScreen(toppings))];
	expect(relayDialog(other, reportOf('main', fixture('agy-question')))).toBe(
		'none',
	);
});

test('a relayed 2.1.341 question keeps its fingerprint across pane widths', () => {
	const at = (name: string) => relayedPrompt(reportOf('STA-1', fixture(name)))!;
	const narrow = at('claude-341-ask-one-80');
	expect(narrow.fingerprint).toBe(at('claude-341-ask-one-120').fingerprint);
	expect(narrow.question).not.toContain('│');
});

const transcript = readFileSync(
	'test/fixtures/agent-screens/claude-341-ask-multi.transcript.jsonl',
	'utf8',
);

test("a multi-question dialog's call is found in the transcript from any of its tabs", () => {
	const asked = (name: string) =>
		askedInTranscript(transcript, reportOf('STA-1', fixture(name)).question!);
	const first = asked('claude-341-ask-multi')!;
	expect(first.map(question => question.question)).toStrictEqual([
		expect.stringContaining('STE-114 commit'),
		'Effort level for /code-review on this ~100-line change?',
	]);
	expect(asked('claude-341-ask-tab2')).toStrictEqual(first);
	expect(asked('claude-341-ask-multi-other')![0]!.question).toBe(
		'Which reviewers should look at the follow-up docs change?',
	);
	// The review step asks nothing, so it's the last call under its headers:
	// the one still waiting.
	const review = reportOf('STA-1', fixture('claude-341-ask-review')).question!;
	expect(askedInTranscript(transcript.split('\n')[0]!, review)).toStrictEqual(
		first,
	);
	expect(askedInTranscript(transcript, review)![0]!.question).toBe(
		'Which reviewers should look at the follow-up docs change?',
	);
});

test('a multi-question relay reads as gone once the space asks other questions under the same headers, whichever step it was made on', () => {
	const pages = pagesOf(
		askedInTranscript(
			transcript,
			reportOf('STA-1', fixture('claude-341-ask-tab2')).question!,
		)!,
	);
	for (const shown of [
		'claude-341-ask-multi',
		'claude-341-ask-tab2',
		'claude-341-ask-review',
	]) {
		const relay = relayOf('STA-1', fixture(shown), {pages});
		for (const same of [
			'claude-341-ask-multi',
			'claude-341-ask-tab2',
			'claude-341-ask-review',
		])
			expect(relayStatus(relay, reportOf('STA-1', fixture(same)))).toBe(
				'shows',
			);
		expect(
			relayStatus(
				relay,
				reportOf('STA-1', fixture('claude-341-ask-multi-other')),
			),
		).toBe('gone');
	}
});

test('a multi-question relay is told from its replacement on an unstyled capture, which marks no tab', () => {
	const plain = (name: string) =>
		reportOf('STA-1', stripVTControlCharacters(fixture(name)));
	const pages = pagesOf(
		askedInTranscript(transcript, plain('claude-341-ask-tab2').question!)!,
	);
	const relay = relayOf('STA-1', fixture('claude-341-ask-tab2'), {pages});
	for (const same of [
		'claude-341-ask-multi',
		'claude-341-ask-tab2',
		'claude-341-ask-review',
	])
		expect(relayStatus(relay, plain(same))).toBe('shows');
	expect(relayStatus(relay, plain('claude-341-ask-multi-other'))).toBe('gone');
});

test('a multi-question relay still shows when the chef goes back to a tab they answered, which ticks their pick', () => {
	const asked = (['tab0', 'tab1'] as const).map((tab, index) => {
		const {question, options} = reportOf(
			'STA-1',
			fixture(`claude-341-ask-revisit-${tab}-fresh`),
		).question!;
		return {
			header: ['Reviewers', 'Effort'][index]!,
			question,
			options: options.map(({label, description}) => ({label, description})),
		};
	});
	const relay = relayOf('STA-1', fixture('claude-341-ask-revisit-tab0-fresh'), {
		pages: pagesOf(asked),
	});
	for (const revisited of ['tab0', 'tab1'])
		expect(
			relayStatus(
				relay,
				reportOf('STA-1', fixture(`claude-341-ask-revisit-${revisited}`)),
			),
		).toBe('shows');
});

test("a multi-question relay made before the transcript held its call isn't ended by the chef moving between tabs", () => {
	const relay = relayOf('STA-1', fixture('claude-341-ask-multi'));
	expect(relay.pages).toStrictEqual({});
	for (const shown of ['claude-341-ask-tab2', 'claude-341-ask-review'])
		expect(relayStatus(relay, reportOf('STA-1', fixture(shown)))).toBe('shows');
});

test('an AskUserQuestion call that already has its result is not the dialog a space shows', () => {
	const [first] = transcript.split('\n');
	const answered = JSON.stringify({
		timestamp: '2026-12-10T21:22:30.000Z',
		message: {
			content: [
				{
					type: 'tool_result',
					tool_use_id: (
						JSON.parse(first!) as {message: {content: Array<{id: string}>}}
					).message.content.find(part => part.id)!.id,
					content: 'User has answered your questions',
				},
			],
		},
	});
	const shown = reportOf('STA-1', fixture('claude-341-ask-multi')).question!;
	expect(askedInTranscript(first!, shown)).not.toBe(null);
	// Asked again under the same headers, before the new call is written.
	expect(askedInTranscript([first, answered].join('\n'), shown)).toBe(null);
});

test('a relay records the question its pages show, however a narrow pane broke its words', () => {
	const asked = [
		{header: 'Name', question: 'Which name?', options: []},
		{
			header: 'File',
			question: 'Create notes-written-by-the-qa-agent-for-testing.txt?',
			options: [],
		},
	];
	expect(
		askedPrompt(
			{
				fingerprint: '',
				question: 'Create notes-written-by -the-qa-agent-for-testing.txt?',
			},
			asked,
		).question,
	).toBe('Create notes-written-by-the-qa-agent-for-testing.txt?');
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
	expect(answerInTranscript(jsonl, relay)).toStrictEqual({
		kind: 'answered',
		text: 'Cheese',
	});
	const call = JSON.stringify({
		timestamp: '2026-12-02T11:59:00.000Z',
		message: {
			content: [
				{
					type: 'tool_use',
					id: 'toolu_1',
					name: 'AskUserQuestion',
					input: {
						questions: [
							{
								header: 'Toppings',
								question: 'Which toppings do you want?',
								options: [],
							},
						],
					},
				},
			],
		},
	});
	// The call is there, its answer not yet.
	expect(
		answerInTranscript([jsonl.split('\n')[0]!, call].join('\n'), relay),
	).toStrictEqual({kind: 'unrecorded'});
	// No call asks it, as for a permission prompt: no answer will come.
	expect(answerInTranscript(jsonl.split('\n')[0]!, relay)).toStrictEqual({
		kind: 'untracked',
	});
	expect(
		answerInTranscript(
			entry('2026-12-02T12:06:00.000Z', {
				'Which toppings do you want?': 'Cheese',
				'Which crust?': 'Thin',
			}),
			relay,
		),
	).toStrictEqual({
		kind: 'answered',
		text: '"Which toppings do you want?"="Cheese", "Which crust?"="Thin"',
	});
});

test('a relayed question the chef declined reads as declined, not as an answer still to come', () => {
	const relay = {
		question: 'Which toppings do you want?',
		createdAt: '2026-12-02T12:00:00.000Z',
	};
	const call = (id: string, question: string) =>
		JSON.stringify({
			timestamp: '2026-12-02T11:59:00.000Z',
			message: {
				content: [
					{
						type: 'tool_use',
						id,
						name: 'AskUserQuestion',
						input: {questions: [{header: 'Toppings', question, options: []}]},
					},
				],
			},
		});
	const rejected = (id: string) =>
		JSON.stringify({
			timestamp: '2026-12-02T12:01:00.000Z',
			message: {
				content: [
					{
						type: 'tool_result',
						tool_use_id: id,
						is_error: true,
						content: "The user doesn't want to proceed with this tool use.",
					},
				],
			},
			toolUseResult: 'User rejected tool use',
		});
	expect(
		answerInTranscript(
			[
				call('toolu_1', 'Which toppings do you want?'),
				rejected('toolu_1'),
			].join('\n'),
			relay,
		),
	).toStrictEqual({kind: 'declined'});
	// Another question declined says nothing of this one.
	expect(
		answerInTranscript(
			[
				call('toolu_1', 'Which toppings do you want?'),
				call('toolu_2', 'Which crust?'),
				rejected('toolu_2'),
			].join('\n'),
			relay,
		),
	).toStrictEqual({kind: 'unrecorded'});
});

test("the chef's answer to a 2.1.341 question is found in the transcript", () => {
	const relay = relayOf('STA-1', fixture('claude-341-ask-one-80'));
	const jsonl = JSON.stringify({
		timestamp: '2026-12-02T12:01:00.000Z',
		toolUseResult: {
			questions: [],
			answers: {
				'/code-review (important): when `acli jira workitem create` fails for real (bad --type, auth, validation), `find_recent_jira_issue` still adopts any issue you filed in the project in the last 10 minutes with the identical title. Fix it now?':
					'Keep as is',
			},
		},
	});
	expect(answerInTranscript(jsonl, relay)).toStrictEqual({
		kind: 'answered',
		text: 'Keep as is',
	});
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
		await store.deleteRelays(['STA-3']);
		expect(store.group('r2').map(row => row.key)).toStrictEqual(['STA-1']);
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

storeTest("a relay's pages are kept", async state => {
	const store = state.daos.questionRelays;
	const pages = {0: 'first', 1: 'second'};
	await store.save([
		relayOf('STA-1', fixture('claude-341-ask-multi'), {pages}),
	]);
	expect(store.get('STA-1')!.pages).toStrictEqual(pages);
});
