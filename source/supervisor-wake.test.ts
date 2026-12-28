import {expect, test} from 'bun:test';
import type {AgentState, AgentStateReport} from './agent-state.ts';
import {reportOf} from '../test/helpers/relay-screens.ts';
import {decodeCursor, encodeCursor, type WatchCursor} from './space-watch.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import {
	parseWatchAck,
	wakeNote,
	wakeSupervisor,
	withoutRestingPartners,
	type WatchAck,
} from './supervisor-wake.ts';
import type {SendOutcome} from './schedule.ts';
import type {ChannelResult} from './space-message.ts';
import type {Stations} from './station.ts';
import type {PidLock} from './tui-marker.ts';

const space = (key: string, state: AgentState): AgentStateReport =>
	reportOf(key, '', state);

const main = (
	state: AgentState,
	composer: string | null = null,
): AgentStateReport => ({...reportOf('main', '', state), composer});

type Tick = Record<string, AgentState>;

const stationsOf = (
	open: readonly string[],
	parents: Record<string, string> = {},
	partners: readonly string[] = [],
): Stations => ({
	open: new Set(open),
	starting: new Set(),
	parents: new Map(
		Object.entries(parents).map(([key, parent]) => [
			key,
			partners.includes(parent)
				? {key, parent, kind: 'partner'}
				: {key, parent, kind: 'space', baseBranch: parent},
		]),
	),
});

const NO_TMUX = {
	kind: 'unavailable',
	what: "the spaces' agents",
	reason: 'tmux not found',
} as const;
const TAKEN: PidLock = {held: true, async release() {}};

/**
 * A wake loop over scripted polls, 2 s apart: `ticks` gives each open
 * space's state at each poll and `mains` the supervisor's, the last one
 * repeating. A space missing from a tick is gone. `acks` arrive while the
 * loop reads that poll.
 */
function harness(options: {
	ticks: Tick[];
	/** The space the loop wakes. Default main. */
	supervisor?: string;
	/** Each child space's parent. */
	parents?: Record<string, string>;
	/** The spaces whose own wake loop runs. */
	locks?: string[];
	/** The poll from which those loops no longer run. */
	locksLostAt?: number;
	mains?: AgentStateReport[];
	sends?: SendOutcome[];
	acks?: Record<number, WatchAck[]>;
	polls?: number;
	since?: WatchCursor;
	/** The polls at which the runtime can't be asked. */
	unreadable?: (poll: number) => boolean;
	/** Each try at the loop lock, the last repeating; none to take when absent. */
	loopLock?: PidLock[];
	/** Each post's outcome, the last repeating; no inbox when absent. */
	posts?: boolean[];
	/** Whether a post the inbox took starts a turn in main. Default true. */
	postsStartTurns?: boolean;
	/** Each Codex queue delivery's result, the last repeating; none when absent. */
	queued?: ChannelResult[];
	/** Keys that name partner agents. */
	partners?: string[];
}) {
	let tick = 0;
	let clock = Date.parse('2026-12-04T12:00:00.000Z');
	const sent: Array<{text: string; force: boolean}> = [];
	const logged: Array<{
		sent: string;
		detail: string;
		via: string;
		reason?: string;
	}> = [];
	const posted: string[] = [];
	const queuedNotes: string[] = [];
	const queued = [...(options.queued ?? [])];
	const posts = [...(options.posts ?? [])];
	let turnStarted = false;
	const sends = [...(options.sends ?? ['sent'])];
	const at = <T>(list: T[]) => list[Math.min(tick, list.length - 1)]!;
	const polls = options.polls ?? options.ticks.length + 3;
	const baselines: string[] = [];
	const acks = new Map(Object.entries(options.acks ?? {}));
	const said: string[] = [];
	const lockTries: number[] = [];
	const loopLock = [...(options.loopLock ?? [])];
	let arrived: WatchAck[] = [];
	return {
		sent,
		posted,
		queuedNotes,
		logged,
		baselines,
		/** What the log was told: `warn: …` and `info: …`. */
		said,
		/** The polls at which the loop tried to take its lock. */
		lockTries,
		run: async () =>
			wakeSupervisor(options.supervisor ?? 'main', {
				stations: () =>
					stationsOf(
						// A partner agent is in no registry.
						Object.keys(at(options.ticks)).filter(
							key => !options.partners?.includes(key),
						),
						options.parents,
						options.partners,
					),
				wakeLoopRuns: async key =>
					(options.locks ?? []).includes(key) &&
					(options.locksLostAt === undefined || tick < options.locksLostAt),
				...(options.loopLock
					? {
							async takeLoopLock() {
								lockTries.push(tick);
								return loopLock.length > 1 ? loopLock.shift()! : loopLock[0]!;
							},
						}
					: {}),
				logger: {
					info: message => said.push(`info: ${message}`),
					warn: message => said.push(`warn: ${message}`),
				},
				async readSpaces(covered, also) {
					if (options.unreadable?.(tick)) return NO_TMUX;
					arrived.push(...(acks.get(String(tick)) ?? []));
					acks.delete(String(tick));
					const shown = at(options.ticks);
					const gone = also.filter(key => !(key in shown));
					return withoutRestingPartners(
						[
							...Object.entries(shown).map(([key, state]) => space(key, state)),
							...gone.map(key => space(key, 'no_session')),
						].filter(report => covered(report.key)),
						async key => options.partners?.includes(key) ?? false,
					);
				},
				async readSupervisor() {
					if (turnStarted) {
						turnStarted = false;
						return main('working');
					}

					return at(options.mains ?? [main('idle')]);
				},
				...(options.posts
					? {
							async postToSupervisor(text: string) {
								posted.push(text);
								const taken = posts.length > 1 ? posts.shift()! : posts[0]!;
								turnStarted = taken && (options.postsStartTurns ?? true);
								return taken;
							},
						}
					: {}),
				...(options.queued
					? {
							async supervisorChannel() {
								return {
									name: 'codex-queue' as const,
									async deliver(text: string) {
										queuedNotes.push(text);
										return queued.length > 1 ? queued.shift()! : queued[0]!;
									},
								};
							},
						}
					: {}),
				async sendToSupervisor(text, {force}) {
					sent.push({text, force});
					return sends.length > 1 ? sends.shift()! : sends[0]!;
				},
				takeAcks() {
					const taken = arrived;
					arrived = [];
					return taken;
				},
				log(entry) {
					logged.push(entry);
				},
				...(options.since ? {since: options.since} : {}),
				reportBaseline(cursor) {
					baselines.push(cursor);
				},
				now: () => new Date(clock),
				async waitForChange(ms) {
					tick++;
					clock += ms;
				},
				running: () => tick < polls,
			}),
	};
}

const cursorIn = (note: string) =>
	decodeCursor(/since "([^"]+)"/.exec(note)![1]!);

test('a space that blocks while the sous-chef is idle wakes it once, with the cursor from before the change', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working', 'STE-60': 'working'},
			{'STE-59': 'question', 'STE-60': 'working'},
		],
	});
	await wake.run();
	expect(wake.sent).toHaveLength(1);
	expect(wake.sent[0]!.text).toStartWith(
		`${FROM_PAPPARDELLE} STE-59 question.`,
	);
	expect(wake.sent[0]!.text).toContain('with keys ["STE-59"]');
	expect(cursorIn(wake.sent[0]!.text)).toEqual({'STE-59': 'working'});
	expect(wake.logged).toEqual([
		{sent: wake.sent[0]!.text, detail: 'sent', via: 'input'},
	]);
});

test('changes within the coalesce window go out as one note', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'permission'},
		],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} STE-60 permission, STE-59 idle`,
	]);
});

test('what the spaces show when the loop starts is not news', async () => {
	const wake = harness({ticks: [{'STE-59': 'question', 'STE-60': 'idle'}]});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('news waits while the sous-chef is mid-turn and goes out once it is idle', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [
			main('working'),
			main('working'),
			main('working'),
			main('working'),
			main('idle'),
		],
		polls: 8,
	});
	await wake.run();
	expect(wake.sent).toHaveLength(1);
	expect(wake.sent[0]!.text).toBe(`${FROM_PAPPARDELLE} STE-59 idle`);
});

test('a change the sous-chef read with its own space_watch does not wake it', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [main('working'), main('working'), main('working'), main('idle')],
		acks: {2: [{keys: ['STE-59'], cursor: {'STE-59': 'idle'}}]},
		polls: 8,
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('an ack only covers the spaces its watch reported', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'idle'},
		],
		mains: [main('working'), main('working'), main('working'), main('idle')],
		acks: {
			2: [{keys: ['STE-59'], cursor: {'STE-59': 'idle', 'STE-60': 'idle'}}],
		},
		polls: 8,
	});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} STE-60 idle`,
	]);
});

test('news once delivered is not sent again', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'question'}],
		polls: 12,
	});
	await wake.run();
	expect(wake.sent).toHaveLength(1);
});

test('a space that goes idle, works and goes idle again wakes the sous-chef each time', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working'},
			{'STE-59': 'idle'},
			{'STE-59': 'idle'},
			{'STE-59': 'idle'},
			{'STE-59': 'working'},
			{'STE-59': 'idle'},
		],
	});
	await wake.run();
	expect(wake.sent).toHaveLength(2);
	expect(wake.logged.map(entry => entry.detail)).toEqual(['sent', 'sent']);
});

test('a space that leaves and comes back while another change waits is still caught', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working', 'STE-60': 'idle'},
			{'STE-59': 'question', 'STE-60': 'idle'},
			{'STE-59': 'question', 'STE-60': 'working'},
			{'STE-59': 'question', 'STE-60': 'idle'},
		],
		mains: [
			main('working'),
			main('working'),
			main('working'),
			main('working'),
			main('idle'),
		],
		polls: 8,
	});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} STE-59 question, STE-60 idle`,
	]);
	expect(cursorIn(wake.sent[0]!.text)).toEqual({'STE-59': 'working'});
});

test('a space that stops being news before delivery is left out', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working'},
			{'STE-59': 'permission'},
			{'STE-59': 'working'},
		],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('a closed space is reported once, as closed', async () => {
	const wake = harness({ticks: [{'STE-59': 'working'}, {}], polls: 10});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} STE-59 closed`,
	]);
});

test('a space still listed after it closes, as one whose companion runs on, is reported once', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'no_session'}],
		polls: 20,
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual([
		`${FROM_PAPPARDELLE} STE-59 closed`,
	]);
});

test('a note left unsubmitted in the sous-chef is sent again over itself', async () => {
	const note = (text: string) => main('draft', text);
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [
			main('idle'),
			main('idle'),
			main('idle'),
			main('idle'),
			note(wakeNote([{key: 'STE-59', state: 'idle'}], {'STE-59': 'working'})),
		],
		sends: ['unsubmitted', 'sent'],
		polls: 8,
	});
	await wake.run();
	expect(wake.sent.map(send => send.force)).toEqual([false, true]);
	expect(wake.logged.map(entry => entry.detail)).toEqual([
		'unsubmitted',
		'sent',
	]);
});

test('a stuck note the chef added to is left as their draft', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [
			main('idle'),
			main('idle'),
			main('idle'),
			main('idle'),
			main('draft', `${FROM_PAPPARDELLE} STE-59 idle. PERSON-ADDED`),
		],
		sends: ['unsubmitted', 'sent'],
		polls: 8,
	});
	await wake.run();
	expect(wake.sent.map(send => send.force)).toEqual([false]);
});

test("the chef's own draft in the sous-chef holds the note", async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [main('draft', 'look at 696')],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('an unreadable runtime or state database is retried', async () => {
	const sent: string[] = [];
	let tick = 0;
	await wakeSupervisor('main', {
		stations: () => (tick === 2 ? NO_TMUX : stationsOf(['STE-59'])),
		wakeLoopRuns: async () => false,
		logger: {info() {}, warn() {}},
		async readSpaces() {
			if (tick === 1) return NO_TMUX;
			return [space('STE-59', tick === 0 ? 'working' : 'idle')];
		},
		readSupervisor: async () => main('idle'),
		async sendToSupervisor(text) {
			sent.push(text);
			return 'sent';
		},
		takeAcks: () => [],
		log() {},
		reportBaseline() {},
		now: () => new Date(Date.parse('2026-12-04T12:00:00Z') + tick * 2000),
		async waitForChange() {
			tick++;
		},
		running: () => tick < 6,
	});
	expect(sent).toEqual([`${FROM_PAPPARDELLE} STE-59 idle`]);
});

const EPIC = {parents: {'KID-1': 'EPIC-1'}};

test('a parent that runs its own loop is not reported idle, and its children are its own to hear about', async () => {
	const wake = harness({
		...EPIC,
		locks: ['EPIC-1'],
		ticks: [
			{'EPIC-1': 'working', 'KID-1': 'working'},
			{'EPIC-1': 'idle', 'KID-1': 'question'},
		],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('a parent that runs its own loop is still reported when it waits on a person', async () => {
	const wake = harness({
		...EPIC,
		locks: ['EPIC-1'],
		ticks: [
			{'EPIC-1': 'working', 'KID-1': 'working'},
			{'EPIC-1': 'permission', 'KID-1': 'idle'},
		],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} EPIC-1 permission`,
	]);
});

test('a space that runs its own loop and has no open child is reported idle like any other', async () => {
	const wake = harness({
		...EPIC,
		locks: ['EPIC-1'],
		ticks: [{'EPIC-1': 'working'}, {'EPIC-1': 'idle'}],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual([
		`${FROM_PAPPARDELLE} EPIC-1 idle`,
	]);
});

test('main carries the news of a parent that runs no loop, and the note names the parent to pass it on to', async () => {
	const wake = harness({
		...EPIC,
		ticks: [
			{'EPIC-1': 'working', 'KID-1': 'working'},
			{'EPIC-1': 'idle', 'KID-1': 'question'},
		],
	});
	await wake.run();
	expect(wake.sent).toHaveLength(1);
	expect(wake.sent[0]!.text).toStartWith(
		`${FROM_PAPPARDELLE} KID-1 question (child of EPIC-1), EPIC-1 idle. Call space_watch with keys ["KID-1"],`,
	);
	expect(cursorIn(wake.sent[0]!.text)).toEqual({'KID-1': 'working'});
});

const STATION = {parents: {'KID-1': 'EPIC-1', 'KID-2': 'EPIC-1'}};

test("children main takes over when their parent's loop stops are not news as it finds them, and are once they change", async () => {
	const wake = harness({
		...STATION,
		locks: ['EPIC-1'],
		locksLostAt: 1,
		ticks: [
			{'EPIC-1': 'working', 'KID-1': 'idle', 'KID-2': 'working'},
			{'EPIC-1': 'working', 'KID-1': 'idle', 'KID-2': 'working'},
			{'EPIC-1': 'working', 'KID-1': 'idle', 'KID-2': 'idle'},
		],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual([
		`${FROM_PAPPARDELLE} KID-2 idle (child of EPIC-1)`,
	]);
});

test('an ack read in the pass that takes children over leaves their idle no news', async () => {
	const wake = harness({
		...STATION,
		locks: ['EPIC-1'],
		locksLostAt: 3,
		ticks: [
			{'EPIC-1': 'working', 'KID-1': 'idle', 'SOLO-1': 'working'},
			{'EPIC-1': 'working', 'KID-1': 'idle', 'SOLO-1': 'idle'},
		],
		acks: {3: [{keys: ['SOLO-1'], cursor: {'SOLO-1': 'idle'}}]},
		polls: 8,
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test("a child waiting on a person when its parent's loop stops is reported to main", async () => {
	const wake = harness({
		...STATION,
		locks: ['EPIC-1'],
		locksLostAt: 1,
		ticks: [{'EPIC-1': 'working', 'KID-1': 'question', 'KID-2': 'idle'}],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} KID-1 question (child of EPIC-1)`,
	]);
});

test("a parent's loop wakes it for its own children only", async () => {
	const wake = harness({
		...EPIC,
		supervisor: 'EPIC-1',
		ticks: [
			{'EPIC-1': 'working', 'KID-1': 'working', 'SOLO-1': 'working'},
			{'EPIC-1': 'idle', 'KID-1': 'idle', 'SOLO-1': 'question'},
		],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual([
		`${FROM_PAPPARDELLE} KID-1 idle`,
	]);
});

test("a parent's loop tells it that a child closed", async () => {
	const wake = harness({
		...EPIC,
		supervisor: 'EPIC-1',
		ticks: [{'EPIC-1': 'idle', 'KID-1': 'working'}, {'EPIC-1': 'idle'}],
		polls: 10,
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual([
		`${FROM_PAPPARDELLE} KID-1 closed`,
	]);
});

test('the note leads with, and asks for the details of, only the spaces waiting on a person or a deferred wake-up', () => {
	const note = wakeNote(
		[
			{key: 'STE-59', state: 'permission'},
			{key: 'STE-60', state: 'idle'},
			{key: 'STE-61', state: 'no_session'},
			{
				key: 'STE-62',
				state: 'draft',
				deferredSchedules: [
					{
						id: 'job-1',
						at: '2026-12-04T13:00:00Z',
						reason: 'draft',
						count: 1,
						message: 'continue',
					},
				],
			},
			{key: 'STE-63', state: 'question'},
		],
		{'STE-59': 'working', 'STE-60': 'working', 'STE-62': 'working'},
	);
	expect(note).toStartWith(
		'[from pappardelle] STE-59 permission, STE-62 draft, STE-63 question, STE-60 idle, STE-61 closed. Call space_watch with keys ["STE-59","STE-62","STE-63"], since "',
	);
	expect(note).toEndWith('" and timeout_seconds 1 for the details');
	expect(cursorIn(note)).toEqual({'STE-59': 'working', 'STE-62': 'working'});
});

test('a note of spaces that only went idle or closed asks for nothing', () => {
	expect(
		wakeNote(
			[
				{key: 'STE-60', state: 'idle'},
				{key: 'STE-61', state: 'no_session'},
			],
			{'STE-60': 'working', 'STE-61': 'working'},
		),
	).toBe('[from pappardelle] STE-60 idle, STE-61 closed');
});

test('a watch result reads as the spaces it reported and its cursor', () => {
	const cursor = {'STE-59': 'idle', 'STE-60': 'working'};
	expect(
		parseWatchAck(
			JSON.stringify({
				result: 'changed',
				changes: [{key: 'STE-59', from: 'working', to: 'idle'}],
				cursor: encodeCursor(cursor),
			}),
		),
	).toEqual({keys: ['STE-59'], cursor});
	expect(parseWatchAck('Done')).toBeNull();
});

test('an ack that arrives while a poll reads older states wakes no one', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'working'}, {'STE-59': 'idle'}],
		acks: {1: [{keys: ['STE-59'], cursor: {'STE-59': 'idle'}}]},
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('a restarted loop delivers the news its last run held', async () => {
	const first = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'question'}],
		mains: [main('working')],
	});
	await first.run();
	expect(first.sent).toEqual([]);
	const second = harness({
		ticks: [{'STE-59': 'question'}],
		since: decodeCursor(first.baselines.at(-1)!)!,
	});
	await second.run();
	expect(second.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} STE-59 question`,
	]);
});

/** What main's loop reports for a restart while EPIC-1's loop covers its children. */
async function baselineWhileParentLoops(): Promise<WatchCursor> {
	const wake = harness({
		...STATION,
		locks: ['EPIC-1'],
		ticks: [{'EPIC-1': 'working', 'KID-1': 'idle', 'KID-2': 'working'}],
	});
	await wake.run();
	return decodeCursor(wake.baselines.at(-1)!)!;
}

test('a restarted loop finds the children of a parent whose loop stopped meanwhile as a running one would: idle is no news, a question is', async () => {
	const wake = harness({
		...STATION,
		since: await baselineWhileParentLoops(),
		ticks: [{'EPIC-1': 'working', 'KID-1': 'idle', 'KID-2': 'question'}],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} KID-2 question (child of EPIC-1)`,
	]);
	// It never showed the supervisor KID-2, so it claims no earlier state of it.
	expect(cursorIn(wake.sent[0]!.text)).toEqual({});
});

test('a restarted loop does not call a child closed that another loop covered and that has no session', async () => {
	const wake = harness({
		...STATION,
		since: await baselineWhileParentLoops(),
		ticks: [{'EPIC-1': 'working'}],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('a loop that cannot read its station takes no lock, and says so once after a while', async () => {
	const wake = harness({
		...EPIC,
		supervisor: 'EPIC-1',
		ticks: [{'EPIC-1': 'idle', 'KID-1': 'question'}],
		loopLock: [TAKEN],
		unreadable: () => true,
		polls: 20,
	});
	await wake.run();
	expect(wake.lockTries).toEqual([]);
	expect(wake.said).toEqual([
		"warn: Wake-ups for EPIC-1 are off: Could not reach the spaces' agents: tmux not found",
	]);
});

test('a loop that can read again says it is back and delivers what changed meanwhile', async () => {
	const wake = harness({
		...EPIC,
		supervisor: 'EPIC-1',
		ticks: [
			{'EPIC-1': 'idle', 'KID-1': 'working'},
			{'EPIC-1': 'idle', 'KID-1': 'question'},
		],
		loopLock: [TAKEN],
		unreadable: poll => poll > 0 && poll < 10,
		polls: 16,
	});
	await wake.run();
	expect(wake.lockTries).toEqual([0]);
	expect(wake.said.map(line => line.split(':')[0])).toEqual(['warn', 'info']);
	expect(wake.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} KID-1 question`,
	]);
});

test('reads that fail now and then are not worth a log line', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}],
		unreadable: poll => poll % 4 !== 0,
		polls: 24,
	});
	await wake.run();
	expect(wake.said).toEqual([]);
});

test('a loop whose lock another process holds wakes no one until it can take it', async () => {
	const refused: PidLock = {held: false, holder: 4242};
	const blocked = {
		...EPIC,
		supervisor: 'EPIC-1',
		ticks: [
			{'EPIC-1': 'idle', 'KID-1': 'working'},
			{'EPIC-1': 'idle', 'KID-1': 'question'},
		] satisfies Tick[],
		polls: 14,
	};
	const wake = harness({...blocked, loopLock: [refused]});
	await wake.run();
	expect(wake.sent).toEqual([]);
	expect(wake.said).toEqual([
		'warn: Wake-ups for EPIC-1 are off: could not take its loop lock: process 4242 holds it',
	]);

	const freed = harness({
		...blocked,
		loopLock: [refused, TAKEN],
	});
	await freed.run();
	expect(freed.sent.map(send => send.text.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} KID-1 question`,
	]);
});

test('an ack that arrives while the delivering poll reads holds the note back', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		acks: {3: [{keys: ['STE-59'], cursor: {'STE-59': 'idle'}}]},
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test("in a Claude Code session the note goes to the sous-chef's inbox, not its input box", async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'question'}],
		posts: [true],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
	expect(wake.posted).toHaveLength(1);
	expect(wake.posted[0]).toStartWith(`${FROM_PAPPARDELLE} STE-59 question.`);
	expect(wake.logged).toEqual([
		{sent: wake.posted[0]!, detail: 'sent', via: 'claude-inbox'},
	]);
});

test("the inbox delivers past the chef's draft, which it leaves alone", async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [main('draft', 'look at 696')],
		posts: [true],
	});
	await wake.run();
	expect(wake.posted).toHaveLength(1);
	expect(wake.sent).toEqual([]);
});

test('news still waits for the sous-chef to finish its turn when there is an inbox', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [main('working')],
		posts: [true],
	});
	await wake.run();
	expect(wake.posted).toEqual([]);
});

test('an inbox that takes nothing falls back to typing the note', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		posts: [false],
	});
	await wake.run();
	expect(wake.posted).toHaveLength(1);
	expect(wake.sent.map(send => send.text)).toEqual(wake.posted);
	expect(wake.logged.map(entry => entry.via)).toEqual(['input']);
});

test('a post that starts no turn is held, never typed, until the news changes', async () => {
	const wake = harness({
		ticks: [
			{'STE-59': 'working', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'working'},
			{'STE-59': 'idle', 'STE-60': 'question'},
		],
		posts: [true],
		postsStartTurns: false,
		// Each wait for a turn takes 20 polls.
		polls: 60,
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
	expect(wake.posted.map(note => note.split('.')[0])).toEqual([
		`${FROM_PAPPARDELLE} STE-59 idle`,
		`${FROM_PAPPARDELLE} STE-60 question, STE-59 idle`,
	]);
	expect(wake.logged[0]).toEqual({
		sent: wake.posted[0]!,
		detail: 'failed',
		via: 'claude-inbox',
		reason: 'no turn started',
	});
});

test("a Codex sous-chef gets the note through its queue, past the chef's draft, with nothing typed", async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'question'}],
		mains: [main('draft', 'look at 696')],
		queued: [{kind: 'delivered'}],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
	expect(wake.queuedNotes).toHaveLength(1);
	expect(wake.logged).toEqual([
		{sent: wake.queuedNotes[0]!, detail: 'sent', via: 'codex-queue'},
	]);
});

test('a channel that can take nothing falls back to typing into an idle input box', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		queued: [{kind: 'unavailable', reason: 'this codex has no queue'}],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual(wake.queuedNotes);
	expect(wake.logged).toEqual([
		{
			sent: wake.queuedNotes[0]!,
			detail: 'sent',
			via: 'input',
			reason: 'codex-queue: this codex has no queue',
		},
	]);
});

test("a channel that can take nothing never types over the chef's draft", async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		mains: [main('draft', 'look at 696')],
		queued: [{kind: 'unavailable', reason: 'agy is idle'}],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
	expect(wake.logged).toEqual([]);
});

test('a channel that may have taken the note holds it rather than typing or resending it', async () => {
	const wake = harness({
		ticks: [{'STE-59': 'working'}, {'STE-59': 'idle'}],
		queued: [{kind: 'failed', detail: 'codex queue timed out'}],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
	expect(wake.queuedNotes).toHaveLength(1);
	expect(wake.logged.map(({detail, via}) => `${via} ${detail}`)).toEqual([
		'codex-queue failed',
	]);
});

test('a partner agent that goes idle after each message, or stops, does not wake the sous-chef', async () => {
	const wake = harness({
		partners: ['trotbot'],
		ticks: [
			{trotbot: 'idle'},
			{trotbot: 'working'},
			{trotbot: 'idle'},
			{trotbot: 'working'},
			{},
		],
	});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test('a partner agent that waits on a person wakes the sous-chef, each time it does', async () => {
	const wake = harness({
		partners: ['trotbot'],
		ticks: [
			{trotbot: 'working'},
			{trotbot: 'permission'},
			{trotbot: 'permission'},
			{trotbot: 'permission'},
			{trotbot: 'working'},
			{trotbot: 'permission'},
		],
	});
	await wake.run();
	expect(wake.sent).toHaveLength(2);
	for (const {text} of wake.sent) expect(text).toContain('trotbot permission');
});

const OPS = {parents: {'TASK-1': 'ops'}, partners: ['ops']};
const OPS_TICKS: Tick[] = [
	{ops: 'working', 'TASK-1': 'working'},
	{ops: 'idle', 'TASK-1': 'question'},
];

test('a partner agent that runs its own loop hears of its children itself, not through the sous-chef', async () => {
	const wake = harness({...OPS, locks: ['ops'], ticks: OPS_TICKS});
	await wake.run();
	expect(wake.sent).toEqual([]);
});

test("main carries the news of a partner agent's child while the partner runs no loop, and names the partner", async () => {
	const wake = harness({...OPS, ticks: OPS_TICKS});
	await wake.run();
	expect(wake.sent).toHaveLength(1);
	expect(wake.sent[0]!.text).toStartWith(
		`${FROM_PAPPARDELLE} TASK-1 question (child of ops). Call space_watch with keys ["TASK-1"],`,
	);
});

test("a partner agent's loop wakes it for its own children only", async () => {
	const wake = harness({
		...OPS,
		supervisor: 'ops',
		ticks: [
			{ops: 'working', 'TASK-1': 'working', 'SOLO-1': 'working'},
			{ops: 'idle', 'TASK-1': 'idle', 'SOLO-1': 'question'},
		],
	});
	await wake.run();
	expect(wake.sent.map(send => send.text)).toEqual([
		`${FROM_PAPPARDELLE} TASK-1 idle`,
	]);
});
