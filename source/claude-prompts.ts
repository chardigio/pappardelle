// What Claude recorded of the prompt it is blocked on: the call its PreToolUse
// hook kept, or, when the hook kept none, the call its transcript holds with
// no result yet. Claude takes answers only as keys.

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

const FILE_TOOLS = new Set([
	'Edit',
	'MultiEdit',
	'Write',
	'Read',
	'NotebookEdit',
]);

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function askedQuestions(input: Record<string, unknown>): AskedQuestion[] {
	const questions = Array.isArray(input['questions']) ? input['questions'] : [];
	return questions.map((raw: unknown) => {
		const question = (raw ?? {}) as Record<string, unknown>;
		const options = Array.isArray(question['options'])
			? (question['options'] as unknown[])
			: [];
		return {
			header: text(question['header']),
			question: text(question['question']),
			options: options.map(option => {
				const {label, description} = (option ?? {}) as Record<string, unknown>;
				return typeof description === 'string'
					? {label: text(label), description}
					: {label: text(label)};
			}),
			multiSelect: question['multiSelect'] === true,
			// Claude adds its own row for a typed answer to every question.
			other: true,
		};
	});
}

/** The prompt a Claude tool call raises, as its input says. */
export function claudeCallPrompt(
	call: PendingCall,
	from: StructuredFrom,
): PendingPrompt {
	const source: PromptSource = {kind: 'structured', from, id: call.id};
	const input = (
		typeof call.input === 'object' && call.input !== null ? call.input : {}
	) as Record<string, unknown>;
	if (call.tool === 'AskUserQuestion')
		return {kind: 'question', source, questions: askedQuestions(input)};
	if (call.tool === 'ExitPlanMode')
		return {
			kind: 'plan_approval',
			source,
			planPath: text(input['planFilePath']) || null,
		};
	const approval = {
		kind: 'approval' as const,
		source,
		tool: call.tool,
		subagent: null,
		description: text(input['description']),
	};
	if (call.tool === 'Bash')
		return {
			...approval,
			action: {
				kind: 'command',
				command: text(input['command']),
				cwd: call.cwd,
				joined: null,
			},
		};
	const file = text(input['file_path']) || text(input['notebook_path']);
	if (FILE_TOOLS.has(call.tool) && file)
		return {
			...approval,
			action: {
				kind: 'files',
				files: [path.resolve(call.cwd ?? '/', file)],
				reading: call.tool === 'Read',
			},
		};
	return {
		...approval,
		action: {kind: 'call', input: JSON.stringify(call.input)},
	};
}

type TranscriptLine = {
	timestamp?: unknown;
	cwd?: unknown;
	message?: {content?: unknown};
};

/** The tool calls a Claude transcript holds with no result after them. */
export function unfinishedCalls(jsonl: string): PendingCall[] {
	const calls = new Map<string, PendingCall>();
	for (const line of jsonl.split('\n')) {
		if (!line.includes('"tool_use"') && !line.includes('"tool_result"'))
			continue;
		let entry: TranscriptLine;
		try {
			entry = JSON.parse(line) as TranscriptLine;
		} catch {
			continue;
		}

		const parts = Array.isArray(entry.message?.content)
			? (entry.message.content as Array<Record<string, unknown>>)
			: [];
		for (const part of parts) {
			if (part['type'] === 'tool_use' && typeof part['id'] === 'string') {
				calls.set(part['id'], {
					id: part['id'],
					tool: text(part['name']),
					input: part['input'],
					cwd: typeof entry.cwd === 'string' ? entry.cwd : null,
					at: Date.parse(text(entry.timestamp)) || 0,
				});
			} else if (
				part['type'] === 'tool_result' &&
				typeof part['tool_use_id'] === 'string'
			) {
				calls.delete(part['tool_use_id']);
			}
		}
	}

	return [...calls.values()];
}

type TranscriptPart = {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	tool_use_id?: unknown;
	is_error?: unknown;
	input?: {questions?: unknown};
};

type TranscriptEntry = {
	timestamp?: unknown;
	parts: TranscriptPart[];
	answers?: unknown;
};

/** The entries of a Claude transcript that can hold AskUserQuestion calls or their results. */
function* askEntries(jsonl: string): Generator<TranscriptEntry> {
	for (const line of jsonl.split('\n')) {
		if (
			!line.includes('AskUserQuestion') &&
			!line.includes('"tool_result"') &&
			!line.includes('"answers"')
		)
			continue;
		let entry: {
			timestamp?: unknown;
			message?: {content?: unknown};
			toolUseResult?: {answers?: unknown};
		};
		try {
			entry = JSON.parse(line) as typeof entry;
		} catch {
			continue;
		}

		yield {
			timestamp: entry.timestamp,
			parts: Array.isArray(entry.message?.content)
				? (entry.message.content as TranscriptPart[])
				: [],
			answers: entry.toolUseResult?.answers,
		};
	}
}

/** An AskUserQuestion call's id and questions, or null for any other part. */
function askCall(
	part: TranscriptPart,
): {id: string; questions: Array<{question: string}>} | null {
	return part.type === 'tool_use' &&
		part.name === 'AskUserQuestion' &&
		typeof part.id === 'string' &&
		Array.isArray(part.input?.questions)
		? {
				id: part.id,
				questions: part.input.questions as Array<{question: string}>,
			}
		: null;
}

/**
 * The chef's reply to a relayed question, from a Claude transcript: the
 * latest result after the relay of an AskUserQuestion call that asks its
 * question. Answers name it among their pairs; a declined call is an error
 * result for the call's id. Untracked when no call asks it, as for a
 * permission prompt.
 */
export function answerInClaudeTranscript(
	jsonl: string,
	relay: RelayedQuestion,
): RelayAnswer {
	const after = Date.parse(relay.createdAt);
	const calls = new Set<string>();
	let found: RelayAnswer = {kind: 'unrecorded'};
	for (const {timestamp, parts, answers} of askEntries(jsonl)) {
		for (const part of parts) {
			const call = askCall(part);
			if (
				call?.questions.some(
					question => flat(question.question) === relay.question,
				)
			)
				calls.add(call.id);
		}

		if (typeof timestamp !== 'string' || Date.parse(timestamp) < after)
			continue;
		if (answers && typeof answers === 'object') {
			const pairs = Object.entries(answers as Record<string, unknown>).map(
				([question, answer]) => [flat(question), String(answer)] as const,
			);
			if (!pairs.some(([question]) => question === relay.question)) continue;
			found = answered(pairs);
		} else if (
			parts.some(
				part =>
					part.type === 'tool_result' &&
					part.is_error === true &&
					typeof part.tool_use_id === 'string' &&
					calls.has(part.tool_use_id),
			)
		)
			found = {kind: 'declined'};
	}

	return found.kind === 'unrecorded' && calls.size === 0
		? {kind: 'untracked'}
		: found;
}

export function claudePrompts({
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
		unfinished: unfinishedCalls,
		answerIn: answerInClaudeTranscript,
		promptOf: claudeCallPrompt,
		hook: 'claude-hook',
		backup: 'claude-transcript',
	});
}
