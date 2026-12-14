import {expect, test} from 'bun:test';
import type {AgentPrompts, ShownPrompt} from '../../source/agent-prompts.ts';
import {parseAgentScreen} from '../../source/agent-screen.ts';
import type {
	PendingPrompt,
	StructuredFrom,
} from '../../source/pending-prompt.ts';
import {agentScreenFixture} from './agent-screens.ts';

/** An agent's prompt source under test, in the states the contract reads. */
export type PromptsHarness = {
	from: StructuredFrom;
	/** Whether the agent takes replies outside its TUI. */
	byApi: boolean;
	/** The command its one pending approval asks to run. */
	command: string;
	/** The source with that approval pending. */
	pendingCommand: () => Promise<AgentPrompts>;
	/** The source with nothing pending. */
	nothingPending: () => Promise<AgentPrompts>;
};

const nothingShown: ShownPrompt = {permission: null, question: null};

function questionShown(): ShownPrompt {
	const screen = parseAgentScreen(
		agentScreenFixture('agy-question'),
		new Date(0),
		{
			styled: true,
		},
	);
	return {permission: screen.permission, question: screen.question};
}

/**
 * What every agent's prompt source answers the same way. The harness's
 * functions run inside each test, so what they set up is undone when that
 * test ends.
 */
export function promptsContract(name: string, harness: PromptsHarness): void {
	test(`${name}: a pending approval is the command it asks to run, known by its id`, async () => {
		const prompts = await harness.pendingCommand();
		const read = await prompts.read(nothingShown);
		expect(read.kind).toBe('prompt');
		const {prompt} = read as {prompt: PendingPrompt};
		expect(prompt.source).toMatchObject({
			kind: 'structured',
			from: harness.from,
		});
		expect(prompt.source.kind === 'structured' && prompt.source.id).not.toBe(
			'',
		);
		expect(prompt.kind === 'approval' && prompt.action).toMatchObject({
			kind: 'command',
			command: harness.command,
		});
	});

	test(`${name}: a pending approval isn't the question on screen`, async () => {
		const prompts = await harness.pendingCommand();
		const read = await prompts.read(questionShown());
		expect(read.kind).toBe('unmatched');
	});

	test(`${name}: nothing pending is no prompt`, async () => {
		const prompts = await harness.nothingPending();
		expect(await prompts.read(nothingShown)).toEqual({kind: 'none'});
	});

	test(`${name}: replies go through the agent only where it takes them, and only to the prompt still pending`, async () => {
		const prompts = await harness.pendingCommand();
		expect(prompts.reply !== null).toBe(harness.byApi);
		if (!prompts.reply) return;
		const gone: PendingPrompt = {
			kind: 'approval',
			source: {kind: 'structured', from: harness.from, id: 'gone'},
			tool: 'Bash command',
			subagent: null,
			description: '',
			action: {
				kind: 'command',
				command: harness.command,
				cwd: null,
				joined: null,
			},
		};
		expect(
			await prompts.reply(gone, {kind: 'approval', grant: 'once'}),
		).toEqual({kind: 'changed'});
		expect(
			await prompts.reply(
				{...gone, source: {kind: 'screen', because: 'read from the screen'}},
				{kind: 'approval', grant: 'once'},
			),
		).toEqual({kind: 'refused', reason: 'the prompt was read from the screen'});
	});
}
