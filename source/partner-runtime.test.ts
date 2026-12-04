import {expect, test} from 'bun:test';
import {named} from './agent-keys.ts';
import type {SpaceRef, TerminalRuntime} from './backend-port.ts';
import type {PartnerAgentAttach} from './partner-agents.ts';
import {withAttachPartners, type AttachLookup} from './partner-runtime.ts';
import type {SendTmuxRunner} from './tmux-send.ts';

const BOT: PartnerAgentAttach = {socket: 'bot', session: 'bot'};
const partners: AttachLookup = {
	get: key => (key === 'bot' ? BOT : undefined),
	keys: () => ['bot'],
};
const space = (key: string): SpaceRef => ({repo: 'r', key});

/** A backend that records what reaches it, and a bot server that does too. */
function setup(
	answer: (args: readonly string[]) => {
		status: number;
		stdout?: string;
		stderr?: string;
	} = () => ({status: 0}),
) {
	const backend: string[] = [];
	const bot: Array<{args: readonly string[]; input?: string}> = [];
	const note =
		(name: string) =>
		async (target: SpaceRef, ..._rest: unknown[]) => {
			backend.push(`${name} ${target.key}`);
		};
	const base = {
		async capture(target: SpaceRef) {
			await note('capture')(target);
			return {kind: 'screen', text: 'backend screen', styled: false};
		},
		async agentFacts(target: SpaceRef) {
			await note('agentFacts')(target);
			return {kind: 'no-session'};
		},
		async agents() {
			return {
				kind: 'agents',
				facts: new Map([
					['STA-1', {currentCommand: 'claude'}],
					// The backend's own program for the partner: its viewer.
					['bot', {currentCommand: 'tmux'}],
				]),
			};
		},
		textEntry: {
			mode: 'paste',
			async paste(target: SpaceRef) {
				await note('paste')(target);
				return {kind: 'pasted'};
			},
		},
		async submitText(target: SpaceRef) {
			await note('submitText')(target);
			return {kind: 'sent'};
		},
		async press(target: SpaceRef) {
			await note('press')(target);
			return {kind: 'sent'};
		},
		async ensureAgent(target: SpaceRef) {
			await note('ensureAgent')(target);
			return {kind: 'started'};
		},
		async kill(target: SpaceRef) {
			await note('kill')(target);
			return {kind: 'killed'};
		},
	} as unknown as TerminalRuntime;
	const run: SendTmuxRunner = async (args, input) => {
		bot.push({args, input});
		const {status, stdout = '', stderr = ''} = answer(args);
		return {status, stdout, stderr};
	};
	const servers: PartnerAgentAttach[] = [];
	const runtime = withAttachPartners(base, partners, attach => {
		servers.push(attach);
		return run;
	});
	return {runtime, backend, bot, servers};
}

test("an attach partner's screen is read from its own session, and never resized to be read", async () => {
	const {runtime, backend, bot, servers} = setup(() => ({
		status: 0,
		stdout: 'bot screen\n',
	}));
	expect(await runtime.capture(space('bot'), 50)).toEqual({
		kind: 'screen',
		text: 'bot screen\n',
		styled: true,
	});
	expect(servers).toEqual([BOT]);
	expect(bot.map(call => call.args)).toEqual([
		['capture-pane', '-p', '-e', '-J', '-S', '-50', '-t', '=bot:'],
	]);
	expect(backend).toEqual([]);
});

test('any other space is read and typed into through the backend, unchanged', async () => {
	const {runtime, backend, bot} = setup();
	await runtime.capture(space('STA-1'), 50);
	await runtime.submitText(space('STA-1'), 'hi');
	await runtime.press(space('STA-1'), [named('Enter')]);
	if (runtime.textEntry.mode === 'paste')
		await runtime.textEntry.paste(space('STA-1'), 'hi');
	expect(backend).toEqual([
		'capture STA-1',
		'submitText STA-1',
		'press STA-1',
		'paste STA-1',
	]);
	expect(bot).toEqual([]);
});

test("text and keys for an attach partner are typed into its own session, not into the backend's viewer", async () => {
	const {runtime, backend, bot} = setup();
	expect(await runtime.submitText(space('bot'), 'hello bot')).toEqual({
		kind: 'sent',
	});
	expect(await runtime.press(space('bot'), [named('Escape')])).toEqual({
		kind: 'sent',
	});
	expect(backend).toEqual([]);
	expect(bot[0]!.input).toBe('hello bot');
	expect(bot[0]!.args.slice(0, 1)).toEqual(['load-buffer']);
	expect(bot.some(call => call.args.includes('paste-buffer'))).toBe(true);
	const sent = bot.filter(call => call.args.includes('send-keys'));
	expect(sent.map(call => call.args.at(-1))).toEqual(['Enter', 'Escape']);
	expect(sent.every(call => call.args.includes('=bot:'))).toBe(true);
});

test('a bot whose session is down reads as no session, so nothing is typed anywhere', async () => {
	const {runtime, backend} = setup(() => ({
		status: 1,
		stderr: "can't find session: bot",
	}));
	expect(await runtime.capture(space('bot'), 10)).toEqual({kind: 'no-session'});
	expect(await runtime.agentFacts(space('bot'))).toEqual({kind: 'no-session'});
	expect(await runtime.submitText(space('bot'), 'x')).toEqual({
		kind: 'no-session',
	});
	expect(backend).toEqual([]);
});

test("the agent listing holds the bot's own program while its session is up, not its viewer", async () => {
	const up = setup(() => ({
		status: 0,
		stdout: '0\t42\t1700000000\tclaude\t/bots\n',
	}));
	const listing = await up.runtime.agents('r');
	if (listing.kind !== 'agents') throw new Error(listing.kind);
	expect([...listing.facts.keys()].sort()).toEqual(['STA-1', 'bot']);
	expect(listing.facts.get('bot')).toEqual({
		reported: null,
		cwd: '/bots',
		currentCommand: 'claude',
		exited: false,
		startedAtMs: 1_700_000_000_000,
		pid: 42,
	});

	const down = setup(() => ({status: 1, stderr: 'no server running on bot'}));
	const without = await down.runtime.agents('r');
	if (without.kind !== 'agents') throw new Error(without.kind);
	// The viewer still runs in the backend, and it is not the agent.
	expect([...without.facts.keys()]).toEqual(['STA-1']);
});

test('starting and ending an attach partner reach only the backend: its viewer, never the bot', async () => {
	const {runtime, backend, bot} = setup();
	await runtime.ensureAgent(space('bot'), {
		kind: 'existing-only',
		because: 'invalid-config',
	});
	await runtime.kill(space('bot'));
	expect(backend).toEqual(['ensureAgent bot', 'kill bot']);
	expect(bot).toEqual([]);
});
