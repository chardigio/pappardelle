// Which agent a space runs and how to reach it outside its TUI: the session
// it recorded, and the command its side tools run as. Space messages and
// prompt lookups both start here.

import path from 'node:path';
import {isOwnerAlive, type AgentSession} from './agent-sessions.ts';
import {
	isAgyCommand,
	isClaudeCommand,
	isCodexCommand,
	isOpencodeCommand,
	hasOwnOpencodeServer,
} from './config-launch-flags.ts';
import type {ResolvedAgentProfile} from './config.ts';
import {
	agentHome,
	profileSideCommand,
	sideCommandSpawn,
} from './side-command.ts';
import {commandFailedMessage, runProcess} from './subprocess.ts';

/** How a side command, such as `codex queue`, runs for the space's agent. */
export type ChannelCommand = {
	executable: string;
	env: NodeJS.ProcessEnv;
	cwd: string;
};

/** How long a side command may take before it counts as failed. */
export const CHANNEL_TIMEOUT_MS = 15_000;

export type ChannelRunResult =
	| {kind: 'exited'; code: number; stdout: string; stderr: string}
	| {kind: 'spawn-error'; message: string}
	| {kind: 'timed-out'};

export type ChannelRun = (
	executable: string,
	args: readonly string[],
	options: {env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number},
) => Promise<ChannelRunResult>;

// A side command that writes more than node's execFile buffered counts as
// not having taken the message.
const CHANNEL_MAX_OUTPUT_BYTES = 1024 * 1024;

export const runChannelCommand: ChannelRun = async (
	executable,
	args,
	{env, cwd, timeoutMs},
) => {
	const outcome = await runProcess(executable, args, {
		env,
		cwd,
		timeoutMs,
		maxOutputBytes: CHANNEL_MAX_OUTPUT_BYTES,
	});
	switch (outcome.kind) {
		case 'exited': {
			return outcome;
		}

		case 'timed-out': {
			return {kind: 'timed-out'};
		}

		case 'output-too-large':
		case 'signaled':
		case 'not-found':
		case 'spawn-failed': {
			return {
				kind: 'spawn-error',
				message: commandFailedMessage(executable, args, outcome),
			};
		}
	}
};

/** The last line a side command printed, which says what went wrong. */
export function lastLine(text: string): string {
	const lines = text.trim().split('\n');
	return lines.at(-1) ?? '';
}

export type AgentEndpoint =
	| {kind: 'claude'}
	/** `threadId` null: no session recorded by the agent that runs now. */
	| {kind: 'codex'; command: ChannelCommand; threadId: string | null}
	| {kind: 'opencode'; command: ChannelCommand; ownServer: boolean}
	| {kind: 'agy'; brainDir: string; conversationId: string | null}
	| {kind: 'other'};

export function agyBrainDir(home: string): string {
	return path.join(home, '.gemini', 'antigravity-cli', 'brain');
}

/**
 * The space's agent. Codex and agy are reached through the session their
 * running agent recorded: a record from an earlier agent process names a
 * conversation nobody is looking at.
 */
export function agentEndpoint(target: {
	profile: Pick<ResolvedAgentProfile, 'command' | 'args' | 'env'>;
	session: AgentSession | undefined;
	/** Undefined when they could not be listed: no session is then known to be the running agent's. */
	processes: () => ReadonlyMap<number, {started: string}> | undefined;
	/** The agent's directory, where its side commands run. */
	cwd: string;
	baseEnv?: NodeJS.ProcessEnv;
}): AgentEndpoint {
	const {command: program} = target.profile;
	if (isClaudeCommand(program)) return {kind: 'claude'};
	const side = profileSideCommand(target.profile, target.baseEnv);
	if (!side) return {kind: 'other'};
	const {executable, env} = sideCommandSpawn(side, target.baseEnv);
	const command = {executable, env, cwd: target.cwd};
	const ownedSession = () => {
		const {session} = target;
		if (!session) return null;
		const processes = target.processes();
		return processes && isOwnerAlive(session, processes)
			? session.sessionId
			: null;
	};
	if (isOpencodeCommand(program))
		return {
			kind: 'opencode',
			command,
			ownServer: hasOwnOpencodeServer(target.profile),
		};
	if (isCodexCommand(program))
		return {kind: 'codex', command, threadId: ownedSession()};
	if (isAgyCommand(program))
		return {
			kind: 'agy',
			brainDir: agyBrainDir(agentHome(env, target.cwd)),
			conversationId: ownedSession(),
		};
	return {kind: 'other'};
}
