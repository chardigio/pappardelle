// The send rule over a herdr-core runtime, whose terminals a fake core holds,
// and the tmux half where it differs: what is typed, and what is refused.

import {stripVTControlCharacters} from 'node:util';
import {test, expect} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {idowIdentities} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxBackendOver} from '../test/helpers/tmux-status.ts';
import {unreachableHerdrRuntime} from '../test/helpers/unreachable-runtime.ts';
import {char, parseAgentKeys, type AgentKey} from './agent-keys.ts';
import {pressAgentKeys, submitPrompt, typeAnswerText} from './agent-send.ts';
import {herdrRuntime} from './herdr/runtime.ts';
import {sessionNamesFor} from './space-identity.ts';
import {terminalLabels, terminalName} from './herdr/terminals.ts';
import type {OuterTmuxRunner} from './tmux.ts';

const space = {repo: 'repo', key: 'STA-1'};
const session = sessionNamesFor(space.key, space.repo).agent;
const name = terminalName(session);

// hc reads a terminal as plain text.
const plain = (fixture: string) =>
	stripVTControlCharacters(agentScreenFixture(fixture));

async function herdrAgent(
	options: {
		screen?: string;
		status?: {state: string; kind?: string; app?: string};
		reported?: boolean;
	} = {},
) {
	const fake = await terminalCore([
		{
			name,
			cwd: '/w/STA-1',
			state: 'live',
			labels: terminalLabels(session, 'agent', space.repo, space.key),
			screen: options.screen ?? plain('claude-idle'),
			status: options.status ?? null,
			reported: options.reported ?? false,
		},
	]);
	const runtime = herdrRuntime({
		core: fake.core,
		address: {socket: fake.socket, session: 'test', stateHome: '/state'},
		terminalId: null,
		launch: {backend: 'herdr', mainRepoRoot: () => undefined},
		events: () => fake.core,
	});
	return {...fake, runtime};
}

function keys(...names: string[]): AgentKey[] {
	const parsed = parseAgentKeys(names);
	if (parsed.kind === 'invalid') throw new Error(parsed.hint);
	return parsed.keys;
}

const lock = () => ({dir: tempDir('send-lock-')});

test('a key press without answering is refused while the agent shows a prompt, under herdr-core too', async () => {
	const agent = await herdrAgent({screen: plain('claude-permission-bash')});
	expect(await pressAgentKeys(agent.runtime, space, keys('1'))).toStrictEqual({
		kind: 'prompt',
	});
	expect(
		await pressAgentKeys(agent.runtime, space, keys('Enter')),
	).toStrictEqual({kind: 'prompt'});
	expect(agent.pressed).toStrictEqual([]);
});

test('a key press without answering is refused while the agent reports itself blocked, under herdr-core too', async () => {
	const agent = await herdrAgent({
		screen: 'an approval drawn in a way the parser does not know',
		status: {state: 'blocked', kind: 'permission'},
		reported: true,
	});
	expect(await pressAgentKeys(agent.runtime, space, keys('y'))).toStrictEqual({
		kind: 'prompt',
	});
	expect(agent.pressed).toStrictEqual([]);
	expect(
		await pressAgentKeys(agent.runtime, space, keys('Escape')),
	).toStrictEqual({kind: 'sent'});
	expect(agent.pressed).toStrictEqual([{name, keys: ['esc']}]);
});

test('Claude reporting itself blocked refuses a send only while its input box is off the screen', async () => {
	const send = async (screen: string, app: string) => {
		const agent = await herdrAgent({screen: plain(screen)});
		const runtime = {
			...agent.runtime,
			agentFacts: async () =>
				({
					kind: 'agent',
					facts: {
						reported: {
							info: {status: 'blocked', kind: 'permission', app},
							authoritative: true,
							exited: false,
							atShell: false,
							generation: 'g1',
							updatedAt: 0,
						},
						cwd: null,
						currentCommand: 'claude',
						exited: false,
						startedAtMs: null,
						pid: null,
					},
				}) as const,
		};
		const result = await submitPrompt(runtime, space, 'hello', {lock: lock()});
		return {result, sent: agent.sent.length};
	};

	expect(await send('claude-357-approved-running', 'claude-code')).toEqual({
		result: 'sent',
		sent: 1,
	});
	expect(await send('claude-357-model-picker', 'claude-code')).toEqual({
		result: 'prompt',
		sent: 0,
	});
	// Codex's box can stay up while it is blocked.
	expect(await send('codex-draft', 'codex')).toEqual({
		result: 'prompt',
		sent: 0,
	});
});

test("when the agent's status cannot be asked, a send or a key press types nothing and says so", async () => {
	const agent = await herdrAgent({screen: 'a prompt the parser does not know'});
	const runtime = {
		...agent.runtime,
		agentFacts: async () =>
			({kind: 'unavailable', reason: 'the core stopped answering'}) as const,
	};
	const unavailable = {
		kind: 'unavailable',
		reason: 'the core stopped answering',
	} as const;
	expect(await pressAgentKeys(runtime, space, keys('y'))).toStrictEqual(
		unavailable,
	);
	expect(
		await submitPrompt(runtime, space, 'hello', {lock: lock()}),
	).toStrictEqual(unavailable);
	expect(agent.pressed).toStrictEqual([]);
	expect(agent.sent).toStrictEqual([]);
});

test('an agent that exited to the shell takes neither a send nor keys, whatever its last frame shows', async () => {
	// agy's /quit leaves its input box above the shell prompt.
	const agent = await herdrAgent({
		screen: `${plain('agy-idle')}\n[user@host STA-1]$ `,
	});
	const backAtShell = (currentCommand: string) => ({
		...agent.runtime,
		agentFacts: async () =>
			({
				kind: 'agent',
				facts: {
					reported: {
						info: {status: 'unknown'},
						authoritative: true,
						exited: false,
						atShell: true,
						generation: 'g1',
						updatedAt: 0,
					},
					cwd: null,
					currentCommand,
					exited: false,
					startedAtMs: null,
					pid: null,
				},
			}) as const,
	});
	const exited = backAtShell('bash');
	expect(
		await submitPrompt(exited, space, 'hi\ntouch /tmp/x', {
			lock: lock(),
			force: true,
		}),
	).toBe('exited');
	expect(await pressAgentKeys(exited, space, keys('Enter'))).toStrictEqual({
		kind: 'exited',
	});
	expect(agent.sent).toStrictEqual([]);
	expect(agent.pressed).toStrictEqual([]);

	// Started again from that shell, it takes sends again.
	expect(
		await submitPrompt(backAtShell('agy'), space, 'hi', {lock: lock()}),
	).toBe('sent');
});

test('an answer presses its keys into the prompt', async () => {
	const agent = await herdrAgent({screen: plain('claude-permission-bash')});
	expect(
		await pressAgentKeys(agent.runtime, space, keys('1'), {answering: true}),
	).toStrictEqual({kind: 'sent'});
	expect(agent.pressed).toStrictEqual([{name, keys: ['1']}]);
});

test('key names as people type them arrive as the names hc types', async () => {
	const agent = await herdrAgent();
	expect(
		await pressAgentKeys(
			agent.runtime,
			space,
			keys('Escape', 'S-Tab', 'C-c', 'G', 'F5', 'BSpace'),
		),
	).toStrictEqual({kind: 'sent'});
	expect(agent.pressed.flatMap(press => press.keys)).toStrictEqual([
		'esc',
		'shift+tab',
		'ctrl+c',
		'shift+g',
		'f5',
		'backspace',
	]);
});

test('a key hc cannot type is named, and nothing of the press is typed', async () => {
	const agent = await herdrAgent();
	expect(
		await pressAgentKeys(agent.runtime, space, keys('Escape', '~')),
	).toStrictEqual({kind: 'unsupported', key: char('~')});
	expect(agent.pressed).toStrictEqual([]);
});

test('free text for a question row never reaches hc, as keys or as a submitted prompt', async () => {
	const agent = await herdrAgent({screen: plain('claude-q-text-selected')});
	expect(await typeAnswerText(agent.runtime, space, 'Enter')).toBe(
		'unsupported',
	);
	expect(agent.pressed).toStrictEqual([]);
	expect(agent.sent).toStrictEqual([]);
});

test('a prompt goes to hc as one send, and the program blocking it is a prompt', async () => {
	const idle = await herdrAgent();
	expect(await submitPrompt(idle.runtime, space, 'hello', {lock: lock()})).toBe(
		'sent',
	);
	expect(idle.sent).toStrictEqual([{name, text: 'hello'}]);

	// Blocked as hc sees it, before any report the rule could read.
	const blocked = await herdrAgent({status: {state: 'blocked'}});
	expect(
		await submitPrompt(blocked.runtime, space, 'hello', {lock: lock()}),
	).toBe('prompt');
	expect(blocked.sent).toStrictEqual([]);
});

test('a prompt is never sent over a dialog the screen shows, even forced', async () => {
	const agent = await herdrAgent({screen: plain('claude-permission-bash')});
	expect(
		await submitPrompt(agent.runtime, space, 'hello', {
			force: true,
			lock: lock(),
		}),
	).toBe('prompt');
	expect(agent.sent).toStrictEqual([]);
});

test('a plain-text box is never taken for a draft: hc waits out a person typing', async () => {
	const agent = await herdrAgent({screen: plain('claude-draft')});
	expect(
		await submitPrompt(agent.runtime, space, 'hello', {lock: lock()}),
	).toBe('sent');
});

// hc types and submits in one call, and its captures carry no styles.
test("under herdr-core too, a send into Claude's /model picker types nothing", async () => {
	const claude = async (screen: string) => {
		const agent = await herdrAgent({
			screen,
			status: {state: 'idle', app: 'claude-code'},
			reported: true,
		});
		const result = await submitPrompt(agent.runtime, space, 'hello', {
			lock: lock(),
			async sleep() {},
		});
		return {result, sent: agent.sent.map(({text}) => text)};
	};

	expect(await claude(plain('claude-357-model-picker'))).toStrictEqual({
		result: 'no-composer',
		sent: [],
	});
	expect(await claude(plain('claude-idle'))).toStrictEqual({
		result: 'sent',
		sent: ['hello'],
	});
});

test('two sends to one agent at once go one after the other', async () => {
	const agent = await herdrAgent();
	const sharedLock = lock();
	await Promise.all([
		submitPrompt(agent.runtime, space, 'first', {lock: sharedLock}),
		submitPrompt(agent.runtime, space, 'second', {lock: sharedLock}),
	]);
	const firstSend = agent.methods.indexOf('terminal.send');
	const secondRead = agent.methods.lastIndexOf('terminal.read');
	expect(agent.sent.map(sent => sent.text).sort()).toStrictEqual([
		'first',
		'second',
	]);
	expect(firstSend < secondRead).toBe(true);
});

test('a send to a space with no agent sends nothing', async () => {
	const agent = await herdrAgent();
	expect(
		await submitPrompt(agent.runtime, {...space, key: 'STA-2'}, 'hello', {
			lock: lock(),
		}),
	).toBe('no-session');
	expect(
		await pressAgentKeys(agent.runtime, {...space, key: 'STA-2'}, keys('q')),
	).toStrictEqual({kind: 'no-session'});
	expect(agent.sent).toStrictEqual([]);
});

test('under tmux, typed answer text is pasted as text, never pressed as a key', async () => {
	const calls: string[][] = [];
	const pasted: string[] = [];
	const runner: OuterTmuxRunner = (args, input) => {
		calls.push([...args]);
		if (input !== undefined) pasted.push(input);
		return {status: 0, stdout: ''};
	};

	const {runtime} = await tmuxBackendOver(
		idowIdentities(space.repo, () => [space.key]),
		runner,
	);
	expect(await typeAnswerText(runtime, space, 'Enter')).toBe('sent');
	expect(pasted).toStrictEqual(['Enter']);
	expect(calls.some(args => args[0] === 'send-keys')).toBe(false);
});

test('a send or a press to an unreachable runtime says it is unavailable, not that it failed', async () => {
	const runtime = unreachableHerdrRuntime();
	const unavailable = {
		kind: 'unavailable' as const,
		reason: expect.stringContaining('hc is not installed'),
	};
	expect(
		await submitPrompt(runtime, space, 'hello', {lock: lock()}),
	).toStrictEqual(unavailable);
	expect(await pressAgentKeys(runtime, space, keys('Escape'))).toStrictEqual(
		unavailable,
	);
});
