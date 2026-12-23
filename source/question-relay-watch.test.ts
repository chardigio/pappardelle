import {readFileSync} from 'node:fs';
import {expect, test} from 'bun:test';
import type {RelayAnswer} from './agent-prompts.ts';
import type {AgentStateReport} from './agent-state.ts';
import {memoryRelays} from '../test/helpers/memory-relays.ts';
import {
	questionScreen,
	recordedReportOf,
	reportOf,
} from '../test/helpers/relay-screens.ts';
import {
	relayedPrompt,
	relayHeader,
	type QuestionRelay,
} from './question-relays.ts';
import {watchRelayGroup} from './question-relay-watch.ts';
import type {SendOutcome} from './schedule.ts';

const toppings = (key: string) =>
	questionScreen({
		tabs: ['Toppings'],
		question: `Which toppings for ${key}?`,
		options: ['Cheese', 'Olives'],
	});

const idle = (key: string) => reportOf(key, '● Done\n\n❯ ');

function relayOf(key: string): QuestionRelay {
	return {
		...relayedPrompt(reportOf(key, toppings(key)))!,
		key,
		group: 'r1',
		header: relayHeader(key),
		relayer: 'main',
		state: {kind: 'open'},
		createdAt: '2026-12-02T12:00:00.000Z',
		dialogEndedAt: null,
	};
}

/** The relayer's dialog relaying these spaces. */
const mirror = (keys: string[], extra: {cursor?: number; text?: string} = {}) =>
	reportOf(
		'main',
		questionScreen({
			tabs: keys.map(key => relayHeader(key)),
			question: `${relayHeader(keys[0]!)}, pizza: Which toppings for ${keys[0]}?`,
			options: ['Cheese', 'Olives'],
			...extra,
		}),
	);

/**
 * A watcher over scripted screens: `spaces` and `relayer` give what each
 * agent shows at each poll, the last one repeating.
 */
function harness(options: {
	keys: string[];
	spaces: Record<string, Array<AgentStateReport | null>>;
	relayer: Array<AgentStateReport | null>;
	sends?: SendOutcome[];
	answer?: RelayAnswer;
	/** Transcript reads that find no answer yet, before `answer` lands. */
	answerLagReads?: number;
	/** Reads of the relayer that still show the dialog after Escape. */
	closesAfter?: number;
	/** How long each wait lasts, as when status events wake the watcher. */
	wakeMs?: number;
	/** The relays, when not each key's toppings question. */
	relays?: QuestionRelay[];
	/** Runs on every read of the relayer, before it answers. */
	onReadRelayer?: (relays: ReturnType<typeof memoryRelays>) => void;
	/** How many polls find the relayer's answer lock held by another call. */
	busyLocks?: number;
	/** What the relayer shows by the time the watcher holds its lock. */
	underLock?: AgentStateReport;
}) {
	const relays = memoryRelays(
		options.relays ?? options.keys.map(key => relayOf(key)),
	);
	let tick = 0;
	let clock = Date.parse('2026-12-02T12:00:00.000Z');
	const pressed: string[] = [];
	const sent: string[] = [];
	const logged: Array<{action: string}> = [];
	const sends = [...(options.sends ?? ['sent'])];
	let escapedReads: number | null = null;
	let answerReads = 0;
	let busyLocks = options.busyLocks ?? 0;
	let locked = false;
	const at = <T>(list: T[]) => list[Math.min(tick, list.length - 1)]!;
	return {
		relays,
		pressed,
		sent,
		logged,
		answerReads: () => answerReads,
		run: async () =>
			watchRelayGroup({
				group: 'r1',
				relays,
				read: async key => at(options.spaces[key]!),
				async readRelayer() {
					options.onReadRelayer?.(relays);
					if (locked && options.underLock) return options.underLock;
					if (escapedReads === null) return at(options.relayer);
					return escapedReads++ < (options.closesAfter ?? 0)
						? at(options.relayer)
						: idle('main');
				},
				async pressEscapeOnRelayer() {
					pressed.push(locked ? 'Escape' : 'Escape outside the lock');
					escapedReads ??= 0;
					return 'sent';
				},
				async lockRelayer(task) {
					if (busyLocks > 0) {
						busyLocks--;
						return 'busy';
					}

					locked = true;
					try {
						return await task();
					} finally {
						locked = false;
					}
				},
				async sendToRelayer(text) {
					sent.push(text);
					return sends.length > 1 ? sends.shift()! : sends[0]!;
				},
				async answerOf() {
					answerReads++;
					return answerReads > (options.answerLagReads ?? 0)
						? (options.answer ?? {kind: 'unrecorded'})
						: {kind: 'unrecorded'};
				},
				async log(entry) {
					logged.push(entry);
				},
				now: () => new Date(clock),
				async waitForChange(ms) {
					tick++;
					clock += Math.min(ms, options.wakeMs ?? ms);
				},
			}),
	};
}

test('once every relayed question was answered in its space, the dialog is dismissed and the relayer told', async () => {
	const keys = ['STA-696', 'STA-699'];
	const watch = harness({
		keys,
		spaces: {
			'STA-696': [reportOf('STA-696', toppings('STA-696')), idle('STA-696')],
			'STA-699': [
				reportOf('STA-699', toppings('STA-699')),
				reportOf('STA-699', toppings('STA-699')),
				idle('STA-699'),
			],
		},
		relayer: [mirror(keys)],
		answer: {kind: 'answered', text: 'Cheese'},
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual(['Escape']);
	expect(watch.sent).toStrictEqual([
		"[from pappardelle] STA-696 answered in the space: Cheese. STA-699 answered in the space: Cheese. Your question was dismissed; don't answer them again",
	]);
	expect(watch.relays.list()).toStrictEqual([]);
});

test('while one relayed question is still up, nothing is pressed, and the endings are kept for space_answer', async () => {
	const keys = ['STA-696', 'STA-699'];
	const watch = harness({
		keys,
		spaces: {
			'STA-696': [idle('STA-696')],
			'STA-699': [reportOf('STA-699', toppings('STA-699'))],
		},
		// The chef answers the relayer's dialog after a while.
		relayer: [...Array.from({length: 5}, () => mirror(keys)), idle('main')],
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual([]);
	expect(watch.sent).toStrictEqual([]);
	const [first, second] = watch.relays.list();
	expect(first?.state).toStrictEqual({
		kind: 'resolved',
		outcome: 'closed',
		told: false,
	});
	expect(first?.dialogEndedAt).not.toBe(null);
	expect(second?.state).toStrictEqual({kind: 'open'});
});

test('a single read without the prompt, or one the backend could not make, resolves nothing', async () => {
	const keys = ['STA-696'];
	const shows = reportOf('STA-696', toppings('STA-696'));
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696'), shows, null, shows]},
		relayer: [
			mirror(keys),
			mirror(keys),
			mirror(keys),
			mirror(keys),
			idle('main'),
		],
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual([]);
	expect(watch.relays.get('STA-696')?.state).toStrictEqual({kind: 'open'});
});

test('a dialog that is not the relay is never dismissed', async () => {
	const keys = ['STA-696'];
	const other = reportOf(
		'main',
		questionScreen({
			tabs: ['Deploy'],
			question: 'Ship it?',
			options: ['Yes', 'No'],
		}),
	);
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [other],
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual([]);
});

test("the chef typing an answer in the relayer's dialog is left alone until done", async () => {
	const keys = ['STA-696'];
	const typing = mirror(keys, {cursor: 3, text: 'mushr'});
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [typing, typing, typing, mirror(keys)],
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual(['Escape']);
});

test('a dialog that closes slowly after Escape still gets the note', async () => {
	const keys = ['STA-696'];
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [mirror(keys)],
		closesAfter: 40,
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual(['Escape']);
	expect(watch.sent).toStrictEqual([
		"[from pappardelle] STA-696's prompt ended in the space. Your question was dismissed; don't answer it again",
	]);
	expect(watch.relays.list()).toStrictEqual([]);
});

test('a dialog missing from reads that come close together is not taken as closed', async () => {
	const keys = ['STA-696'];
	const shows = reportOf('STA-696', toppings('STA-696'));
	const watch = harness({
		keys,
		spaces: {'STA-696': [shows, shows, shows, idle('STA-696')]},
		// One redraw spans two early wakes.
		relayer: [mirror(keys), idle('main'), idle('main'), mirror(keys)],
		wakeMs: 500,
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual(['Escape']);
});

test('the note is sent again until it goes in, and kept for space_answer when it never does', async () => {
	const keys = ['STA-696'];
	const retried = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [mirror(keys)],
		sends: ['busy', 'draft', 'draft', 'draft', 'sent'],
	});
	await retried.run();
	expect(retried.sent).toHaveLength(5);
	expect(retried.logged.filter(entry => entry.action === 'send')).toHaveLength(
		3,
	);
	expect(retried.relays.list()).toStrictEqual([]);

	for (const outcome of ['unsubmitted', 'unconfirmed'] as const) {
		const refused = harness({
			keys,
			spaces: {'STA-696': [idle('STA-696')]},
			relayer: [mirror(keys)],
			sends: [outcome],
		});
		await refused.run();
		expect(refused.sent).toHaveLength(1);
		expect(refused.relays.get('STA-696')?.state.kind).toBe('resolved');
		expect(refused.relays.get('STA-696')?.dialogEndedAt).not.toBe(null);
	}
});

test('a relay the relayer answered keeps the dialog up: the chef answered it there', async () => {
	const keys = ['STA-696', 'STA-699'];
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')], 'STA-699': [idle('STA-699')]},
		relayer: [...Array.from({length: 4}, () => mirror(keys)), idle('main')],
	});
	await watch.relays.save([{...relayOf('STA-699'), state: {kind: 'answered'}}]);
	await watch.run();
	expect(watch.pressed).toStrictEqual([]);
});

test('a dialog that never shows up ends the watch', async () => {
	const watch = harness({
		keys: ['STA-696'],
		spaces: {'STA-696': [reportOf('STA-696', toppings('STA-696'))]},
		relayer: [idle('main')],
	});
	await watch.run();
	expect(watch.relays.list()).toStrictEqual([]);
});

const fixture = (name: string) =>
	readFileSync(`test/fixtures/agent-screens/${name}.txt`, 'utf8');

test('a relayed question the sous-chef reworded is dismissed once the next question replaces it in the space', async () => {
	const keys = ['STA-696'];
	const next = reportOf(
		'STA-696',
		questionScreen({
			tabs: ['Crust'],
			question: 'And the crust?',
			options: ['Thin', 'Thick'],
		}),
	);
	const reworded = reportOf(
		'main',
		questionScreen({
			tabs: ['696'],
			question: '696, pizza: cheese, olives or both?',
			options: ['Cheese', 'Olives'],
		}),
	);
	const watch = harness({
		keys,
		spaces: {'STA-696': [reportOf('STA-696', toppings('STA-696')), next]},
		relayer: [reworded],
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual(['Escape']);
	expect(watch.sent).toStrictEqual([
		"[from pappardelle] STA-696's prompt ended in the space. Your question was dismissed; don't answer it again",
	]);
});

test('a watcher whose relay a newer relay replaced while it read the relayer presses nothing', async () => {
	const keys = ['STA-696'];
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [mirror(keys)],
		onReadRelayer(relays) {
			const row = relays.get('STA-696');
			// The sous-chef relays 696's next question under the same header.
			if (row?.group === 'r1' && row.state.kind === 'resolved')
				void relays.save([{...relayOf('STA-696'), group: 'r2'}]);
		},
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual([]);
	expect(watch.sent).toStrictEqual([]);
	expect(watch.relays.get('STA-696')?.group).toBe('r2');
});

test('a multi-question relay made on its second tab ends when the space asks other questions under the same headers', async () => {
	const transcript = readFileSync(
		'test/fixtures/agent-screens/claude-341-ask-multi.transcript.jsonl',
		'utf8',
	);
	const [firstCall] = transcript.split('\n');
	const recorded = (name: string, jsonl: string) =>
		recordedReportOf('STA-1', fixture(name), jsonl);
	const relay: QuestionRelay = {
		...relayedPrompt(recorded('claude-341-ask-tab2', firstCall!))!,
		key: 'STA-1',
		group: 'r1',
		header: relayHeader('STA-1'),
		relayer: 'main',
		state: {kind: 'open'},
		createdAt: '2026-12-02T12:00:00.000Z',
		dialogEndedAt: null,
	};
	const watch = harness({
		keys: ['STA-1'],
		relays: [relay],
		spaces: {
			'STA-1': [
				recorded('claude-341-ask-multi', firstCall!),
				recorded('claude-341-ask-multi-other', transcript),
			],
		},
		relayer: [
			reportOf(
				'main',
				questionScreen({
					tabs: ['1'],
					question: '1, reviews: who reviews?',
					options: ['Claude', 'Codex', 'Standards'],
				}),
			),
		],
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual(['Escape']);
});

test("the note names the chef's pick when the space's transcript records it a moment after the dialog closed", async () => {
	const keys = ['STA-696'];
	const watch = harness({
		keys,
		spaces: {
			'STA-696': [reportOf('STA-696', toppings('STA-696')), idle('STA-696')],
		},
		relayer: [mirror(keys)],
		answer: {kind: 'answered', text: 'Cheese'},
		answerLagReads: 3,
	});
	await watch.run();
	expect(watch.sent).toStrictEqual([
		"[from pappardelle] STA-696 answered in the space: Cheese. Your question was dismissed; don't answer it again",
	]);
});

test('the note says the chef declined, without waiting for an answer that never comes', async () => {
	const keys = ['STA-696'];
	const watch = harness({
		keys,
		spaces: {
			'STA-696': [reportOf('STA-696', toppings('STA-696')), idle('STA-696')],
		},
		relayer: [mirror(keys)],
		answer: {kind: 'declined'},
	});
	await watch.run();
	expect(watch.sent).toStrictEqual([
		"[from pappardelle] STA-696 declined in the space. Your question was dismissed; don't answer it again",
	]);
	expect(watch.answerReads()).toBe(1);
});

test("the note doesn't wait for an answer no transcript will hold, as for a permission prompt", async () => {
	const keys = ['STA-696'];
	const watch = harness({
		keys,
		spaces: {
			'STA-696': [reportOf('STA-696', toppings('STA-696')), idle('STA-696')],
		},
		relayer: [mirror(keys)],
		answer: {kind: 'untracked'},
	});
	await watch.run();
	expect(watch.sent).toStrictEqual([
		"[from pappardelle] STA-696's prompt ended in the space. Your question was dismissed; don't answer it again",
	]);
	expect(watch.answerReads()).toBe(1);
});

test("while the relayer's answer lock is held nothing is pressed, and the dismissal is tried again on the next poll", async () => {
	const keys = ['STA-696'];
	const held = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		// The call holding the lock answers the relayer's dialog.
		relayer: [...Array.from({length: 5}, () => mirror(keys)), idle('main')],
		busyLocks: Number.POSITIVE_INFINITY,
	});
	await held.run();
	expect(held.pressed).toStrictEqual([]);
	expect(held.sent).toStrictEqual([]);
	expect(held.relays.get('STA-696')?.state).toStrictEqual({
		kind: 'resolved',
		outcome: 'closed',
		told: false,
	});

	const freed = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [mirror(keys)],
		busyLocks: 2,
	});
	await freed.run();
	expect(freed.pressed).toStrictEqual(['Escape']);
	expect(freed.sent).toHaveLength(1);
});

test("a dialog the relayer's supervisor answered before the watcher got the lock is not pressed", async () => {
	const keys = ['STA-696'];
	const watch = harness({
		keys,
		spaces: {'STA-696': [idle('STA-696')]},
		relayer: [mirror(keys), mirror(keys), idle('main')],
		underLock: idle('main'),
	});
	await watch.run();
	expect(watch.pressed).toStrictEqual([]);
	expect(watch.sent).toStrictEqual([]);
});
