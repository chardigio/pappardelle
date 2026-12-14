// Codex's pending prompts, from the app-server daemon its TUI runs the
// thread in: command and file change approvals, MCP tool approvals and
// questions, answered there too.

import type {
	AgentPrompts,
	PromptReply,
	ReplyOutcome,
	ShownPrompt,
} from './agent-prompts.ts';
import {
	openThread,
	type ServerRequest,
	type ThreadConnection,
} from './codex-app-server.ts';
import {
	fitsScreen,
	type ApprovalAction,
	type PendingPrompt,
	type PromptSource,
} from './pending-prompt.ts';

const CONNECT_MS = 5000;
const REPLAY_MS = 2000;

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

// Codex runs every command through the user's login shell; its TUI shows the
// command inside.
const LOGIN_SHELL = /^\S*\/(?:ba|z)?sh -lc '([\s\S]*)'$/;

function bareCommand(command: string): string {
	const inner = LOGIN_SHELL.exec(command)?.[1];
	return inner === undefined ? command : inner.replaceAll(`'\\''`, "'");
}

const sourceOf = (id: string): PromptSource => ({
	kind: 'structured',
	from: 'codex-daemon',
	id,
});

function approval(
	id: string,
	tool: string,
	action: ApprovalAction,
	description = '',
): PendingPrompt {
	return {
		kind: 'approval',
		source: sourceOf(id),
		tool,
		subagent: null,
		description,
		action,
	};
}

type Question = {
	id?: unknown;
	header?: unknown;
	question?: unknown;
	isOther?: unknown;
	options?: unknown;
};

type Option = {label?: unknown; description?: unknown};

const questionsOf = (request: ServerRequest) =>
	list(request.params['questions']) as Question[];

function requestPrompt(
	request: ServerRequest,
	shown: ShownPrompt,
): PendingPrompt | null {
	const {params} = request;
	switch (request.method) {
		case 'item/commandExecution/requestApproval': {
			return approval(
				text(params['itemId']),
				'Bash command',
				{
					kind: 'command',
					command: bareCommand(text(params['command'])),
					cwd: text(params['cwd']) || null,
					joined: null,
				},
				text(params['reason']),
			);
		}

		case 'item/fileChange/requestApproval': {
			// The request names no files; the TUI shows them.
			const files = shown.permission?.files ?? [];
			return approval(
				text(params['itemId']),
				'Edit files',
				files.length > 0
					? {kind: 'files', files, reading: false}
					: {
							kind: 'unreadable',
							reason:
								"Codex doesn't say which files this change writes, and the screen doesn't show them",
						},
				text(params['reason']),
			);
		}

		case 'mcpServer/elicitation/request': {
			const meta = (params['_meta'] ?? {}) as Record<string, unknown>;
			const server = text(params['serverName']);
			const tool = text(meta['tool_name']);
			// Elicitations carry no item; the turn asks for each tool once.
			return approval(
				`${text(params['turnId'])}/${server}/${tool}`,
				`${server}.${tool}`,
				{kind: 'call', input: JSON.stringify(meta['tool_params'] ?? {})},
			);
		}

		case 'item/tool/requestUserInput': {
			return {
				kind: 'question',
				source: sourceOf(text(params['itemId'])),
				questions: questionsOf(request).map(question => ({
					header: text(question.header),
					question: text(question.question),
					options: (list(question.options) as Option[]).map(option =>
						text(option.description)
							? {
									label: text(option.label),
									description: text(option.description),
								}
							: {label: text(option.label)},
					),
					multiSelect: false,
					other: question.isOther === true,
				})),
			};
		}

		default: {
			return null;
		}
	}
}

function promptsOf(thread: ThreadConnection, shown: ShownPrompt) {
	return thread.requests.flatMap(request => {
		const prompt = requestPrompt(request, shown);
		return prompt ? [{request, prompt}] : [];
	});
}

/** The answer to a request as the daemon takes it, or why it can't be sent. */
type Answer =
	| {kind: 'answer'; result: unknown}
	| {kind: 'refused'; reason: string};

function answerTo(request: ServerRequest, reply: PromptReply): Answer {
	if (request.method === 'item/tool/requestUserInput') {
		if (reply.kind !== 'question')
			return {kind: 'refused', reason: 'the prompt asks questions'};
		const questions = questionsOf(request);
		if (reply.answers.length !== questions.length)
			return {
				kind: 'refused',
				reason: `the prompt asks ${questions.length} questions; ${reply.answers.length} answered`,
			};
		const answers: Record<string, {answers: string[]}> = {};
		for (const [index, question] of questions.entries()) {
			const {picks, text: typed} = reply.answers[index]!;
			const labels = new Set(
				(list(question.options) as Option[]).map(option => text(option.label)),
			);
			const unknown = picks.find(pick => !labels.has(pick));
			if (unknown !== undefined)
				return {
					kind: 'refused',
					reason: `"${unknown}" isn't an option of ${text(question.header)}`,
				};
			answers[text(question.id)] = {
				answers: typed === null ? picks : [...picks, typed],
			};
		}

		return {kind: 'answer', result: {answers}};
	}

	if (reply.kind !== 'approval')
		return {kind: 'refused', reason: 'the prompt asks for approval'};
	// Codex's own "No" cancels the turn, so the agent waits for the user.
	if (request.method === 'mcpServer/elicitation/request')
		return {
			kind: 'answer',
			result:
				reply.grant === 'once'
					? {action: 'accept', content: {}, _meta: null}
					: {action: 'cancel', content: null, _meta: null},
		};
	return {
		kind: 'answer',
		result: {decision: reply.grant === 'once' ? 'accept' : 'cancel'},
	};
}

export function codexPrompts({
	socket,
	threadId,
}: {
	/** The daemon's control socket. */
	socket: string;
	/** Null: the running agent recorded no thread. */
	threadId: string | null;
}): AgentPrompts {
	const open = async () =>
		threadId === null
			? ({
					kind: 'unavailable',
					reason: 'no Codex thread of the running agent is on record',
				} as const)
			: openThread(socket, threadId, {
					timeoutMs: CONNECT_MS,
					replayMs: REPLAY_MS,
				});

	return {
		// Replies to questions aren't read back yet.
		answer: async () => ({kind: 'untracked'}),
		async read(shown) {
			const thread = await open();
			if ('kind' in thread) return thread;
			try {
				const pending = promptsOf(thread, shown);
				if (pending.length === 0) return {kind: 'none'};
				const fitting = pending.find(({prompt}) => fitsScreen(prompt, shown));
				return fitting
					? {kind: 'prompt', prompt: fitting.prompt}
					: {
							kind: 'unmatched',
							reason: 'no pending request is the one on screen',
						};
			} finally {
				thread.close();
			}
		},
		async reply(prompt, reply): Promise<ReplyOutcome> {
			if (prompt.source.kind !== 'structured')
				return {kind: 'refused', reason: 'the prompt was read from the screen'};
			const {id} = prompt.source;
			const thread = await open();
			if ('kind' in thread) return thread;
			try {
				const shown = {permission: null, question: null};
				const pending = promptsOf(thread, shown).find(
					each =>
						each.prompt.source.kind === 'structured' &&
						each.prompt.source.id === id,
				);
				if (!pending) return {kind: 'changed'};
				const answer = answerTo(pending.request, reply);
				if (answer.kind === 'refused') return answer;
				const sent = await thread.respond(pending.request, answer.result);
				return sent === 'resolved' ? {kind: 'replied'} : sent;
			} finally {
				thread.close();
			}
		},
	};
}
