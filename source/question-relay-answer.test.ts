import {readFileSync} from 'node:fs';
import {expect, test} from 'bun:test';
import {keyName} from './agent-keys.ts';
import {memoryRelays} from '../test/helpers/memory-relays.ts';
import {questionScreen, reportOf} from '../test/helpers/relay-screens.ts';
import {superviseDeps} from '../test/helpers/supervise-deps.ts';
import {relayedPrompt, type QuestionRelay} from './question-relays.ts';
import {runSuperviseCommand} from './supervise-command.ts';
import type {OuterTmuxRunner} from './tmux.ts';

const toppings = questionScreen({
	tabs: ['Toppings'],
	question: 'Which toppings do you want?',
	options: ['Cheese', 'Olives'],
});
const crust = questionScreen({
	tabs: ['Crust'],
	question: 'Which crust do you want?',
	options: ['Thin', 'Deep'],
});

function relay(fields: Partial<QuestionRelay> = {}): QuestionRelay {
	return {
		...relayedPrompt(reportOf('STA-1', toppings))!,
		pages: {},
		key: 'STA-1',
		group: 'r0',
		header: '1',
		state: {kind: 'open'},
		createdAt: '2026-11-09T11:59:00.000Z',
		dialogEndedAt: null,
		...fields,
	};
}

/** STA-1 showing `screens[0]`, moving to the next screen on each key pressed. */
function harness(
	screens: string[],
	relays = memoryRelays(),
	transcript?: string,
	/** Reads of the transcript before it holds anything. */
	transcriptLagReads = 0,
) {
	let transcriptReads = 0;
	let shown = 0;
	const pressed: string[] = [];
	const spawned: string[] = [];
	const runner: OuterTmuxRunner = args => {
		if (args[0] === 'list-sessions')
			return {status: 0, stdout: 'agent-repo-STA-1\n'};
		if (args[0] === 'capture-pane')
			return {status: 0, stdout: screens[Math.min(shown, screens.length - 1)]!};
		return {status: 1, stdout: ''};
	};

	const {deps, out, err, logged} = superviseDeps({
		runner,
		readHookState: async () => ({kind: 'none'}),
		relays: () => relays,
		spawnRelayWatch: group => spawned.push(group),
		claudeTranscript: async () =>
			++transcriptReads <= transcriptLagReads
				? ''
				: (transcript ??
					JSON.stringify({
						timestamp: '2099-01-01T00:00:00.000Z',
						toolUseResult: {
							questions: [],
							answers: {'Which toppings do you want?': 'Olives'},
						},
					})),
		async sendKeys(_key, keys) {
			pressed.push(...keys.map(key => keyName(key)));
			shown++;
			return 'sent';
		},
	});
	return {
		relays,
		pressed,
		spawned,
		out,
		err,
		logged,
		run: async (...argv: string[]) => runSuperviseCommand(argv, deps),
	};
}

test('relay records what the space shows, hands out its header and starts the watcher', async () => {
	const space = harness([toppings]);
	expect(await space.run('relay', 'STA-1')).toBe(0);
	expect(space.out.join('\n')).toContain('Relayed STA-1, header 1');
	expect(space.spawned).toStrictEqual(['r1']);
	expect(space.relays.get('STA-1')).toMatchObject({
		group: 'r1',
		header: '1',
		question: 'Which toppings do you want?',
		state: {kind: 'open'},
	});
});

test('relaying a multi-question dialog from its second tab records every tab it asks, from the transcript', async () => {
	const fixtures = 'test/fixtures/agent-screens';
	const space = harness(
		[readFileSync(`${fixtures}/claude-341-ask-tab2.txt`, 'utf8')],
		memoryRelays(),
		readFileSync(`${fixtures}/claude-341-ask-multi.transcript.jsonl`, 'utf8'),
	);
	expect(await space.run('relay', 'STA-1')).toBe(0);
	const {pages} = space.relays.get('STA-1')!;
	expect(Object.keys(pages)).toStrictEqual(['0', '1']);
	expect(pages[0]).toContain('TheSTE-114commit');
});

test('relaying a multi-question dialog waits a moment for its call to reach the transcript', async () => {
	const fixtures = 'test/fixtures/agent-screens';
	const space = harness(
		[readFileSync(`${fixtures}/claude-341-ask-multi.txt`, 'utf8')],
		memoryRelays(),
		readFileSync(`${fixtures}/claude-341-ask-multi.transcript.jsonl`, 'utf8'),
		3,
	);
	expect(await space.run('relay', 'STA-1')).toBe(0);
	expect(Object.keys(space.relays.get('STA-1')!.pages)).toStrictEqual([
		'0',
		'1',
	]);
});

test('relaying a multi-question dialog from its review step records the call it submits, from the transcript', async () => {
	const fixtures = 'test/fixtures/agent-screens';
	const transcript = readFileSync(
		`${fixtures}/claude-341-ask-multi.transcript.jsonl`,
		'utf8',
	).split('\n')[0]!;
	const space = harness(
		[readFileSync(`${fixtures}/claude-341-ask-review.txt`, 'utf8')],
		memoryRelays(),
		transcript,
	);
	expect(await space.run('relay', 'STA-1')).toBe(0);
	const relay = space.relays.get('STA-1')!;
	expect(Object.keys(relay.pages)).toStrictEqual(['0', '1']);
	// A question the chef's answer will name, not the summary of answers.
	expect(relay.question).toContain('Which reviewers should run?');
});

test("relaying a header another space's relay holds drops that relay and keeps its siblings", async () => {
	const space = harness(
		[toppings],
		memoryRelays([
			relay({key: 'STB-1', group: 'r0'}),
			relay({key: 'STB-2', group: 'r0', header: '2'}),
			relay({key: 'STC-7', group: 'r9', header: '7'}),
		]),
	);
	expect(await space.run('relay', 'STA-1')).toBe(0);
	expect(space.relays.list().map(row => [row.key, row.group])).toStrictEqual([
		['STB-2', 'r0'],
		['STC-7', 'r9'],
		['STA-1', 'r1'],
	]);
});

test('relay refuses a space with nothing to relay and records nothing', async () => {
	const space = harness(['● Done\n\n❯ ']);
	expect(await space.run('relay', 'STA-1')).toBe(2);
	expect(space.relays.list()).toStrictEqual([]);
	expect(space.spawned).toStrictEqual([]);
});

test('answering a relayed question the chef answered in the space presses nothing and says so once', async () => {
	const space = harness(
		[crust, '● Done\n\n❯ '],
		memoryRelays([
			relay({state: {kind: 'resolved', outcome: 'closed', told: false}}),
		]),
	);
	expect(await space.run('answer', 'STA-1', '--option', '1')).toBe(1);
	expect(space.pressed).toStrictEqual([]);
	expect(space.err.join('\n')).toBe(
		'The prompt you relayed from STA-1 answered in the space: Olives; nothing was pressed. Drop that relay. STA-1 now shows another prompt: read it with space_state and relay it anew',
	);
	// The next prompt in that space is the sous-chef's to answer.
	expect(await space.run('answer', 'STA-1', '--option', '1')).toBe(0);
	expect(space.pressed).toStrictEqual(['1']);
});

test('answering a relayed space that moved on to another question refuses before the watcher noticed', async () => {
	const space = harness([crust], memoryRelays([relay()]));
	expect(await space.run('answer', 'STA-1', '--option', '2')).toBe(1);
	expect(space.pressed).toStrictEqual([]);
	expect(space.relays.get('STA-1')?.state).toStrictEqual({
		kind: 'resolved',
		outcome: 'closed',
		told: true,
	});
});

test("the sous-chef's answer to a relayed question marks it answered, and one more step to go keeps it open", async () => {
	const answered = harness([toppings, '● Done\n\n❯ '], memoryRelays([relay()]));
	expect(await answered.run('answer', 'STA-1', '--option', '1')).toBe(0);
	expect(answered.relays.get('STA-1')?.state).toStrictEqual({kind: 'answered'});

	// The space's dialog still shows its question, as the next tab of a dialog
	// of several would: the relay stays watched.
	const pending = harness(
		[
			toppings,
			questionScreen({
				tabs: ['Toppings'],
				question: 'Which toppings do you want?',
				options: ['Cheese', 'Olives'],
				cursor: 2,
			}),
		],
		memoryRelays([relay()]),
	);
	await pending.run('answer', 'STA-1', '--option', '1');
	expect(pending.relays.get('STA-1')?.state).toStrictEqual({kind: 'open'});
});

test('a relay older than a watcher lives is no longer guarded', async () => {
	const space = harness(
		[crust, '● Done\n\n❯ '],
		memoryRelays([relay({createdAt: '2026-11-08T23:00:00.000Z'})]),
	);
	expect(await space.run('answer', 'STA-1', '--option', '1')).toBe(0);
});

test('a relay whose sous-chef dialog closed long ago is no longer guarded', async () => {
	const space = harness(
		[crust, '● Done\n\n❯ '],
		memoryRelays([
			relay({
				state: {kind: 'resolved', outcome: 'closed', told: false},
				dialogEndedAt: '2026-11-09T11:00:00.000Z',
			}),
		]),
	);
	expect(await space.run('answer', 'STA-1', '--option', '1')).toBe(0);
});
