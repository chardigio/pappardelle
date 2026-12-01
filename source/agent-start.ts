import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isShellCommand} from './agent-state.ts';
import type {AgentFactsLookup} from './backend-port.ts';
import type {ClaudeStatusDao} from './claude-status.ts';

type StatusReader = Pick<ClaudeStatusDao, 'readState'>;

/**
 * Whether the Claude hook record has the space's agent as started since `since`.
 * Only a running agent fires hooks, and the record keeps just the latest
 * event, so any event but SessionEnd counts: a later one can replace
 * SessionStart before the next poll. An agent started before status keys
 * were qualified by repo reports under the issue key alone, so the cwd tells
 * this repo's space apart from another repo's with the same key.
 */
async function claudeHookStarted(
	claudeStatus: StatusReader,
	statusKey: string,
	worktree: string,
	since: number,
): Promise<boolean> {
	const stored = await claudeStatus.readState(statusKey);
	if (stored.kind !== 'state') return false;
	const {event, cwd, lastUpdate} = stored.state;
	return (
		event !== undefined &&
		event !== 'SessionEnd' &&
		cwd !== undefined &&
		(cwd === worktree || cwd.startsWith(worktree + path.sep)) &&
		lastUpdate >= since
	);
}

/**
 * Whether the space's live agent has reported natively. Fresh launches
 * confirm once the report updates after `since`; already-running agents
 * opened with `--resume` also confirm when the terminal is not sitting at a
 * bare shell, because an exited agent keeps the same generation while leaving
 * its prior `idle`/`done` report in place.
 */
async function oscProgramStarted(
	agentFacts: (() => Promise<AgentFactsLookup>) | undefined,
	since: number,
): Promise<boolean> {
	if (!agentFacts) return false;
	const lookup = await agentFacts();
	if (lookup.kind !== 'agent') return false;
	const {reported, exited, currentCommand} = lookup.facts;
	if (
		exited ||
		!reported?.authoritative ||
		reported.exited ||
		reported.info.status === 'unknown'
	) {
		return false;
	}

	if (reported.updatedAt >= since) return true;
	return Boolean(currentCommand) && !isShellCommand(currentCommand);
}

/**
 * Wait for a space's agent to start. A failed agent launch leaves a login
 * shell in its terminal, and `pappardelle send` only checks that the agent's
 * terminal exists, so sending without this check can run the text as a shell command.
 */
export async function waitForAgentStart(options: {
	claudeStatus: StatusReader;
	statusKey: string;
	worktree: string;
	since: number;
	timeoutMs: number;
	pollMs?: number;
	/** What the runtime knows of the space's agent, for agents that report over OSC. */
	agentFacts?: () => Promise<AgentFactsLookup>;
}): Promise<boolean> {
	const deadline = Date.now() + options.timeoutMs;
	for (;;) {
		if (
			(await claudeHookStarted(
				options.claudeStatus,
				options.statusKey,
				options.worktree,
				options.since,
			)) ||
			(await oscProgramStarted(options.agentFacts, options.since))
		)
			return true;
		if (Date.now() >= deadline) return false;
		await delay(options.pollMs ?? 500);
	}
}
