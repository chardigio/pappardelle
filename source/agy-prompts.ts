// What agy recorded of the prompt it is blocked on: the call its PreToolUse
// hook kept (plugins/pappardelle/hooks/record-pending-call.py), or the tool
// calls of the last step of its transcript, which no result follows yet.

import path from 'node:path';
import type {AgentPrompts} from './agent-prompts.ts';
import {hookedPrompts} from './hooked-prompts.ts';
import type {PendingCall, PendingCallsDao} from './pending-calls.ts';
import type {
	AskedQuestion,
	PendingPrompt,
	PromptSource,
	StructuredFrom,
} from './pending-prompt.ts';

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function askedQuestions(args: Record<string, unknown>): AskedQuestion[] {
	return list(args['questions']).map(raw => {
		const question = (raw ?? {}) as Record<string, unknown>;
		return {
			// agy draws no headers.
			header: '',
			question: text(question['question']),
			options: list(question['options']).map(option => ({
				label: text(option),
			})),
			multiSelect: question['is_multi_select'] === true,
			// agy adds its own row for a typed answer.
			other: true,
		};
	});
}

/** The prompt an agy tool call raises, as its arguments say. */
export function agyCallPrompt(
	call: PendingCall,
	from: StructuredFrom,
): PendingPrompt {
	const source: PromptSource = {kind: 'structured', from, id: call.id};
	const args = (
		typeof call.input === 'object' && call.input !== null ? call.input : {}
	) as Record<string, unknown>;
	if (call.tool === 'ask_question')
		return {kind: 'question', source, questions: askedQuestions(args)};
	const approval = {
		kind: 'approval' as const,
		source,
		tool: call.tool,
		subagent: null,
		description: text(args['toolSummary']),
	};
	if (call.tool === 'run_command')
		return {
			...approval,
			action: {
				kind: 'command',
				command: text(args['CommandLine']),
				cwd: text(args['Cwd']) || call.cwd,
				joined: null,
			},
		};
	if (call.tool === 'edit_file' && text(args['Path']))
		return {
			...approval,
			action: {
				kind: 'files',
				files: [path.resolve(call.cwd ?? '/', text(args['Path']))],
				reading: false,
			},
		};
	return {
		...approval,
		action: {kind: 'call', input: JSON.stringify(call.input)},
	};
}

type Step = {
	step_index?: unknown;
	type?: unknown;
	created_at?: unknown;
	tool_calls?: unknown;
};

/**
 * The tool calls of the transcript's last step, when that step is the
 * model's: each call's result is a step of its own after it. Calls carry no
 * ids, so each is known by its step and place.
 */
export function unfinishedAgyCalls(jsonl: string): PendingCall[] {
	const last = jsonl.trimEnd().split('\n').at(-1);
	if (!last) return [];
	let step: Step;
	try {
		step = JSON.parse(last) as Step;
	} catch {
		return [];
	}

	if (step.type !== 'PLANNER_RESPONSE') return [];
	const at = Date.parse(text(step.created_at)) || 0;
	return list(step.tool_calls).map((raw, index) => {
		const call = (raw ?? {}) as Record<string, unknown>;
		return {
			id: `step-${String(step.step_index)}-${index}`,
			tool: text(call['name']),
			input: call['args'],
			cwd: null,
			at,
		};
	});
}

export function agyPrompts({
	statusKey,
	calls,
	transcript,
}: {
	statusKey: string;
	calls: PendingCallsDao;
	transcript: () => Promise<string | null>;
}): AgentPrompts {
	return hookedPrompts({
		statusKey,
		calls,
		transcript,
		unfinished: unfinishedAgyCalls,
		promptOf: agyCallPrompt,
		hook: 'agy-hook',
		backup: 'agy-transcript',
	});
}
