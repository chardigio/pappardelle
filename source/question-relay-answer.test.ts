import {readFileSync} from 'node:fs';
import {expect, test} from 'bun:test';
import {keyName} from './agent-keys.ts';
import {memoryRelays} from '../test/helpers/memory-relays.ts';
import {questionScreen, reportOf} from '../test/helpers/relay-screens.ts';
import {idowIdentities, testState} from '../test/helpers/state.ts';
import {superviseDeps} from '../test/helpers/supervise-deps.ts';
import {claudePrompts} from './claude-prompts.ts';
import {
	relayedPrompt,
	relayHeader,
	type QuestionRelay,
} from './question-relays.ts';
import {readStations} from './space-parents-sqlite.ts';
import type {Caller} from './station.ts';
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
		key: 'STA-1',
		group: 'r0',
		header: '1',
		relayer: 'main',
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
) {
	let shown = 0;
	const transcriptText =
		transcript ??
		JSON.stringify({
			timestamp: '2099-01-01T00:00:00.000Z',
			toolUseResult: {
				questions: [],
				answers: {'Which toppings do you want?': 'Olives'},
			},
		});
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
		relays: () => relays,
		spawnRelayWatch: group => spawned.push(group),
		prompts: async () =>
			claudePrompts({
				statusKey: 'STA-1',
				calls: {list: async () => []},
				transcript: async () => transcriptText,
			}),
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

test('relaying a dialog its agent recorded keeps the call it shows and the question on screen', async () => {
	const fixtures = 'test/fixtures/agent-screens';
	const space = harness(
		[readFileSync(`${fixtures}/claude-341-ask-tab2.txt`, 'utf8')],
		memoryRelays(),
		readFileSync(`${fixtures}/claude-341-ask-multi.transcript.jsonl`, 'utf8'),
	);
	expect(await space.run('relay', 'STA-1')).toBe(0);
	expect(space.relays.get('STA-1')).toMatchObject({
		fingerprint: JSON.stringify(['call', 'toolu_014nezg6k5qCSqMLQFxtxGfC']),
		question: 'Effort level for /code-review on this ~100-line change?',
	});
});

test('relaying a multi-question dialog from its review step keeps a question the chef will answer', async () => {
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
	// A question the chef's answer will name, not the summary of answers.
	expect(space.relays.get('STA-1')!.question).toContain(
		'Which reviewers should run?',
	);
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

const IDLE = '● Done\n\n❯ ';
const ASKED = 'Which toppings do you want?';
const MAIN: Caller = {kind: 'space', key: 'main'};
const EPIC: Caller = {kind: 'space', key: 'EPIC-7'};

/** The dialog a relayer's agent asks the chef for the space it relayed. */
const mirror = (key: string, question: string) =>
	questionScreen({
		tabs: [relayHeader(key)],
		question: `${key} asks: ${question}`,
		options: ['Cheese', 'Olives'],
	});

const dismissed = (ending: string) =>
	`[from pappardelle] ${ending}. Your question was dismissed; don't answer it again`;

/**
 * A repo whose open spaces each show their screen, with `links` recorded from
 * child to parent, over the real registry, links and relays. Each verb runs
 * as the caller given, and a group's watcher as the space that relayed it. A
 * key pressed outside its space's answer lock is recorded as such.
 */
async function station(
	initial: Record<string, string>,
	links: Record<string, string>,
) {
	const screens = {...initial};
	const {daos} = await testState({
		spaces: Object.keys(screens).filter(key => key !== 'main'),
	});
	for (const [key, parent] of Object.entries(links))
		await daos.spaceParents.record({
			key,
			parent,
			kind: 'space',
			baseBranch: parent,
		});
	const pressed: string[][] = [];
	const notes: string[][] = [];
	const locked = new Set<string>();
	let groups = 0;
	let clock = new Date(2026, 10, 9, 12, 0).getTime();
	const runner: OuterTmuxRunner = args => {
		if (args[0] === 'list-sessions') {
			return {
				status: 0,
				stdout: Object.keys(screens)
					.map(key => `agent-repo-${key}\n`)
					.join(''),
			};
		}

		if (args[0] === 'capture-pane') {
			const key = /^=agent-repo-(.*):$/.exec(args.at(-1)!)?.[1] ?? '';
			const screen = screens[key];
			return screen === undefined
				? {status: 1, stdout: ''}
				: {status: 0, stdout: screen};
		}

		return {status: 1, stdout: ''};
	};

	const {deps, err} = superviseDeps({
		identities: idowIdentities('repo', () => Object.keys(screens)),
		runner,
		readSnapshot: async () => null,
		now: () => new Date(clock),
		async sleep(ms) {
			clock += ms;
		},
		async waitForStatusChange(ms) {
			clock += ms;
		},
		async withAnswerLock(key, task) {
			locked.add(key);
			try {
				return await task();
			} finally {
				locked.delete(key);
			}
		},
		async sendKeys(key, keys) {
			pressed.push([
				locked.has(key) ? key : `${key}, outside its answer lock`,
				...keys.map(name => keyName(name)),
			]);
			// The agent takes the key: its prompt is gone.
			screens[key] = IDLE;
			return 'sent';
		},
		async send(key, text) {
			notes.push([key, text]);
			return 'sent';
		},
		relays: () => daos.questionRelays,
		newRelayGroup: () => `r${++groups}`,
		spawnRelayWatch() {},
		stations: () => readStations(daos),
	});
	const run = async (caller: Caller, ...argv: string[]) =>
		runSuperviseCommand(argv, {...deps, caller});
	return {
		screens,
		pressed,
		notes,
		err,
		relays: daos.questionRelays,
		async opens(key: string, screen: string) {
			await daos.registry.add(key);
			screens[key] = screen;
		},
		run,
		/** The detached watcher of `group`, started by `relayer`'s relay. */
		watch: async (relayer: Caller, group: string) =>
			run(relayer, 'relay', '--watch', group),
	};
}

/**
 * KID-8 asks; its parent EPIC-7 relays it (r1) and asks in its own dialog;
 * main relays EPIC-7 (r2) and asks the chef.
 */
async function chain() {
	const s = await station(
		{main: IDLE, 'EPIC-7': IDLE, 'KID-8': toppings},
		{'KID-8': 'EPIC-7'},
	);
	expect(await s.run(EPIC, 'relay', 'KID-8')).toBe(0);
	s.screens['EPIC-7'] = mirror('KID-8', ASKED);
	expect(await s.run(MAIN, 'relay', 'EPIC-7')).toBe(0);
	s.screens['main'] = mirror('EPIC-7', `KID-8 asks: ${ASKED}`);
	return s;
}

test("a child's prompt the chef answered in the child dismisses the parent's dialog, then main's, each told by its own watcher", async () => {
	const s = await chain();
	s.screens['KID-8'] = IDLE;
	await s.watch(EPIC, 'r1');
	expect(s.pressed).toStrictEqual([['EPIC-7', 'Escape']]);
	expect(s.notes).toStrictEqual([
		['EPIC-7', dismissed("KID-8's prompt ended in the space")],
	]);

	await s.watch(MAIN, 'r2');
	expect(s.pressed).toStrictEqual([
		['EPIC-7', 'Escape'],
		['main', 'Escape'],
	]);
	expect(s.notes.at(-1)).toStrictEqual([
		'main',
		dismissed("EPIC-7's prompt ended in the space"),
	]);
	expect(s.relays.list()).toStrictEqual([]);
});

test("a child answered in its own space refuses its parent's later answer, and the parent's dialog answered there refuses main's", async () => {
	const s = await chain();
	s.screens['KID-8'] = IDLE;
	// The chef also picks in the parent's dialog before its watcher got to it.
	s.screens['EPIC-7'] = IDLE;
	expect(await s.run(EPIC, 'answer', 'KID-8', '--option', '1')).toBe(1);
	expect(s.err.at(-1)).toBe(
		"The prompt you relayed from KID-8's prompt ended in the space; nothing was pressed. Drop that relay",
	);
	s.screens['main'] = IDLE;
	expect(await s.run(MAIN, 'answer', 'EPIC-7', '--option', '1')).toBe(1);
	expect(s.err.at(-1)).toBe(
		"The prompt you relayed from EPIC-7's prompt ended in the space; nothing was pressed. Drop that relay",
	);

	// Each relayer was told by its refusal: its watcher adds no note or key.
	await s.watch(EPIC, 'r1');
	await s.watch(MAIN, 'r2');
	expect(s.pressed).toStrictEqual([]);
	expect(s.notes).toStrictEqual([]);
});

test("the chef's answer in main's dialog goes down the chain, one press in each space", async () => {
	const s = await chain();
	s.screens['main'] = IDLE;
	expect(await s.run(MAIN, 'answer', 'EPIC-7', '--option', '1')).toBe(0);
	expect(await s.run(EPIC, 'answer', 'KID-8', '--option', '1')).toBe(0);
	await s.watch(EPIC, 'r1');
	await s.watch(MAIN, 'r2');
	expect(s.pressed).toStrictEqual([
		['EPIC-7', '1'],
		['KID-8', '1'],
	]);
	expect(s.notes).toStrictEqual([]);
});

/**
 * KID-8 asks while its parent EPIC-7 is closed; main relays it (r1) and asks
 * the chef; then EPIC-7 reopens and supervises KID-8 again.
 */
async function orphaned() {
	const s = await station({main: IDLE, 'KID-8': toppings}, {'KID-8': 'EPIC-7'});
	expect(await s.run(MAIN, 'relay', 'KID-8')).toBe(0);
	s.screens['main'] = mirror('KID-8', ASKED);
	await s.opens('EPIC-7', IDLE);
	return s;
}

test("a relay main recorded while the child's parent was closed stays main's once the parent reopens", async () => {
	const answered = await orphaned();
	answered.screens['main'] = IDLE;
	expect(await answered.run(MAIN, 'answer', 'KID-8', '--option', '1')).toBe(0);
	expect(answered.pressed).toStrictEqual([['KID-8', '1']]);

	// Answered in the child instead: the dialog to dismiss is main's, not one
	// of the parent that now supervises the child.
	const dismissedInMain = await orphaned();
	dismissedInMain.screens['KID-8'] = IDLE;
	await dismissedInMain.watch(MAIN, 'r1');
	expect(dismissedInMain.pressed).toStrictEqual([['main', 'Escape']]);
	expect(dismissedInMain.notes).toStrictEqual([
		['main', dismissed("KID-8's prompt ended in the space")],
	]);
});

test("the reopened parent's answer to a child main relayed leaves the relay to main's watcher, which dismisses main's dialog", async () => {
	const s = await orphaned();
	expect(await s.run(EPIC, 'answer', 'KID-8', '--option', '1')).toBe(0);
	expect(s.relays.get('KID-8')?.state).toStrictEqual({kind: 'open'});
	await s.watch(MAIN, 'r1');
	expect(s.pressed).toStrictEqual([
		['KID-8', '1'],
		['main', 'Escape'],
	]);
	expect(s.notes).toStrictEqual([
		['main', dismissed("KID-8's prompt ended in the space")],
	]);
});

test("main's answer to a relay that ended after the reopened parent answered says the prompt closed, once", async () => {
	const s = await orphaned();
	expect(await s.run(EPIC, 'answer', 'KID-8', '--option', '1')).toBe(0);
	// Main's watcher saw the prompt end in KID-8; its note hasn't reached main.
	await s.relays.transition(s.relays.get('KID-8')!, {
		kind: 'resolved',
		outcome: 'closed',
		told: false,
	});
	expect(await s.run(MAIN, 'answer', 'KID-8', '--option', '1')).toBe(1);
	expect(s.err.at(-1)).toBe(
		"The prompt you relayed from KID-8's prompt ended in the space; nothing was pressed. Drop that relay",
	);
	expect(s.relays.get('KID-8')?.state).toStrictEqual({
		kind: 'resolved',
		outcome: 'closed',
		told: true,
	});
	// Told once: KID-8's prompts are its parent's again.
	expect(await s.run(MAIN, 'answer', 'KID-8', '--option', '1')).toBe(3);
});
