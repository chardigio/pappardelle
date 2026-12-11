// The prompt source for a space's agent, by which agent it runs.

import type {AgentEndpoint} from './agent-endpoint.ts';
import type {AgentPrompts} from './agent-prompts.ts';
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
			return opencodePrompts({
				service: opencodeService(endpoint.command),
				cwd: endpoint.command.cwd,
				ownServer: endpoint.ownServer,
			});
		}

		case 'codex': {
			return codexPrompts({
				socket: codexControlSocket(endpoint.command.env),
				threadId: endpoint.threadId,
			});
		}

		case 'agy':
		case 'other': {
			return screenOnly('its agent keeps no record of its prompts');
		}
	}
}
