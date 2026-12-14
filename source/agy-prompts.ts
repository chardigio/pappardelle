// What agy recorded of the prompt it is blocked on: the call its PreToolUse
// hook kept (plugins/pappardelle/hooks/record-pending-call.py), or the tool
// calls of the last step of its transcript, which no result follows yet.

import path from 'node:path';
import {
	answered,
	type AgentPrompts,
	type RelayAnswer,
	type RelayedQuestion,
} from './agent-prompts.ts';
import {hookedPrompts} from './hooked-prompts.ts';
import type {PendingCall, PendingCallsDao} from './pending-calls.ts';
import {
	flat,
	type AskedQuestion,
	type PendingPrompt,
	type PromptSource,
	type StructuredFrom,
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
	content?: unknown;
};

function parsedStep(line: string | undefined): Step | null {
	if (!line) return null;
	try {
		return JSON.parse(line) as Step;
	} catch {
		return null;
	}
}

/**
 * The tool calls of the transcript's last step, when that step is the
 * model's: each call's result is a step of its own after it. Calls carry no
 * ids, so each is known by its step and place.
 */
export function unfinishedAgyCalls(jsonl: string): PendingCall[] {
	const step = parsedStep(jsonl.trimEnd().split('\n').at(-1));
	if (step?.type !== 'PLANNER_RESPONSE') return [];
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

const SKIPPED = 'User Skipped';

/** A result's `An: ` lines, by question; an answer typed over lines keeps them. */
function resultAnswers(content: string): string[] {
	const answers: string[] = [];
	let current: number | null = null;
	for (const line of content.split('\n')) {
		const answer = /^A(\d+): ?(.*)$/.exec(line);
		if (answer) {
			current = Number(answer[1]) - 1;
			answers[current] = answer[2]!;
		} else if (current !== null) {
			answers[current] += `\n${line}`;
		}
	}

	return answers;
}

/**
 * The chef's reply to a relayed question, from agy's transcript: the result
 * of the latest ask_question call that asks it. A step's calls are answered
 * by the steps right after it, in order. The result's `Completed At` must not
 * be before the relay, or it answered an earlier asking of the same
 * question. Declined when the chef skipped every question.
 */
export function answerInAgyTranscript(
	jsonl: string,
	relay: RelayedQuestion,
): RelayAnswer {
	// `Completed At` counts whole seconds.
	const after = Math.floor(Date.parse(relay.createdAt) / 1000) * 1000;
	const lines = jsonl.split('\n');
	for (let index = lines.length - 1; index >= 0; index--) {
		if (!lines[index]!.includes('"ask_question"')) continue;
		const asked = list(parsedStep(lines[index])?.tool_calls).map(raw => {
			const call = (raw ?? {}) as Record<string, unknown>;
			return call['name'] === 'ask_question'
				? askedQuestions((call['args'] ?? {}) as Record<string, unknown>).map(
						question => flat(question.question),
					)
				: [];
		});
		const at = asked.findIndex(questions => questions.includes(relay.question));
		if (at === -1) continue;
		const result = parsedStep(lines[index + 1 + at]);
		const content = text(result?.content);
		const completed = /^Completed At: (.+)$/m.exec(content);
		const answers = resultAnswers(content);
		if (
			result?.type !== 'GENERIC' ||
			!completed ||
			Date.parse(completed[1]!) < after ||
			answers.length === 0
		)
			return {kind: 'unrecorded'};
		if (answers.every(answer => answer === SKIPPED)) return {kind: 'declined'};
		return answered(
			asked[at]!.map((question, number) => [question, answers[number] ?? '']),
		);
	}

	return {kind: 'untracked'};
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
		answerIn: answerInAgyTranscript,
		promptOf: agyCallPrompt,
		hook: 'agy-hook',
		backup: 'agy-transcript',
	});
}
