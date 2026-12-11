// What Claude recorded of the prompt it is blocked on: the call its PreToolUse
// hook kept, or, when the hook kept none, the call its transcript holds with
// no result yet. Claude takes answers only as keys.

import path from 'node:path';
import type {AgentPrompts} from './agent-prompts.ts';
import type {PendingCall, PendingCallsDao} from './pending-calls.ts';
import {
	newestShown,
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

export function claudePrompts({
	statusKey,
	calls,
	transcript,
}: {
	statusKey: string;
	calls: PendingCallsDao;
	transcript: () => Promise<string | null>;
}): AgentPrompts {
	return {
		async read(shown) {
			const kept = await calls.list(statusKey);
			if (Array.isArray(kept) && kept.length > 0)
				return newestShown(
					kept.map(call => ({
						prompt: claudeCallPrompt(call, 'claude-hook'),
						at: call.at,
					})),
					shown,
				);
			const jsonl = await transcript();
			const unfinished = jsonl === null ? [] : unfinishedCalls(jsonl);
			if (unfinished.length === 0 && !Array.isArray(kept)) return kept;
			return newestShown(
				unfinished.map(call => ({
					prompt: claudeCallPrompt(call, 'claude-transcript'),
					at: call.at,
				})),
				shown,
			);
		},
		reply: null,
	};
}
