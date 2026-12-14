// OpenCode's pending prompts, from its service: permission requests and
// question forms of the space's session, answered there too.

import path from 'node:path';
import type {AgentPrompts, PromptReply, ReplyOutcome} from './agent-prompts.ts';
import type {OpencodeService} from './opencode-service.ts';
import {
	fitsScreen,
	type ApprovalAction,
	type AskedQuestion,
	type PendingPrompt,
} from './pending-prompt.ts';

type Permission = {
	id?: unknown;
	action?: unknown;
	resources?: unknown;
	metadata?: {files?: unknown};
};

type FormField = {
	key?: unknown;
	title?: unknown;
	description?: unknown;
	type?: unknown;
	options?: unknown;
	custom?: unknown;
};

type FieldOption = {value?: unknown; label?: unknown; description?: unknown};

type Form = {id?: unknown; fields?: unknown};

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function listed<T>(body: string): T[] {
	try {
		return list((JSON.parse(body) as {data?: unknown}).data) as T[];
	} catch {
		return [];
	}
}

function permissionAction(permission: Permission, cwd: string): ApprovalAction {
	const resources = list(permission.resources).map(resource => text(resource));
	switch (permission.action) {
		case 'shell': {
			return {
				kind: 'command',
				command: resources.join('\n'),
				cwd,
				joined: null,
			};
		}

		case 'edit':
		case 'read': {
			const edited = list(permission.metadata?.files).map(file =>
				text((file as {file?: unknown}).file),
			);
			// Its paths are relative to the session's directory.
			const files = (edited.length > 0 ? edited : resources).map(file =>
				path.resolve(cwd, file),
			);
			return {kind: 'files', files, reading: permission.action === 'read'};
		}

		default: {
			return {kind: 'call', input: JSON.stringify(resources)};
		}
	}
}

function permissionPrompt(permission: Permission, cwd: string): PendingPrompt {
	return {
		kind: 'approval',
		source: {kind: 'structured', from: 'opencode-api', id: text(permission.id)},
		tool: text(permission.action),
		subagent: null,
		description: '',
		action: permissionAction(permission, cwd),
	};
}

const fieldsOf = (form: Form) => list(form.fields) as FormField[];
const optionsOf = (field: FormField) => list(field.options) as FieldOption[];

function formPrompt(form: Form): PendingPrompt {
	const questions: AskedQuestion[] = fieldsOf(form).map(field => ({
		header: text(field.title),
		question: text(field.description) || text(field.title),
		options: optionsOf(field).map(option =>
			typeof option.description === 'string'
				? {label: text(option.label), description: option.description}
				: {label: text(option.label)},
		),
		multiSelect: field.type === 'multiselect',
		other: field.custom === true,
	}));
	return {
		kind: 'question',
		source: {kind: 'structured', from: 'opencode-api', id: text(form.id)},
		questions,
	};
}

/** A form's answer as its service takes it: option values, by field key. */
function formAnswer(
	form: Form,
	answers: PromptReply & {kind: 'question'},
): Record<string, string | string[]> | string {
	const fields = fieldsOf(form);
	if (answers.answers.length !== fields.length)
		return `the form asks ${fields.length} questions; ${answers.answers.length} answered`;
	const answer: Record<string, string | string[]> = {};
	for (const [index, field] of fields.entries()) {
		const {picks, text: typed} = answers.answers[index]!;
		const values: string[] = [];
		for (const pick of picks) {
			const option = optionsOf(field).find(each => text(each.label) === pick);
			if (!option) return `"${pick}" isn't an option of ${text(field.title)}`;
			values.push(text(option.value));
		}

		if (typed !== null) values.push(typed);
		answer[text(field.key)] =
			field.type === 'multiselect' ? values : (values[0] ?? '');
	}

	return answer;
}

export function opencodePrompts({
	service,
	cwd,
	ownServer,
}: {
	service: OpencodeService;
	/** The agent's directory, which its session's paths are relative to. */
	cwd: string;
	ownServer: boolean;
}): AgentPrompts {
	const pending = async () => {
		const session = await service.session();
		if (session.kind === 'unavailable') return session;
		const route = `/api/session/${session.id}`;
		const [permissions, forms] = await Promise.all([
			service.call('GET', `${route}/permission`),
			service.call('GET', `${route}/form`),
		]);
		if (permissions.kind !== 'ok' || forms.kind !== 'ok')
			return {
				kind: 'unavailable' as const,
				reason: `OpenCode's service didn't list the session's prompts: ${
					permissions.kind === 'ok'
						? (forms as {detail: string}).detail
						: permissions.detail
				}`,
			};
		return {
			kind: 'pending' as const,
			route,
			permissions: listed<Permission>(permissions.body),
			forms: listed<Form>(forms.body),
		};
	};

	return {
		// Replies to questions aren't read back yet.
		answer: async () => ({kind: 'untracked'}),
		async read(shown) {
			if (ownServer)
				return {
					kind: 'unavailable',
					reason:
						'OpenCode runs a server of its own, which Pappardelle has no way to reach',
				};
			const found = await pending();
			if (found.kind === 'unavailable') return found;
			const prompts = [
				...found.permissions.map(permission =>
					permissionPrompt(permission, cwd),
				),
				...found.forms.map(form => formPrompt(form)),
			];
			if (prompts.length === 0) return {kind: 'none'};
			// OpenCode asks one at a time, permissions first, oldest first.
			const prompt = prompts.find(each => fitsScreen(each, shown));
			return prompt
				? {kind: 'prompt', prompt}
				: {
						kind: 'unmatched',
						reason: 'no pending request is the one on screen',
					};
		},
		async reply(prompt, reply): Promise<ReplyOutcome> {
			if (prompt.source.kind !== 'structured')
				return {kind: 'refused', reason: 'the prompt was read from the screen'};
			const found = await pending();
			if (found.kind === 'unavailable') return found;
			const {id} = prompt.source;
			let sent;
			if (reply.kind === 'approval') {
				if (!found.permissions.some(permission => permission.id === id))
					return {kind: 'changed'};
				sent = await service.call(
					'POST',
					`${found.route}/permission/${id}/reply`,
					{
						decision: reply.grant === 'once' ? 'once' : 'reject',
					},
				);
			} else {
				const form = found.forms.find(each => each.id === id);
				if (!form) return {kind: 'changed'};
				const answer = formAnswer(form, reply);
				if (typeof answer === 'string')
					return {kind: 'refused', reason: answer};
				sent = await service.call('POST', `${found.route}/form/${id}/reply`, {
					answer,
				});
			}

			switch (sent.kind) {
				case 'ok': {
					return {kind: 'replied'};
				}

				// Answered or withdrawn between the listing and the reply.
				case 'rejected': {
					return {kind: 'changed'};
				}

				case 'failed': {
					return {kind: 'unavailable', reason: sent.detail};
				}
			}
		},
	};
}
