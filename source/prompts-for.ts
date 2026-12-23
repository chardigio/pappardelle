// The prompt source for a space's agent, by which agent it runs.

import path from 'node:path';
import type {AgentEndpoint} from './agent-endpoint.ts';
import type {AgentPrompts} from './agent-prompts.ts';
import {agyPrompts} from './agy-prompts.ts';
import {claudePrompts} from './claude-prompts.ts';
import {codexControlSocket} from './codex-app-server.ts';
import {codexPrompts} from './codex-prompts.ts';
import {opencodePrompts} from './opencode-prompts.ts';
import {opencodeService} from './opencode-service.ts';
import type {PendingCallsDao} from './pending-calls.ts';

/** An agent whose prompts only its screen shows. */
export function screenOnly(reason: string): AgentPrompts {
	return {
		read: async () => ({kind: 'unavailable', reason}),
		answer: async () => ({kind: 'untracked'}),
		reply: null,
	};
}

export function promptsFor(
	endpoint: AgentEndpoint,
	{
		statusKey,
		calls,
		claudeTranscript,
	}: {
		statusKey: string;
		calls: PendingCallsDao;
		claudeTranscript: () => Promise<string | null>;
	},
): AgentPrompts {
	switch (endpoint.kind) {
		case 'claude': {
			return claudePrompts({statusKey, calls, transcript: claudeTranscript});
		}

		case 'opencode': {
			return endpoint.sessionUnknown === null
				? opencodePrompts({
						service: opencodeService(endpoint.command),
						cwd: endpoint.command.cwd,
					})
				: screenOnly(endpoint.sessionUnknown);
		}

		case 'codex': {
			return codexPrompts({
				socket: codexControlSocket(endpoint.command.env),
				threadId: endpoint.threadId,
			});
		}

		case 'agy': {
			const {brainDir, conversationId} = endpoint;
			return agyPrompts({
				statusKey,
				calls,
				transcript: async () =>
					conversationId === null
						? null
						: Bun.file(
								path.join(
									brainDir,
									conversationId,
									'.system_generated',
									'logs',
									'transcript_full.jsonl',
								),
							)
								.text()
								.catch(() => null),
			});
		}

		case 'other': {
			return screenOnly('its agent keeps no record of its prompts');
		}
	}
}
