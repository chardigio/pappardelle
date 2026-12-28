import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {promptsContract} from '../test/helpers/prompts-contract.ts';
import {TEST_REAL_CODEX} from '../test/helpers/test-run-env.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import type {ShownPrompt} from './agent-prompts.ts';
import {parseAgentScreen} from './agent-screen.ts';
import {codexPrompts} from './codex-prompts.ts';
import type {PendingPrompt} from './pending-prompt.ts';

const THREAD = '01a2670b-1967-7db1-bf07-019967747651';
const recorded = (name: string) =>
	JSON.parse(
		readFileSync(`test/fixtures/agent-prompts/${name}.json`, 'utf8'),
	) as {method: string; id: number; params: Record<string, unknown>};
const nothingShown: ShownPrompt = {permission: null, question: null};

function shown(name: string): ShownPrompt {
	const screen = parseAgentScreen(agentScreenFixture(name), new Date(0), {
		styled: true,
	});
	return {permission: screen.permission, question: screen.question};
}

// The shape of `item/tool/requestUserInput` in Codex's generated protocol
// types: Codex 0.177 offers its model no blocking question, so none was
// recorded.
const USER_INPUT = {
	method: 'item/tool/requestUserInput',
	id: 0,
	params: {
		threadId: THREAD,
		turnId: '01a2670c-0000-7000-8000-000000000001',
		itemId: 'call-1',
		isBlocking: true,
		autoResolutionMs: null,
		questions: [
			{
				id: 'color',
				header: 'Color',
				question: 'Which color?',
				isOther: true,
				isSecret: false,
				options: [
					{label: 'Red', description: 'Warm'},
					{label: 'Blue', description: 'Cool'},
				],
			},
			{
				id: 'size',
				header: 'Size',
				question: 'Which size?',
				isOther: false,
				isSecret: false,
				options: [{label: 'Small', description: ''}],
			},
		],
	},
};

type Frame = {
	id?: number | string;
	method?: string;
	params?: unknown;
	result?: unknown;
};

/**
 * A Codex daemon on a unix socket: it has `loaded` threads, and on a resume
 * replays `pending` after a reply saying whether the thread waits. An answer
 * to a replayed request is resolved unless `resolves` is false.
 */
function daemon({
	loaded = [THREAD],
	pending = [] as Frame[],
	waiting = pending.length > 0,
	resolves = true,
}: {
	loaded?: string[];
	pending?: Frame[];
	waiting?: boolean;
	resolves?: boolean;
} = {}) {
	const socket = path.join(tempDir('codex-'), 's.sock');
	const received: Frame[] = [];
	const server = Bun.serve({
		unix: socket,
		fetch(request, server) {
			return server.upgrade(request)
				? undefined
				: new Response('no upgrade', {status: 400});
		},
		websocket: {
			message(ws, message) {
				const frame = JSON.parse(String(message)) as Frame;
				received.push(frame);
				const reply = (result: unknown) => {
					ws.send(JSON.stringify({id: frame.id, result}));
				};

				switch (frame.method) {
					case 'initialize': {
						reply({userAgent: 'fake'});
						break;
					}

					case 'thread/loaded/list': {
						reply({data: loaded, nextCursor: null});
						break;
					}

					case 'thread/resume': {
						reply({
							thread: {
								id: THREAD,
								status: {
									type: 'active',
									activeFlags: waiting ? ['waitingOnApproval'] : [],
								},
							},
						});
						for (const each of pending) ws.send(JSON.stringify(each));
						break;
					}

					case undefined: {
						if (resolves)
							ws.send(
								JSON.stringify({
									method: 'serverRequest/resolved',
									params: {threadId: THREAD, requestId: frame.id},
								}),
							);
						break;
					}

					default: {
						break;
					}
				}
			},
		},
	});
	teardown(async () => server.stop(true));
	return {
		prompts: codexPrompts({socket, threadId: THREAD}),
		methods: () => received.map(frame => frame.method ?? 'answer'),
		answers: () => received.filter(frame => frame.method === undefined),
	};
}

test("a command approval is the bare command in its cwd, described by Codex's reason", async () => {
	const {prompts} = daemon({pending: [recorded('codex-command-approval')]});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'approval',
			source: {
				kind: 'structured',
				from: 'codex-daemon',
				id: 'exec-c2e9e5a8-0508-4a71-b084-661062905d68',
			},
			tool: 'Bash command',
			subagent: null,
			description: 'May I run the requested command to create or update b.txt?',
			action: {
				kind: 'command',
				command: 'touch b.txt',
				cwd: '/Users/someone/project',
				joined: null,
			},
		},
	});
});

test('a command approval for another command than the screen shows is unmatched', async () => {
	const {prompts} = daemon({pending: [recorded('codex-command-approval')]});
	expect(await prompts.read(shown('codex-permission-command'))).toEqual({
		kind: 'unmatched',
		reason: 'no pending request is the one on screen',
	});
});

test('a file change takes its files from the screen, which alone names them', async () => {
	const {prompts} = daemon({pending: [recorded('codex-file-change-approval')]});
	const screen = shown('codex-permission-patch');
	const read = await prompts.read(screen);
	expect(
		read.kind === 'prompt' &&
			read.prompt.kind === 'approval' &&
			read.prompt.action,
	).toEqual({kind: 'files', files: screen.permission!.files!, reading: false});
	expect(screen.permission!.files!.map(file => path.basename(file))).toEqual([
		'README.md',
		'greet.js',
	]);
	const unseen = await prompts.read(nothingShown);
	expect(
		unseen.kind === 'prompt' &&
			unseen.prompt.kind === 'approval' &&
			unseen.prompt.action.kind,
	).toBe('unreadable');
});

test('a file change whose list is cut off on screen is not read from the files that show', async () => {
	const {prompts} = daemon({pending: [recorded('codex-file-change-approval')]});
	expect(
		await prompts.read(shown('codex-179-permission-patch-cut')),
	).toMatchObject({kind: 'unmatched'});
});

test('a file change whose path wraps on screen is not read from it', async () => {
	const {prompts} = daemon({pending: [recorded('codex-file-change-approval')]});
	const screen = shown('codex-permission-patch');
	const files = screen.permission!.files!.map(file =>
		file.replace('/repo/', '/repo/\n'),
	);
	expect(
		await prompts.read({
			...screen,
			permission: {...screen.permission!, files},
		}),
	).toMatchObject({kind: 'unmatched'});
});

test('an MCP tool approval is a call, known by its turn, server and tool', async () => {
	const {prompts} = daemon({pending: [recorded('codex-mcp-elicitation')]});
	const read = await prompts.read(nothingShown);
	expect(read.kind === 'prompt' && read.prompt).toMatchObject({
		source: {id: '01a26710-7ea5-7393-9d20-1a3ce2c2ce10/echo/shout'},
		tool: 'echo.shout',
		action: {kind: 'call', input: '{"text":"hi"}'},
	});
});

test('a question request is every question with its options', async () => {
	const {prompts} = daemon({pending: [USER_INPUT]});
	const read = await prompts.read(nothingShown);
	expect(read.kind === 'prompt' && read.prompt).toEqual({
		kind: 'question',
		source: {kind: 'structured', from: 'codex-daemon', id: 'call-1'},
		questions: [
			{
				header: 'Color',
				question: 'Which color?',
				options: [
					{label: 'Red', description: 'Warm'},
					{label: 'Blue', description: 'Cool'},
				],
				multiSelect: false,
				other: true,
			},
			{
				header: 'Size',
				question: 'Which size?',
				options: [{label: 'Small'}],
				multiSelect: false,
				other: false,
			},
		],
	});
});

test('a thread that waits on nothing has no prompt', async () => {
	const {prompts} = daemon();
	expect(await prompts.read(nothingShown)).toEqual({kind: 'none'});
});

test("a thread the daemon hasn't loaded is left alone", async () => {
	const {prompts, methods} = daemon({loaded: []});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'unavailable',
		reason: "the Codex daemon hasn't loaded the space's thread",
	});
	expect(methods()).not.toContain('thread/resume');
});

test("a thread that waits with no request replayed can't be read", async () => {
	const {prompts} = daemon({waiting: true});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'unavailable',
		reason: "the Codex daemon didn't send the request its thread waits on",
	});
});

test('Codex without its daemon is unavailable', async () => {
	const prompts = codexPrompts({
		socket: path.join(tempDir('codex-'), 'missing.sock'),
		threadId: THREAD,
	});
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'unavailable',
		reason: 'Codex runs without its app-server daemon',
	});
});

async function pendingPrompt(prompts: ReturnType<typeof codexPrompts>) {
	const read = await prompts.read(nothingShown);
	if (read.kind !== 'prompt') throw new Error(`no prompt: ${read.kind}`);
	return read.prompt;
}

test('an approval is answered on the replayed request: accept once, cancel to deny', async () => {
	const pending = [recorded('codex-command-approval')];
	const allowed = daemon({pending});
	const prompt = await pendingPrompt(allowed.prompts);
	expect(
		await allowed.prompts.reply!(prompt, {kind: 'approval', grant: 'once'}),
	).toEqual({kind: 'replied'});
	expect(allowed.answers()).toEqual([{id: 0, result: {decision: 'accept'}}]);

	const denied = daemon({pending});
	expect(
		await denied.prompts.reply!(prompt, {kind: 'approval', grant: 'deny'}),
	).toEqual({kind: 'replied'});
	expect(denied.answers()).toEqual([{id: 0, result: {decision: 'cancel'}}]);
});

test('an MCP tool approval is accepted as an elicitation', async () => {
	const {prompts, answers} = daemon({
		pending: [recorded('codex-mcp-elicitation')],
	});
	const prompt = await pendingPrompt(prompts);
	await prompts.reply!(prompt, {kind: 'approval', grant: 'once'});
	expect(answers()).toEqual([
		{id: 0, result: {action: 'accept', content: {}, _meta: null}},
	]);
});

test('every question is answered at once, typed text after the picks', async () => {
	const {prompts, answers} = daemon({pending: [USER_INPUT]});
	const prompt = await pendingPrompt(prompts);
	expect(
		await prompts.reply!(prompt, {
			kind: 'question',
			answers: [
				{picks: ['Blue'], text: 'navy'},
				{picks: ['Small'], text: null},
			],
		}),
	).toEqual({kind: 'replied'});
	expect(answers()).toEqual([
		{
			id: 0,
			result: {
				answers: {
					color: {answers: ['Blue', 'navy']},
					size: {answers: ['Small']},
				},
			},
		},
	]);
});

test('an answer naming no option of its question is refused unsent', async () => {
	const {prompts, answers} = daemon({pending: [USER_INPUT]});
	const prompt = await pendingPrompt(prompts);
	expect(
		await prompts.reply!(prompt, {
			kind: 'question',
			answers: [
				{picks: ['Green'], text: null},
				{picks: ['Small'], text: null},
			],
		}),
	).toEqual({kind: 'refused', reason: '"Green" isn\'t an option of Color'});
	expect(answers()).toEqual([]);
});

test('a prompt no longer pending is changed, and nothing is answered', async () => {
	const before = daemon({pending: [recorded('codex-command-approval')]});
	const prompt: PendingPrompt = await pendingPrompt(before.prompts);
	const after = daemon({pending: [recorded('codex-file-change-approval')]});
	expect(
		await after.prompts.reply!(prompt, {kind: 'approval', grant: 'once'}),
	).toEqual({kind: 'changed'});
	expect(after.answers()).toEqual([]);
});

test("an answer the daemon doesn't resolve is unavailable", async () => {
	const {prompts} = daemon({
		pending: [recorded('codex-command-approval')],
		resolves: false,
	});
	const prompt = await pendingPrompt(prompts);
	expect(
		await prompts.reply!(prompt, {kind: 'approval', grant: 'once'}),
	).toEqual({
		kind: 'unavailable',
		reason: "the Codex daemon didn't confirm the answer",
	});
}, 15_000);

test.skipIf(!process.env[TEST_REAL_CODEX])(
	'a real app-server speaks the protocol the client expects',
	async () => {
		const dir = tempDir('codex-real-');
		const socket = path.join(dir, 's.sock');
		const server = Bun.spawn(
			[
				process.env[TEST_REAL_CODEX]!,
				'app-server',
				'--listen',
				`unix://${socket}`,
			],
			{
				env: {...process.env, CODEX_HOME: dir},
				stdout: 'ignore',
				stderr: 'ignore',
			},
		);
		teardown(async () => {
			server.kill();
			await server.exited;
		});
		while (!existsSync(socket)) await Bun.sleep(100);
		const prompts = codexPrompts({socket, threadId: THREAD});
		expect(await prompts.read(nothingShown)).toEqual({
			kind: 'unavailable',
			reason: "the Codex daemon hasn't loaded the space's thread",
		});
	},
	30_000,
);

promptsContract('Codex', {
	from: 'codex-daemon',
	byApi: true,
	command: 'touch b.txt',
	async pendingCommand() {
		return daemon({pending: [recorded('codex-command-approval')]}).prompts;
	},
	async nothingPending() {
		return daemon().prompts;
	},
});
