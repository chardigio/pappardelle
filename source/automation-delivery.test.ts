import {expect, test} from 'bun:test';
import type {AgentState, AgentStateReport} from './agent-state.ts';
import {reportOf} from '../test/helpers/relay-screens.ts';
import {
	AutomationDelivery,
	formatAutomationBody,
	MAX_QUEUED_BYTES,
	START_WAIT,
	STUCK_MS,
	type PartnerKind,
	type StartReason,
} from './automation-delivery.ts';
import {COALESCE_MS} from './supervisor-wake.ts';
import type {SendOutcome} from './schedule.ts';
import type {ChannelResult, NativeChannel} from './space-message.ts';

function harness(
	options: {kind?: PartnerKind | null; channel?: ChannelResult} = {},
) {
	let now = 0;
	let report: AgentStateReport = {
		...reportOf('reviewer', '', 'idle'),
		composer: '',
	};
	let nextSend: SendOutcome = 'sent';
	let duringSend: (() => void) | undefined;
	let readable = true;
	let kind = options.kind === undefined ? 'launched' : options.kind;
	const sent: Array<{text: string; force: boolean}> = [];
	const delivered: string[] = [];
	const starts: StartReason[] = [];
	const rail = new Set<string>();
	const logged: string[] = [];
	const channel: NativeChannel | null = options.channel
		? {
				name: 'agy-inbox',
				async deliver(body) {
					delivered.push(body);
					return options.channel!;
				},
			}
		: null;
	const delivery = new AutomationDelivery({
		now: () => now,
		partnerKind: () => kind,
		readState: async () =>
			readable
				? {kind: 'report', report}
				: {kind: 'unavailable', reason: 'no tmux'},
		channel: async () => channel,
		async send(_partner, text, {force}) {
			sent.push({text, force});
			duringSend?.();
			return nextSend;
		},
		requestStart: (_partner, why) => starts.push(why),
		raise: line => rail.add(line),
		dismiss: line => rail.delete(line),
		log: entry => logged.push(entry.detail),
	});
	return {
		delivery,
		sent,
		delivered,
		starts,
		rail,
		logged,
		state(
			state: AgentState,
			composer: string | null = state === 'idle' ? '' : null,
		) {
			report = {...reportOf('reviewer', '', state), composer};
		},
		nextSend(outcome: SendOutcome, during?: () => void) {
			nextSend = outcome;
			duringSend = during;
		},
		unconfigure() {
			kind = null;
		},
		unreadable() {
			readable = false;
		},
		async at(ms: number) {
			now = ms;
			await delivery.pass();
		},
	};
}

const out = (text: string, automation = 'poll') => ({
	partner: 'reviewer',
	automation,
	text,
});

test("a body says what it is, groups each automation's output under one header, and never ends on a mention", () => {
	expect(
		formatAutomationBody(
			[
				{automation: 'poll', text: 'NEW !42'},
				{automation: 'poll', text: 'NEW !43'},
				{automation: 'inbox', text: 'ping @stephen'},
			],
			2,
		),
	).toBe(
		'This is from your automations:\n\n[dropped 2 earlier automation messages]\n\n[from poll] NEW !42\nNEW !43\n\n[from inbox] ping @stephen\n\n(end)',
	);
	expect(formatAutomationBody([{automation: 'poll', text: 'NEW !42'}])).toBe(
		'This is from your automation:\n\n[from poll] NEW !42',
	);
});

test('output waits while the partner works and goes as one message at its next idle', async () => {
	const h = harness();
	h.state('working');
	h.delivery.enqueue(out('NEW !42'));
	await h.at(COALESCE_MS);
	h.delivery.enqueue(out('NEW !43'));
	await h.at(COALESCE_MS + 5000);
	expect(h.sent).toEqual([]);
	h.state('idle');
	await h.at(COALESCE_MS + 10_000);
	expect(h.sent).toEqual([
		{
			text: formatAutomationBody([
				{automation: 'poll', text: 'NEW !42'},
				{automation: 'poll', text: 'NEW !43'},
			]),
			force: false,
		},
	]);
	await h.at(COALESCE_MS + 20_000);
	expect(h.sent).toHaveLength(1);
});

test('a burst waits out the coalesce window before it goes', async () => {
	const h = harness();
	h.delivery.enqueue(out('a'));
	await h.at(COALESCE_MS - 1);
	expect(h.sent).toEqual([]);
	await h.at(COALESCE_MS);
	expect(h.sent).toHaveLength(1);
});

test('an idle pane with no input box drawn yet is not typed into', async () => {
	const h = harness();
	h.state('idle', null);
	h.delivery.enqueue(out('a'));
	await h.at(COALESCE_MS);
	expect(h.sent).toEqual([]);
	h.state('idle', '');
	await h.at(COALESCE_MS + 1);
	expect(h.sent).toHaveLength(1);
});

test("its own body left in the box is typed over, a person's draft is not", async () => {
	const h = harness();
	h.delivery.enqueue(out('a'));
	h.nextSend('unconfirmed');
	await h.at(COALESCE_MS);
	const body = h.sent[0]!.text;
	h.nextSend('sent');
	h.state('draft', body);
	await h.at(COALESCE_MS + 1);
	expect(h.sent.at(-1)).toEqual({text: body, force: true});

	const other = harness();
	other.delivery.enqueue(out('a'));
	other.state('draft', 'half a thought');
	await other.at(COALESCE_MS);
	expect(other.sent).toEqual([]);
});

test('output that arrives while a body is sent goes in the next one', async () => {
	const h = harness();
	h.delivery.enqueue(out('a'));
	h.nextSend('sent', () => {
		h.delivery.enqueue(out('b'));
	});
	await h.at(COALESCE_MS);
	h.nextSend('sent');
	await h.at(2 * COALESCE_MS);
	expect(h.sent.map(({text}) => text)).toEqual([
		formatAutomationBody([{automation: 'poll', text: 'a'}]),
		formatAutomationBody([{automation: 'poll', text: 'b'}]),
	]);
});

test('a refused body goes again, ahead of what arrived while it was sent', async () => {
	const h = harness();
	h.delivery.enqueue(out('a'));
	h.nextSend('busy', () => {
		h.delivery.enqueue(out('b'));
	});
	await h.at(COALESCE_MS);
	h.nextSend('sent');
	await h.at(COALESCE_MS + 1);
	expect(h.sent.at(-1)!.text).toBe(
		formatAutomationBody([
			{automation: 'poll', text: 'a'},
			{automation: 'poll', text: 'b'},
		]),
	);
});

test('a channel that may have taken a body never gets it again', async () => {
	const h = harness({
		channel: {kind: 'failed', detail: 'inbox write timed out'},
	});
	h.delivery.enqueue(out('a'));
	await h.at(COALESCE_MS);
	await h.at(COALESCE_MS + 5000);
	expect(h.delivered).toHaveLength(1);
	expect(h.sent).toEqual([]);
	expect(h.logged).toEqual([
		'dropped: agy-inbox failed: inbox write timed out',
	]);
});

test('a full queue drops its oldest output and says so until it is delivered', async () => {
	const h = harness();
	h.state('working');
	const big = 'x'.repeat(MAX_QUEUED_BYTES / 2);
	h.delivery.enqueue(out(`1${big}`));
	h.delivery.enqueue(out(`2${big}`));
	h.delivery.enqueue(out('3'));
	expect([...h.rail]).toEqual([
		'reviewer: automation output dropped, its queue is full',
	]);
	h.state('idle');
	await h.at(COALESCE_MS);
	expect(
		h.sent[0]!.text.startsWith(
			'This is from your automation:\n\n[dropped 1 earlier automation message]\n\n[from poll] 2x',
		),
	).toBe(true);
	expect(h.rail.size).toBe(0);
});

test('a launched partner with no agent is asked to start, no more often than its wait', async () => {
	const h = harness();
	h.state('no_session');
	h.delivery.enqueue(out('a'));
	await h.at(COALESCE_MS);
	await h.at(COALESCE_MS + START_WAIT.initialMs - 1);
	expect(h.starts).toEqual(['no-session']);
	h.state('exited');
	await h.at(COALESCE_MS + START_WAIT.initialMs);
	expect(h.starts).toEqual(['no-session', 'exited']);
	await h.at(COALESCE_MS + 3 * START_WAIT.initialMs - 1);
	expect(h.starts).toHaveLength(2);
	h.state('idle');
	await h.at(COALESCE_MS + 3 * START_WAIT.initialMs);
	expect(h.sent).toHaveLength(1);
});

test('a partner that exits soon after each start is started slower and slower', async () => {
	const h = harness();
	h.delivery.enqueue(out('a'));
	const last = 7 * START_WAIT.initialMs;
	for (let at = COALESCE_MS; at < last; at += 10_000) {
		h.state('exited');
		await h.at(at);
		h.state('idle');
		await h.at(at + 5000);
		h.delivery.enqueue(out('a'));
	}

	expect(h.sent.length).toBeGreaterThan(3);
	expect(h.starts).toHaveLength(3);

	// One that then stayed up is started again at once, and waits the least after.
	const later = last + 4 * START_WAIT.maxMs;
	h.state('exited');
	await h.at(later);
	expect(h.starts).toHaveLength(4);
	await h.at(later + START_WAIT.initialMs);
	expect(h.starts).toHaveLength(5);
});

test('time spent working does not count as output left waiting', async () => {
	const h = harness();
	h.state('working');
	h.delivery.enqueue(out('a'));
	await h.at(STUCK_MS + 60_000);
	h.state('draft', 'half a thought');
	await h.at(STUCK_MS + 65_000);
	expect(h.rail.size).toBe(0);
	await h.at(2 * STUCK_MS + 60_000);
	expect(h.rail.size).toBe(1);
});

test('a partner whose state cannot be read shows on the rail too', async () => {
	const h = harness();
	h.unreadable();
	h.delivery.enqueue(out('a'));
	await h.at(STUCK_MS);
	expect(h.rail.size).toBe(1);
});

test('an attach partner is never started, and output waiting long on it shows on the rail', async () => {
	const h = harness({kind: 'attached'});
	h.state('no_session');
	h.delivery.enqueue(out('a'));
	await h.at(STUCK_MS - 1);
	expect(h.rail.size).toBe(0);
	await h.at(STUCK_MS);
	expect(h.starts).toEqual([]);
	expect([...h.rail]).toEqual([
		"reviewer hasn't taken its automation output for 10 minutes",
	]);
	h.state('idle');
	await h.at(STUCK_MS + 1);
	expect(h.rail.size).toBe(0);
});

test('a partner taken out of the config while a body is sent to it leaves nothing on the rail', async () => {
	const h = harness();
	const big = 'x'.repeat(MAX_QUEUED_BYTES);
	h.delivery.enqueue(out(big));
	h.delivery.enqueue(out(big));
	expect(h.rail.size).toBe(1);
	h.nextSend('busy', () => {
		h.unconfigure();
		h.delivery.forgetRemoved();
	});
	await h.at(COALESCE_MS);
	expect(h.sent).toHaveLength(1);
	expect(h.rail.size).toBe(0);
});

test('a partner taken out of the config loses its queue', async () => {
	let kind: PartnerKind | null = 'launched';
	const sent: string[] = [];
	const delivery = new AutomationDelivery({
		now: () => COALESCE_MS,
		partnerKind: () => kind,
		readState: async () => ({
			kind: 'report',
			report: {...reportOf('reviewer', '', 'idle'), composer: ''},
		}),
		channel: async () => null,
		async send(_partner, text) {
			sent.push(text);
			return 'sent';
		},
		requestStart() {},
		raise() {},
		dismiss() {},
		log() {},
	});
	delivery.enqueue({partner: 'reviewer', automation: 'poll', text: 'a'});
	kind = null;
	delivery.forgetRemoved();
	kind = 'launched';
	await delivery.pass();
	expect(sent).toEqual([]);
});
