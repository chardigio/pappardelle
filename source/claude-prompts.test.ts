import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {promptsContract} from '../test/helpers/prompts-contract.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import type {ShownPrompt} from './agent-prompts.ts';
import {parseAgentScreen} from './agent-screen.ts';
import {
	answerInClaudeTranscript,
	claudePrompts,
	unfinishedCalls,
} from './claude-prompts.ts';
import {fileCallsDao, type PendingCallsDao} from './pending-calls.ts';

const HOOKS = path.resolve('plugins/pappardelle/hooks');
const KEY = 'repo-STA-1';

function shown(name: string): ShownPrompt {
	const screen = parseAgentScreen(agentScreenFixture(name), new Date(0), {
		styled: true,
	});
	return {permission: screen.permission, question: screen.question};
}

const payload = (name: string) =>
	JSON.parse(
		readFileSync(`test/fixtures/agent-prompts/${name}.json`, 'utf8'),
	) as {
		tool_use_id: string;
		tool_name: string;
		tool_input: unknown;
		cwd: string;
	};

/** Keeps a call the way Claude's hook does, through its own module. */
function record(
	dir: string,
	{tool_use_id, tool_name, tool_input, cwd}: ReturnType<typeof payload>,
	at: number,
) {
	execFileSync(
		'python3',
		[
			'-c',
			`import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import pending_calls
pending_calls.record_call(Path(sys.argv[2]), sys.argv[3], sys.argv[4], json.loads(sys.argv[5]), sys.argv[6], int(sys.argv[7]))`,
			HOOKS,
			path.join(dir, KEY),
			tool_use_id,
			tool_name,
			JSON.stringify(tool_input),
			cwd,
			String(at),
		],
		{env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}},
	);
}

const noTranscript = async () => null;

test("a call Claude's hook kept is the prompt, with the call's cwd", async () => {
	const dir = tempDir('claude-prompts-');
	record(
		dir,
		{
			...payload('claude-pre-bash'),
			tool_input: {command: 'touch x', description: 'Create empty file x'},
		},
		1000,
	);

	const prompts = claudePrompts({
		statusKey: KEY,
		calls: fileCallsDao(dir),
		transcript: noTranscript,
	});

	expect(await prompts.read(shown('claude-341-permission-bash-80'))).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'approval',
			source: {
				kind: 'structured',
				from: 'claude-hook',
				id: 'toolu_01DVtABBtqjz3uV1NEYzQVfM',
			},
			tool: 'Bash',
			subagent: null,
			description: 'Create empty file x',
			action: {
				kind: 'command',
				command: 'touch x',
				cwd: '/Users/someone/project',
				joined: null,
			},
		},
	});
	expect(prompts.reply).toBe(null);
});

test('each kind of Claude call becomes its prompt', async () => {
	const alone = (fixture: string) => {
		const dir = tempDir('claude-prompts-');
		record(dir, payload(fixture), 1000);
		return claudePrompts({
			statusKey: KEY,
			calls: fileCallsDao(dir),
			transcript: noTranscript,
		});
	};

	const nothingShown = {permission: null, question: null};
	// Nothing on screen contradicts a call that is alone on record.
	expect(
		await alone('claude-pre-ask-user-question').read(nothingShown),
	).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'question',
			source: {
				kind: 'structured',
				from: 'claude-hook',
				id: 'toolu_0148sfobkiwYqcLtwpMUNjRx',
			},
			questions: [
				{
					header: 'Color',
					question: 'Favorite color?',
					options: [
						{label: 'Red', description: 'Red'},
						{label: 'Blue', description: 'Blue'},
					],
					multiSelect: false,
					other: true,
				},
				{
					header: 'Pet',
					question: 'Pet?',
					options: [
						{label: 'Cat', description: 'Cat'},
						{label: 'Dog', description: 'Dog'},
					],
					multiSelect: true,
					other: true,
				},
			],
		},
	});
	expect(
		await alone('claude-pre-exit-plan').read(shown('claude-341-plan-approval')),
	).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'plan_approval',
			source: {
				kind: 'structured',
				from: 'claude-hook',
				id: 'toolu_01WYizSQUKT2rAEso3J92vcM',
			},
			planPath:
				'/Users/someone/.claude/plans/plan-run-touch-g-txt-inherited-hoare.md',
		},
	});
});

test('of the calls that fit the screen the one it shows is read, and none fitting is unmatched', async () => {
	const dir = tempDir('claude-prompts-');
	const edit = payload('claude-pre-edit');
	record(
		dir,
		{...edit, tool_use_id: 'toolu_old', tool_input: {file_path: 'notes.md'}},
		1000,
	);
	record(
		dir,
		{
			...edit,
			tool_use_id: 'toolu_new',
			tool_input: {file_path: 'lib/greet.js'},
		},
		2000,
	);
	record(
		dir,
		{...edit, tool_use_id: 'toolu_newest', tool_input: {file_path: 'other.js'}},
		3000,
	);
	const prompts = claudePrompts({
		statusKey: KEY,
		calls: fileCallsDao(dir),
		transcript: noTranscript,
	});

	expect(await prompts.read(shown('claude-permission-edit'))).toMatchObject({
		kind: 'prompt',
		prompt: {
			source: {id: 'toolu_new'},
			action: {
				kind: 'files',
				files: ['/Users/someone/project/lib/greet.js'],
				reading: false,
			},
		},
	});
	expect(await prompts.read(shown('claude-permission-write'))).toEqual({
		kind: 'unmatched',
		reason: 'no pending call is the one on screen',
	});
});

test('a call declined and retried is read as its newest record, but two calls the screen shows alike are unmatched', async () => {
	const edit = payload('claude-pre-edit');
	const pending = (files: string[]) => {
		const dir = tempDir('claude-prompts-');
		for (const [n, file] of files.entries())
			record(
				dir,
				{...edit, tool_use_id: `toolu_${n}`, tool_input: {file_path: file}},
				1000 * (n + 1),
			);
		return claudePrompts({
			statusKey: KEY,
			calls: fileCallsDao(dir),
			transcript: noTranscript,
		});
	};

	expect(
		await pending(['greet.js', 'greet.js']).read(
			shown('claude-permission-edit'),
		),
	).toMatchObject({kind: 'prompt', prompt: {source: {id: 'toolu_1'}}});
	// The prompt shows only the file's name.
	expect(
		await pending(['greet.js', 'lib/greet.js']).read(
			shown('claude-permission-edit'),
		),
	).toEqual({
		kind: 'unmatched',
		reason: 'more than one pending call fits the prompt on screen',
	});
});

test("with no call kept, the transcript's unfinished calls stand in", async () => {
	const transcript = readFileSync(
		'test/fixtures/agent-screens/claude-341-ask-multi.transcript.jsonl',
		'utf8',
	);
	const prompts = claudePrompts({
		statusKey: KEY,
		calls: fileCallsDao(tempDir('claude-prompts-')),
		transcript: async () => transcript,
	});

	// Two dialogs under the same headers: each screen is its own call.
	expect(await prompts.read(shown('claude-341-ask-multi'))).toMatchObject({
		kind: 'prompt',
		prompt: {
			source: {from: 'claude-transcript', id: 'toolu_014nezg6k5qCSqMLQFxtxGfC'},
		},
	});
	expect(await prompts.read(shown('claude-341-ask-multi-other'))).toMatchObject(
		{
			kind: 'prompt',
			prompt: {
				source: {
					from: 'claude-transcript',
					id: 'toolu_018ZzyL12VbSWZCmiBYXGMvu',
				},
			},
		},
	);
});

test('a call with a result in the transcript is finished', () => {
	const transcript = readFileSync(
		'test/fixtures/agent-screens/claude-341-ask-multi.transcript.jsonl',
		'utf8',
	);
	const answered = JSON.stringify({
		type: 'user',
		message: {
			role: 'user',
			content: [
				{
					type: 'tool_result',
					tool_use_id: 'toolu_014nezg6k5qCSqMLQFxtxGfC',
					content: 'answered',
				},
			],
		},
	});

	expect(
		unfinishedCalls(`${transcript}\n${answered}\n`).map(call => call.id),
	).toEqual(['toolu_018ZzyL12VbSWZCmiBYXGMvu']);
	expect(unfinishedCalls(transcript).map(call => call.at)).toEqual([
		Date.parse('2026-12-10T21:21:59.040Z'),
		Date.parse('2026-12-10T21:56:54.290Z'),
	]);
});

test("a scratch that can't be read is unavailable when the transcript has nothing either", async () => {
	const dir = tempDir('claude-prompts-');
	mkdirSync(path.join(dir, KEY));
	writeFileSync(path.join(dir, KEY, 'toolu_x.json'), '{}');
	chmodSync(path.join(dir, KEY), 0o000);
	const unreadable: PendingCallsDao = fileCallsDao(dir);

	try {
		const lookup = await claudePrompts({
			statusKey: KEY,
			calls: unreadable,
			transcript: noTranscript,
		}).read(shown('claude-341-permission-bash-80'));
		expect(lookup).toMatchObject({
			kind: 'unavailable',
			reason: expect.stringContaining("can't be read"),
		});
	} finally {
		chmodSync(path.join(dir, KEY), 0o700);
	}
});

test('no calls kept and no transcript is none', async () => {
	const prompts = claudePrompts({
		statusKey: KEY,
		calls: fileCallsDao(tempDir('claude-prompts-')),
		transcript: noTranscript,
	});
	expect(await prompts.read(shown('claude-341-permission-bash-80'))).toEqual({
		kind: 'none',
	});
});

promptsContract('Claude', {
	from: 'claude-hook',
	byApi: false,
	command: 'touch f.txt',
	async pendingCommand() {
		const dir = tempDir('claude-prompts-');
		record(dir, payload('claude-pre-bash'), 1000);
		return claudePrompts({
			statusKey: KEY,
			calls: fileCallsDao(dir),
			transcript: noTranscript,
		});
	},
	async nothingPending() {
		return claudePrompts({
			statusKey: KEY,
			calls: fileCallsDao(tempDir('claude-prompts-')),
			transcript: noTranscript,
		});
	},
});

test("the chef's answer is read from the transcript entry after the relay that holds its question", () => {
	const relay = {
		question: 'Which toppings do you want?',
		createdAt: '2026-12-02T12:00:00.000Z',
	};
	const entry = (timestamp: string, answers: Record<string, string>) =>
		JSON.stringify({timestamp, toolUseResult: {questions: [], answers}});
	const jsonl = [
		entry('2026-12-02T11:00:00.000Z', {
			'Which toppings do you want?': 'Olives',
		}),
		entry('2026-12-02T12:05:00.000Z', {'Which crust?': 'Thin'}),
		entry('2026-12-02T12:06:00.000Z', {
			'Which toppings do you want?': 'Cheese',
		}),
	].join('\n');
	expect(answerInClaudeTranscript(jsonl, relay)).toStrictEqual({
		kind: 'answered',
		text: 'Cheese',
	});
	const call = JSON.stringify({
		timestamp: '2026-12-02T11:59:00.000Z',
		message: {
			content: [
				{
					type: 'tool_use',
					id: 'toolu_1',
					name: 'AskUserQuestion',
					input: {
						questions: [
							{
								header: 'Toppings',
								question: 'Which toppings do you want?',
								options: [],
							},
						],
					},
				},
			],
		},
	});
	// The call is there, its answer not yet.
	expect(
		answerInClaudeTranscript([jsonl.split('\n')[0]!, call].join('\n'), relay),
	).toStrictEqual({kind: 'unrecorded'});
	// No call asks it, as for a permission prompt: no answer will come.
	expect(answerInClaudeTranscript(jsonl.split('\n')[0]!, relay)).toStrictEqual({
		kind: 'untracked',
	});
	expect(
		answerInClaudeTranscript(
			entry('2026-12-02T12:06:00.000Z', {
				'Which toppings do you want?': 'Cheese',
				'Which crust?': 'Thin',
			}),
			relay,
		),
	).toStrictEqual({
		kind: 'answered',
		text: '"Which toppings do you want?"="Cheese", "Which crust?"="Thin"',
	});
});

test('a relayed question the chef declined reads as declined, not as an answer still to come', () => {
	const relay = {
		question: 'Which toppings do you want?',
		createdAt: '2026-12-02T12:00:00.000Z',
	};
	const call = (id: string, question: string) =>
		JSON.stringify({
			timestamp: '2026-12-02T11:59:00.000Z',
			message: {
				content: [
					{
						type: 'tool_use',
						id,
						name: 'AskUserQuestion',
						input: {questions: [{header: 'Toppings', question, options: []}]},
					},
				],
			},
		});
	const rejected = (id: string) =>
		JSON.stringify({
			timestamp: '2026-12-02T12:01:00.000Z',
			message: {
				content: [
					{
						type: 'tool_result',
						tool_use_id: id,
						is_error: true,
						content: "The user doesn't want to proceed with this tool use.",
					},
				],
			},
			toolUseResult: 'User rejected tool use',
		});
	expect(
		answerInClaudeTranscript(
			[
				call('toolu_1', 'Which toppings do you want?'),
				rejected('toolu_1'),
			].join('\n'),
			relay,
		),
	).toStrictEqual({kind: 'declined'});
	// Another question declined says nothing of this one.
	expect(
		answerInClaudeTranscript(
			[
				call('toolu_1', 'Which toppings do you want?'),
				call('toolu_2', 'Which crust?'),
				rejected('toolu_2'),
			].join('\n'),
			relay,
		),
	).toStrictEqual({kind: 'unrecorded'});
});
