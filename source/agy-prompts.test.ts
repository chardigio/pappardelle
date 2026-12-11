import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {promptsContract} from '../test/helpers/prompts-contract.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import type {ShownPrompt} from './agent-prompts.ts';
import {parseAgentScreen} from './agent-screen.ts';
import {agyPrompts, unfinishedAgyCalls} from './agy-prompts.ts';
import {fileCallsDao} from './pending-calls.ts';

const HOOK = path.resolve('plugins/pappardelle/hooks/record-pending-call.py');
const KEY = 'repo-AGY-1';
const nothingShown: ShownPrompt = {permission: null, question: null};

function shown(name: string): ShownPrompt {
	const screen = parseAgentScreen(agentScreenFixture(name), new Date(0), {
		styled: true,
	});
	return {permission: screen.permission, question: screen.question};
}

type Payload = {
	cwd: string;
	toolCall: {args: Record<string, unknown>; id: string; name: string};
};

const payload = (name: string) =>
	JSON.parse(
		readFileSync(`test/fixtures/agent-prompts/${name}.json`, 'utf8'),
	) as Payload;

/**
 * agy's hook run on a payload, in a space of its own; returns the hook's
 * pending calls.
 */
function hooked(home: string, ...payloads: Payload[]) {
	for (const each of payloads)
		execFileSync('python3', [HOOK], {
			input: JSON.stringify(each),
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_REPO: 'repo',
				PAPPARDELLE_SPACE: 'AGY-1',
				PYTHONDONTWRITEBYTECODE: '1',
			},
		});
	return fileCallsDao(
		path.join(home, '.pappardelle', 'hook-scratch', 'pending-calls'),
	);
}

const noTranscript = async () => null;

test("a command agy's hook kept is the prompt, in the call's cwd", async () => {
	const run = payload('agy-pre-run-command');
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(tempDir('agy-prompts-'), {
			...run,
			toolCall: {
				...run.toolCall,
				args: {...run.toolCall.args, CommandLine: 'printf qa > qa.txt'},
			},
		}),
		transcript: noTranscript,
	});
	expect(await prompts.read(shown('agy-permission-shell'))).toEqual({
		kind: 'prompt',
		prompt: {
			kind: 'approval',
			source: {
				kind: 'structured',
				from: 'agy-hook',
				id: 'call_16956518071768067579',
			},
			tool: 'run_command',
			subagent: null,
			description: 'Touch o.txt',
			action: {
				kind: 'command',
				command: 'printf qa > qa.txt',
				cwd: '/Users/someone/project',
				joined: null,
			},
		},
	});
	expect(prompts.reply).toBeNull();
});

test('a kept call for another command than the screen shows is unmatched', async () => {
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(tempDir('agy-prompts-'), payload('agy-pre-run-command')),
		transcript: noTranscript,
	});
	expect(await prompts.read(shown('agy-permission-shell'))).toEqual({
		kind: 'unmatched',
		reason: 'no pending call is the one on screen',
	});
});

test('an edit is the file it changes', async () => {
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(tempDir('agy-prompts-'), payload('agy-pre-edit-file')),
		transcript: noTranscript,
	});
	const read = await prompts.read(nothingShown);
	expect(
		read.kind === 'prompt' &&
			read.prompt.kind === 'approval' &&
			read.prompt.action,
	).toEqual({
		kind: 'files',
		files: ['/Users/someone/project/a.txt'],
		reading: false,
	});
});

test('a question is every question agy asks, each with its options', async () => {
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(tempDir('agy-prompts-'), payload('agy-pre-ask-question')),
		transcript: noTranscript,
	});
	const read = await prompts.read(nothingShown);
	expect(read.kind === 'prompt' && read.prompt).toEqual({
		kind: 'question',
		source: {
			kind: 'structured',
			from: 'agy-hook',
			id: 'call_16894293056479828485',
		},
		questions: [
			{
				header: '',
				question: 'Favorite color?',
				options: [{label: 'Red'}, {label: 'Blue'}],
				multiSelect: false,
				other: true,
			},
			{
				header: '',
				question: 'Pets?',
				options: [{label: 'Cat'}, {label: 'Dog'}],
				multiSelect: true,
				other: true,
			},
		],
	});
});

test('a question fits the screen by its wording', async () => {
	const ask = payload('agy-pre-ask-question');
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(tempDir('agy-prompts-'), {
			...ask,
			toolCall: {
				...ask.toolCall,
				args: {
					questions: [
						{
							question: 'Which color do you choose?',
							options: ['red', 'green', 'blue'],
							is_multi_select: false,
						},
					],
				},
			},
		}),
		transcript: noTranscript,
	});
	const onQuestion = await prompts.read(shown('agy-question'));
	expect(onQuestion.kind).toBe('prompt');
	const onCommand = await prompts.read(shown('agy-permission-shell'));
	expect(onCommand.kind).toBe('unmatched');
});

test('a finished call is no longer the prompt', async () => {
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(
			tempDir('agy-prompts-'),
			payload('agy-pre-edit-file'),
			payload('agy-post-edit-file') as Payload,
		),
		transcript: noTranscript,
	});
	expect(await prompts.read(nothingShown)).toEqual({kind: 'none'});
});

const step = (fields: Record<string, unknown>) => JSON.stringify(fields);
const ASKING = [
	step({step_index: 0, type: 'USER_INPUT', status: 'DONE'}),
	step({
		step_index: 1,
		type: 'PLANNER_RESPONSE',
		status: 'DONE',
		created_at: '2026-12-11T23:16:26Z',
		tool_calls: [
			{
				name: 'run_command',
				args: {CommandLine: 'printf qa > qa.txt', toolSummary: 'Write qa'},
			},
		],
	}),
].join('\n');

test("with no call kept, the transcript's last step names the call", async () => {
	const prompts = agyPrompts({
		statusKey: KEY,
		calls: hooked(tempDir('agy-prompts-')),
		transcript: async () => ASKING,
	});
	const read = await prompts.read(shown('agy-permission-shell'));
	expect(read.kind === 'prompt' && read.prompt.source).toEqual({
		kind: 'structured',
		from: 'agy-transcript',
		id: 'step-1-0',
	});
});

test('a call whose result follows it in the transcript is finished', () => {
	expect(unfinishedAgyCalls(ASKING)).toHaveLength(1);
	expect(
		unfinishedAgyCalls(
			`${ASKING}\n${step({step_index: 2, type: 'GENERIC', status: 'DONE'})}\n`,
		),
	).toEqual([]);
});

promptsContract('agy', {
	from: 'agy-hook',
	byApi: false,
	command: 'touch o.txt',
	async pendingCommand() {
		return agyPrompts({
			statusKey: KEY,
			calls: hooked(tempDir('agy-prompts-'), payload('agy-pre-run-command')),
			transcript: noTranscript,
		});
	},
	async nothingPending() {
		return agyPrompts({
			statusKey: KEY,
			calls: hooked(tempDir('agy-prompts-')),
			transcript: noTranscript,
		});
	},
});
