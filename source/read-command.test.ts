import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {recordAgentSessions, testState} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {stateDbPath} from './state-db.ts';
import type {PappardelleConfig} from './config.ts';
import {
	formatTurns,
	parseTurns,
	readRecentTurns,
	runReadCommand,
	turnsJson,
} from './read-command.ts';
import {
	claudeProjectDir,
	extractRecapFromJsonl,
	type SpaceState,
} from './space-state.ts';

const jsonl = (...entries: unknown[]) =>
	entries.map(entry => JSON.stringify(entry)).join('\n');

const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
	type: 'user',
	timestamp: '2026-10-17T12:00:00.000Z',
	message: {content},
	...extra,
});
const assistant = (content: unknown) => ({
	type: 'assistant',
	message: {content},
});

test('a turn is a typed prompt and the assistant text after it', () => {
	const turns = parseTurns(
		jsonl(
			user('fix the tests'),
			assistant([{type: 'text', text: 'Looking.'}, {type: 'tool_use'}]),
			user([{type: 'tool_result', content: 'ok'}]),
			assistant([{type: 'text', text: 'Fixed.'}]),
			user([{type: 'text', text: 'ship it'}]),
			assistant('Shipped.'),
		),
	);
	expect(turns).toStrictEqual([
		{
			prompt: 'fix the tests',
			ts: '2026-10-17T12:00:00.000Z',
			replies: ['Looking.', 'Fixed.'],
		},
		{prompt: 'ship it', ts: '2026-10-17T12:00:00.000Z', replies: ['Shipped.']},
	]);
});

test('injected meta text, sidechains, other entry types and bad lines are skipped', () => {
	const turns = parseTurns(
		[
			JSON.stringify(user('real prompt')),
			JSON.stringify(
				user([{type: 'text', text: 'skill body'}], {isMeta: true}),
			),
			JSON.stringify(user('subagent', {isSidechain: true})),
			JSON.stringify({type: 'custom-title', customTitle: 'x'}),
			'not json',
			'',
		].join('\n'),
	);
	expect(turns.map(turn => turn.prompt)).toStrictEqual(['real prompt']);
});

test('assistant text before any prompt has no turn to join', () => {
	expect(parseTurns(jsonl(assistant('hello')))).toStrictEqual([]);
});

test('prompts and replies are cut at 500 characters', () => {
	const long = 'x'.repeat(800);
	const [turn] = parseTurns(jsonl(user(long), assistant(long)));
	expect(turn!.prompt.length).toBe(500);
	expect(turn!.replies[0]!.length).toBe(500);
});

test('text and JSON output keep only the last N turns', () => {
	const turns = parseTurns(
		jsonl(user('one'), assistant('a'), user('two'), assistant('b')),
	);
	const text = formatTurns('STA-1', turns, 1);
	expect(text.startsWith('STA-1: 2 turns, last 1')).toBe(true);
	expect(text.includes('one')).toBe(false);
	expect(text).toMatch(/user: two\n {2}assistant: b$/);
	expect(turnsJson('STA-1', turns, 1)).toStrictEqual({
		issueKey: 'STA-1',
		totalTurns: 2,
		turns: turns.slice(-1),
	});
});

test('parseTurns extracts agy USER_INPUT and PLANNER_RESPONSE replies and skips noise', () => {
	const turns = parseTurns(
		jsonl(
			{
				step_index: 0,
				source: 'SYSTEM',
				type: 'SYSTEM_MESSAGE',
				created_at: '2026-11-24T10:00:00Z',
				content: 'system instructions',
			},
			{
				step_index: 1,
				source: 'MODEL',
				type: 'PLANNER_RESPONSE',
				created_at: '2026-11-24T10:00:01Z',
				content: 'stray before prompt',
			},
			{
				step_index: 2,
				source: 'USER_EXPLICIT',
				type: 'USER_INPUT',
				created_at: '2026-11-24T10:01:00Z',
				content:
					'<USER_REQUEST>\nfix the tests\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
			},
			{
				step_index: 3,
				source: 'MODEL',
				type: 'PLANNER_RESPONSE',
				created_at: '2026-11-24T10:01:05Z',
				thinking: 'hmm',
				tool_calls: [{name: 'run_command'}],
			},
			{
				step_index: 4,
				source: 'MODEL',
				type: 'GENERIC',
				created_at: '2026-11-24T10:01:06Z',
				content: 'tool output',
			},
			{
				step_index: 5,
				source: 'MODEL',
				type: 'PLANNER_RESPONSE',
				created_at: '2026-11-24T10:01:10Z',
				content: 'Fixed them.',
			},
			{
				step_index: 6,
				source: 'USER_EXPLICIT',
				type: 'USER_INPUT',
				created_at: '2026-11-24T10:02:00Z',
				content: `<USER_REQUEST>\n${'a'.repeat(700)}`,
			},
			{
				step_index: 7,
				source: 'MODEL',
				type: 'PLANNER_RESPONSE',
				created_at: '2026-11-24T10:02:05Z',
				content: 'b'.repeat(700),
			},
			'not json',
		),
		'agy',
	);
	expect(turns.length).toBe(2);
	expect(turns[0]).toStrictEqual({
		prompt: 'fix the tests',
		ts: '2026-11-24T10:01:00Z',
		replies: ['Fixed them.'],
	});
	expect(turns[1]!.prompt.length).toBe(500);
	expect(turns[1]!.replies[0]!.length).toBe(500);
});

async function readFixture(issueKey: string, config: PappardelleConfig | null) {
	const home = tempDir('read-');
	const worktree = path.join(home, 'wt', issueKey);
	const {daos, stateDir} = await testState({home});
	const {spaceState, agentSessions} = daos;
	const staleClaude = path.join(
		claudeProjectDir(worktree, path.join(home, '.claude', 'projects')),
		'old.jsonl',
	);
	fs.mkdirSync(path.dirname(staleClaude), {recursive: true});
	fs.writeFileSync(staleClaude, jsonl(user('stale claude'), assistant('nope')));

	const run = async () => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runReadCommand({
			issueKey,
			worktree,
			spaceState,
			agentSessions,
			config,
			home,
			turns: 5,
			json: true,
			out: line => out.push(line),
			err: line => err.push(line),
		});
		return {code, out, err};
	};

	const setProfile = async (
		agentProfile: NonNullable<SpaceState['agentProfile']>,
	) => spaceState.write(issueKey, {agentProfile});

	const recordSession = (agentProfile: string, sessionId: string) => {
		recordAgentSessions(stateDbPath(stateDir), 'repo', issueKey, {
			[agentProfile]: {sessionId, pid: 10},
		});
	};

	return {home, run, setProfile, recordSession};
}

test('runReadCommand reads agy transcript.jsonl and never falls back to stale Claude logs', async () => {
	const config: PappardelleConfig = {
		version: 1,
		team_prefix: 'STA',
		agent_profiles: {argon: {command: 'agy'}},
		profiles: {dev: {display_name: 'Dev'}},
	};
	const f = await readFixture('STA-9', config);
	await f.setProfile({name: 'argon', isClaude: false});

	// Before agy records a conversationId or transcript, must fail instead of reading Claude's log.
	expect(await f.run()).toMatchObject({
		code: 1,
		err: ['No conversation log for STA-9'],
	});

	f.recordSession('argon', 'conv-agy-1');
	expect(await f.run()).toMatchObject({code: 1});

	const agyLog = path.join(
		f.home,
		'.gemini',
		'antigravity-cli',
		'brain',
		'conv-agy-1',
		'.system_generated',
		'logs',
		'transcript.jsonl',
	);
	fs.mkdirSync(path.dirname(agyLog), {recursive: true});
	fs.writeFileSync(
		agyLog,
		jsonl(
			{
				type: 'USER_INPUT',
				source: 'USER_EXPLICIT',
				created_at: '2026-11-24T12:00:00Z',
				content: '<USER_REQUEST>\nhello agy\n</USER_REQUEST>',
			},
			{
				type: 'PLANNER_RESPONSE',
				source: 'MODEL',
				created_at: '2026-11-24T12:00:05Z',
				content: 'hello human',
			},
		),
	);

	const result = await f.run();
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out.join('\n'))).toStrictEqual({
		issueKey: 'STA-9',
		totalTurns: 1,
		turns: [
			{
				prompt: 'hello agy',
				ts: '2026-11-24T12:00:00Z',
				replies: ['hello human'],
			},
		],
	});
	expect(await extractRecapFromJsonl(agyLog, 'agy')).toStrictEqual({
		lastPrompt: 'hello agy',
		lastAssistantExcerpt: 'hello human',
	});
});

test('runReadCommand does not fall back to stale Claude logs for Codex or custom non-Claude spaces', async () => {
	const f = await readFixture('STA-10', null);
	for (const agentProfile of [
		{name: 'codex', isClaude: false},
		{name: 'custom-agent', isClaude: false},
	]) {
		await f.setProfile(agentProfile);
		expect(await f.run()).toMatchObject({
			code: 1,
			err: ['No conversation log for STA-10'],
		});
	}
});

test('a long transcript is read back from its end, and says it is partial', async () => {
	const dir = tempDir('papp-read-');
	const file = path.join(dir, 'long.jsonl');
	const filler = 'x'.repeat(2000);
	const lines: unknown[] = [];
	for (let i = 0; i < 1500; i++) {
		lines.push(user(`prompt ${i}`), assistant([{type: 'text', text: filler}]));
	}

	fs.writeFileSync(file, jsonl(...lines));
	expect(fs.statSync(file).size).toBeGreaterThan(3 * 1024 * 1024);
	const {turns, complete} = await readRecentTurns(file, 2);
	expect(complete).toBe(false);
	expect(turns.at(-1)!.prompt).toBe('prompt 1499');
	expect(turns.at(-2)!.prompt).toBe('prompt 1498');
	expect(formatTurns('trotbot', turns, 2, complete).split('\n')[0]).toBe(
		'trotbot: last 2 turns',
	);
	expect('totalTurns' in turnsJson('trotbot', turns, 2, complete)).toBe(false);
});

test('a short transcript is read whole', async () => {
	const dir = tempDir('papp-read-');
	const file = path.join(dir, 'short.jsonl');
	fs.writeFileSync(file, jsonl(user('one'), assistant('a'), user('two')));
	const {turns, complete} = await readRecentTurns(file, 5);
	expect(complete).toBe(true);
	expect(turns.map(turn => turn.prompt)).toEqual(['one', 'two']);
});

test("a partner is read from its own transcript, never from its folder's newest one", async () => {
	const dir = tempDir('papp-read-');
	const own = path.join(dir, 'own.jsonl');
	fs.writeFileSync(own, jsonl(user('for the bot'), assistant('bot reply')));
	const out: string[] = [];
	const read = (partnerTranscript: string | null) =>
		runReadCommand({
			issueKey: 'trotbot',
			worktree: dir,
			claudeProjectsDir: dir,
			partnerTranscript,
			turns: 1,
			json: false,
			out: text => out.push(text),
			err: text => out.push(`err ${text}`),
		});
	expect(await read(own)).toBe(0);
	expect(out[0]).toContain('user: for the bot');
	// A partner with no recorded session reads nothing.
	expect(await read(null)).toBe(1);
	expect(out[1]).toBe('err No conversation log for trotbot');
});
