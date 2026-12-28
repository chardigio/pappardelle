// Routing a space message (pappardelle-vslo): each receiving harness's own
// channel when it can take the message, typing otherwise, and never both.

import {existsSync, mkdirSync, readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {recordAgentSessions, testState} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {
	agentEndpoint,
	agyBrainDir,
	type ChannelRun,
	type ChannelRunResult,
} from './agent-endpoint.ts';
import {parseAgentScreen} from './agent-screen.ts';
import type {AgentState, AgentStateReport} from './agent-state.ts';
import {channelFor} from './space-message-channels.ts';
import {deliverSpaceMessage, formatSpaceMessage} from './space-message.ts';
import type {SendOutcome} from './schedule.ts';
import {stateDbPath} from './state-db.ts';

const AGENT_PID = 4242;
const STARTED = 'Tue Dec  1 22:35:28 2026';
const LIVE = new Map([[AGENT_PID, {started: STARTED}]]);

function report(state: AgentState, screen = ''): AgentStateReport {
	return {
		key: 'STA-1',
		state,
		app: null,
		status: null,
		permission: null,
		question: null,
		prompt: null,
		usageLimit: null,
		codexDialog: null,
		agyDialog: null,
		composer: state === 'draft' ? 'half a thought' : null,
		screen,
	};
}

type Call = {
	executable: string;
	args: readonly string[];
	env: NodeJS.ProcessEnv;
	cwd: string;
};

/** A side-command runner that answers each call in turn and records it. */
function runner(...answers: ChannelRunResult[]): {
	run: ChannelRun;
	calls: Call[];
} {
	const calls: Call[] = [];
	return {
		calls,
		async run(executable, args, {env, cwd}) {
			calls.push({executable, args, env, cwd});
			const answer = answers.shift();
			if (!answer)
				throw new Error(`unexpected call: ${executable} ${args.join(' ')}`);
			return answer;
		},
	};
}

const ok = (stdout = ''): ChannelRunResult => ({
	kind: 'exited',
	code: 0,
	stdout,
	stderr: '',
});

/** The space's agent session, as the agent's hook recorded it. */
async function recorded(session?: {
	sessionId: string;
	pid: number;
	started: string;
}) {
	const state = await testState({spaces: ['STA-1']});
	if (session) {
		recordAgentSessions(stateDbPath(state.stateDir), state.repo, 'STA-1', {
			agent: session,
		});
	}

	return state.daos.agentSessions.sessionRecord('STA-1', 'agent');
}

async function message(options: {
	command: string;
	args?: string;
	env?: Record<string, string>;
	state?: AgentState;
	screen?: string;
	session?: {sessionId: string; pid: number; started: string};
	run?: ChannelRun;
	cwd?: string;
	baseEnv?: NodeJS.ProcessEnv;
}) {
	const typed: string[] = [];
	const channel = channelFor(
		agentEndpoint({
			profile: {
				command: options.command,
				args: options.args ?? '',
				env: options.env ?? {},
			},
			session: await recorded(options.session),
			processes: () => LIVE,
			cwd: options.cwd ?? '/work/STA-1',
			sharesOpencodeDirectory: () => false,
			turn: null,
			baseEnv: options.baseEnv ?? {PATH: '/usr/bin', HOME: '/home/me'},
		}),
		'main',
		options.run,
	);
	const outcome = await deliverSpaceMessage(
		report(options.state ?? 'working', options.screen),
		formatSpaceMessage('main', 'please rebase'),
		{
			channel,
			async send(body): Promise<SendOutcome> {
				typed.push(body);
				return 'sent';
			},
		},
	);
	return {outcome, typed};
}

const BODY = '[from @main] please rebase (reply to @main with space_message)';
const OWNED = {sessionId: 'thread-1', pid: AGENT_PID, started: STARTED};

test('a message is tagged with its sender and the way to reply, so it never reads as a command', () => {
	expect(formatSpaceMessage('STA-2', '/clear')).toBe(
		'[from @STA-2] /clear (reply to @STA-2 with space_message)',
	);
});

test('a Codex space whose running agent recorded its session gets the message through codex queue, with the profile environment', async () => {
	const {run, calls} = runner(ok());
	const {outcome, typed} = await message({
		command: 'env CODEX_HOME=/homes/cmd codex',
		env: {OPENAI_BASE_URL: 'http://proxy'},
		session: OWNED,
		run,
		baseEnv: {PATH: '/usr/bin', TMUX: '/tmp/x', PAPPARDELLE_SPACE: 'main'},
	});
	expect(outcome).toStrictEqual({kind: 'delivered', channel: 'codex-queue'});
	expect(typed).toStrictEqual([]);
	expect(calls).toHaveLength(1);
	expect(calls[0]!.executable).toBe('codex');
	expect(calls[0]!.args).toStrictEqual([
		'queue',
		'--thread',
		'thread-1',
		'--message',
		BODY,
	]);
	expect(calls[0]!.cwd).toBe('/work/STA-1');
	expect(calls[0]!.env).toStrictEqual({
		PATH: '/usr/bin',
		CODEX_HOME: '/homes/cmd',
		OPENAI_BASE_URL: 'http://proxy',
	});
});

test('codex queue runs with the home the shell gave the agent for a ~ in its command', async () => {
	for (const [env, home] of [
		[{}, '/home/me'],
		[{HOME: '/homes/work'}, '/homes/work'],
	] as const) {
		const {run, calls} = runner(ok());
		await message({
			command: 'CODEX_HOME=~/.codex-work ~/bin/codex',
			env,
			session: OWNED,
			run,
		});
		expect(calls[0]!.executable).toBe(`${home}/bin/codex`);
		expect(calls[0]!.env['CODEX_HOME']).toBe(`${home}/.codex-work`);
	}
});

test("CODEX_HOME set only in the profile's env reaches codex queue", async () => {
	const {run, calls} = runner(ok());
	await message({
		command: 'codex',
		env: {CODEX_HOME: '/homes/env'},
		session: OWNED,
		run,
	});
	expect(calls[0]!.env['CODEX_HOME']).toBe('/homes/env');
});

test('a Codex record from an agent process that is gone, or none at all, is typed instead', async () => {
	for (const session of [
		{sessionId: 'old', pid: AGENT_PID, started: 'Mon Nov 30 09:00:00 2026'},
		{sessionId: 'old', pid: 999, started: STARTED},
		undefined,
	]) {
		const {run, calls} = runner();
		const {outcome, typed} = await message({command: 'codex', session, run});
		expect(outcome).toStrictEqual({kind: 'sent', fallback: null});
		expect(typed).toStrictEqual([BODY]);
		expect(calls).toStrictEqual([]);
	}
});

test('a codex that cannot run queue is typed into, since nothing was queued', async () => {
	for (const answer of [
		{kind: 'spawn-error', message: 'ENOENT'},
		{
			kind: 'exited',
			code: 2,
			stdout: '',
			stderr: "error: unexpected argument '--thread' found",
		},
	] satisfies ChannelRunResult[]) {
		const {run} = runner(answer);
		const {outcome, typed} = await message({
			command: 'codex',
			session: OWNED,
			run,
		});
		expect(outcome).toMatchObject({
			kind: 'sent',
			fallback: {channel: 'codex-queue'},
		});
		expect(typed).toStrictEqual([BODY]);
	}
});

test('a codex queue that fails or times out is reported and never typed as well', async () => {
	for (const answer of [
		{kind: 'exited', code: 1, stdout: '', stderr: 'thread not found'},
		{kind: 'timed-out'},
	] satisfies ChannelRunResult[]) {
		const {run} = runner(answer);
		const {outcome, typed} = await message({
			command: 'codex',
			session: OWNED,
			run,
		});
		expect(outcome).toMatchObject({
			kind: 'channel-failed',
			channel: 'codex-queue',
		});
		expect(typed).toStrictEqual([]);
	}
});

// The home screen after /new, as the state reader gives it: the box's grey
// placeholder is left out, so only the logo tells it apart.
const OPENCODE_HOME = parseAgentScreen(
	agentScreenFixture('opencode-placeholder'),
	new Date(),
	{styled: true},
).lines.join('\n');

const SERVICE = ok('http://127.0.0.1:49374\n');

test('a Codex space idle after an interrupted turn is typed into, since Codex holds its queue until someone types', async () => {
	const interrupted = [
		'• Ran sleep 20',
		'',
		'■ Conversation interrupted - use /feedback if something went wrong',
		'',
		'› ',
	].join('\n');
	for (const state of ['idle', 'draft'] satisfies AgentState[]) {
		const {run, calls} = runner();
		const {outcome, typed} = await message({
			command: 'codex',
			session: OWNED,
			run,
			state,
			screen: interrupted,
		});
		expect(outcome).toMatchObject({kind: 'sent'});
		expect(typed).toStrictEqual([BODY]);
		expect(calls).toStrictEqual([]);
	}

	const resumed = runner(ok());
	const after = await message({
		command: 'codex',
		session: OWNED,
		run: resumed.run,
		state: 'idle',
		screen: `${interrupted}carry on\n• Done\n› `,
	});
	expect(after.outcome).toStrictEqual({
		kind: 'delivered',
		channel: 'codex-queue',
	});
});

test('a message to a Codex showing a new conversation is typed into it, not queued for the one before', async () => {
	const screenOf = (name: string) =>
		parseAgentScreen(agentScreenFixture(name), new Date(), {
			styled: true,
		}).lines.join('\n');
	for (const name of [
		'codex-179-cleared',
		'codex-179-cleared-command-center',
	]) {
		const cleared = runner();
		const {outcome, typed} = await message({
			command: 'codex',
			session: OWNED,
			run: cleared.run,
			state: 'idle',
			screen: screenOf(name),
		});
		expect(outcome, name).toMatchObject({kind: 'sent'});
		expect(typed).toStrictEqual([BODY]);
		expect(cleared.calls).toStrictEqual([]);
	}

	const prompted = runner(ok());
	const after = await message({
		command: 'codex',
		session: OWNED,
		run: prompted.run,
		state: 'idle',
		screen: screenOf('codex-179-first-turn'),
	});
	expect(after.outcome).toStrictEqual({
		kind: 'delivered',
		channel: 'codex-queue',
	});
});

test('a codex queue to a thread Codex no longer has is typed instead, since nothing was queued', async () => {
	const {run} = runner({
		kind: 'exited',
		code: 1,
		stdout: '',
		stderr: 'Error: no rollout found for thread id thread-1',
	});
	const {outcome, typed} = await message({
		command: 'codex',
		session: OWNED,
		run,
	});
	expect(outcome).toMatchObject({kind: 'sent'});
	expect(typed).toStrictEqual([BODY]);
});

test("an OpenCode space's latest-viewed session in its own directory gets the message, queued", async () => {
	const cwd = tempDir('space-message-oc-');
	const other = tempDir('space-message-oc-other-');
	const listing = JSON.stringify({
		data: [
			{id: 'ses_other', location: {directory: other}, time: {viewed: 900}},
			{id: 'ses_old', location: {directory: cwd}, time: {viewed: 100}},
			{id: 'ses_now', location: {directory: cwd}, time: {viewed: 500}},
		],
	});
	const {run, calls} = runner(SERVICE, ok(listing), ok('{"data":{}}'));
	const {outcome, typed} = await message({command: 'opencode2', run, cwd});
	expect(outcome).toStrictEqual({kind: 'delivered', channel: 'opencode-api'});
	expect(typed).toStrictEqual([]);
	expect(calls.map(call => call.args.slice(0, 3))).toStrictEqual([
		['service', 'status'],
		['api', 'GET', '/api/session'],
		['api', 'POST', '/api/session/ses_now/prompt'],
	]);
	expect(JSON.parse(calls[2]!.args[4]!)).toStrictEqual({
		text: BODY,
		delivery: 'queue',
		metadata: {pappardelleFrom: 'main'},
	});
});

test('OpenCode with no service running, or no session in the space, is typed into, and no service is started', async () => {
	const cwd = tempDir('space-message-oc-');
	for (const answers of [
		[ok('stopped\n')],
		[
			SERVICE,
			ok(
				JSON.stringify({
					data: [{id: 'ses_x', location: {directory: '/elsewhere'}}],
				}),
			),
		],
	] satisfies ChannelRunResult[][]) {
		const {run, calls} = runner(...answers);
		const {outcome, typed} = await message({command: 'opencode2', run, cwd});
		expect(outcome).toMatchObject({kind: 'sent'});
		expect(typed).toStrictEqual([BODY]);
		expect(calls.map(call => call.args[0])).toStrictEqual(
			answers.length === 1 ? ['service'] : ['service', 'api'],
		);
	}
});

test('an OpenCode TUI on its own server, or on its home screen after /new, is typed into without asking the service', async () => {
	for (const options of [
		{args: '--standalone'},
		{args: '--server http://127.0.0.1:4096'},
		{screen: OPENCODE_HOME},
	]) {
		const {run, calls} = runner();
		const {outcome, typed} = await message({
			command: 'opencode2',
			run,
			...options,
		});
		expect(outcome).toMatchObject({kind: 'sent'});
		expect(typed).toStrictEqual([BODY]);
		expect(calls).toStrictEqual([]);
	}
});

test('an OpenCode prompt the service turns down is typed instead; one that fails otherwise is reported and never typed as well', async () => {
	const cwd = tempDir('space-message-oc-');
	const listing = JSON.stringify({
		data: [{id: 'ses_1', location: {directory: cwd}}],
	});
	const rejected = runner(SERVICE, ok(listing), {
		kind: 'exited',
		code: 1,
		stdout:
			'{"_tag":"SessionNotFoundError","message":"Session not found: ses_1"}\nHTTP 404 Not Found\n',
		stderr: '',
	});
	const sentInstead = await message({
		command: 'opencode2',
		run: rejected.run,
		cwd,
	});
	expect(sentInstead.outcome).toMatchObject({kind: 'sent'});
	expect(sentInstead.typed).toStrictEqual([BODY]);

	const broken = runner(SERVICE, ok(listing), {
		kind: 'exited',
		code: 1,
		stdout: '{"message":"Internal error"}\nHTTP 500 Internal Server Error\n',
		stderr: '',
	});
	const {outcome, typed} = await message({
		command: 'opencode2',
		run: broken.run,
		cwd,
	});
	expect(outcome).toStrictEqual({
		kind: 'channel-failed',
		channel: 'opencode-api',
		detail: 'Internal error',
	});
	expect(typed).toStrictEqual([]);
});

function agyHome(conversation: string): string {
	const home = tempDir('space-message-agy-');
	mkdirSync(path.join(agyBrainDir(home), conversation), {recursive: true});
	return home;
}

function inbox(home: string, conversation: string) {
	const messages = path.join(
		agyBrainDir(home),
		conversation,
		'.system_generated',
		'messages',
	);
	const markers = readdirSync(path.join(messages, 'undelivered'));
	return {
		markers,
		messages: markers.map(
			id =>
				JSON.parse(
					readFileSync(path.join(messages, `${id}.json`), 'utf8'),
				) as Record<string, unknown>,
		),
	};
}

test('a working, blocked or drafting agy space gets the message in its inbox under the profile HOME, with nothing typed', async () => {
	for (const state of [
		'working',
		'permission',
		'draft',
	] satisfies AgentState[]) {
		const home = agyHome('conv-1');
		const {outcome, typed} = await message({
			command: 'agy',
			env: {HOME: home},
			state,
			session: {...OWNED, sessionId: 'conv-1'},
		});
		expect(outcome).toStrictEqual({kind: 'delivered', channel: 'agy-inbox'});
		expect(typed).toStrictEqual([]);
		const {markers, messages} = inbox(home, 'conv-1');
		expect(markers).toHaveLength(1);
		expect(messages[0]).toMatchObject({
			id: markers[0],
			recipient: 'conv-1',
			sender: 'pappardelle-main',
			priority: 'MESSAGE_PRIORITY_HIGH',
			content: BODY,
		});
		const staged = readdirSync(
			path.join(agyBrainDir(home), 'conv-1', '.system_generated'),
		);
		expect(staged.filter(name => name.endsWith('.tmp'))).toStrictEqual([]);
	}
});

test('an idle agy space is typed into, since a message in its inbox would not wake it', async () => {
	const home = agyHome('conv-1');
	const {outcome, typed} = await message({
		command: 'agy',
		env: {HOME: home},
		state: 'idle',
		session: {...OWNED, sessionId: 'conv-1'},
	});
	expect(outcome).toMatchObject({kind: 'sent'});
	expect(typed).toStrictEqual([BODY]);
	expect(
		existsSync(
			path.join(agyBrainDir(home), 'conv-1', '.system_generated', 'messages'),
		),
	).toBe(false);
});

test("an agy record from an agent that is gone, or a conversation agy doesn't have, is typed into", async () => {
	const home = agyHome('conv-1');
	for (const session of [
		{sessionId: 'conv-1', pid: 999, started: STARTED},
		{...OWNED, sessionId: 'conv-missing'},
	]) {
		const {outcome, typed} = await message({
			command: 'agy',
			env: {HOME: home},
			session,
		});
		expect(outcome).toMatchObject({kind: 'sent'});
		expect(typed).toStrictEqual([BODY]);
	}
});

test('Claude and Pi spaces are typed into', async () => {
	for (const command of ['claude', 'pi']) {
		const {run, calls} = runner();
		const {outcome, typed} = await message({command, session: OWNED, run});
		expect(outcome).toMatchObject({kind: 'sent'});
		expect(typed).toStrictEqual([BODY]);
		expect(calls).toStrictEqual([]);
	}
});

test('an exited agent or a missing session refuses, with nothing run, written or typed', async () => {
	for (const [state, reason] of [
		['exited', 'exited'],
		['no_session', 'no-session'],
	] as const) {
		const home = agyHome('conv-1');
		const {run, calls} = runner();
		for (const command of ['codex', 'agy']) {
			const {outcome, typed} = await message({
				command,
				env: {HOME: home},
				state,
				session: {...OWNED, sessionId: 'conv-1'},
				run,
			});
			expect(outcome).toStrictEqual({kind: 'refused', reason, fallback: null});
			expect(typed).toStrictEqual([]);
		}

		expect(calls).toStrictEqual([]);
		expect(
			existsSync(path.join(agyBrainDir(home), 'conv-1', '.system_generated')),
		).toBe(false);
	}
});
