// Which agent a space runs and how to reach it outside its TUI: the session
// it recorded, and the command its side tools run as. Space messages and
// prompt lookups both start here.

import {homedir} from 'node:os';
import path from 'node:path';
import {isOwnerAlive, type AgentSession} from './agent-sessions.ts';
import {
	isAgyCommand,
	isClaudeCommand,
	isCodexCommand,
	isOpencodeCommand,
} from './config-launch-flags.ts';
import type {ResolvedAgentProfile} from './config.ts';
import {profileSideCommand, sideCommandSpawn} from './side-command.ts';

/** How a side command, such as `codex queue`, runs for the space's agent. */
export type ChannelCommand = {
	executable: string;
	env: NodeJS.ProcessEnv;
	cwd: string;
};

// A TUI started with its own server keeps it to itself.
const OPENCODE_OWN_SERVER = /(?:^|\s)--(?:standalone|server)(?:[\s=]|$)/;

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
	processes: () => ReadonlyMap<number, {started: string}>;
	/** The agent's directory, where its side commands run. */
	cwd: string;
	baseEnv?: NodeJS.ProcessEnv;
}): AgentEndpoint {
	const {command: program, args} = target.profile;
	if (isClaudeCommand(program)) return {kind: 'claude'};
	const side = profileSideCommand(target.profile);
	if (!side) return {kind: 'other'};
	const {executable, env} = sideCommandSpawn(side, target.baseEnv);
	const command = {executable, env, cwd: target.cwd};
	const ownedSession = () =>
		target.session && isOwnerAlive(target.session, target.processes())
			? target.session.sessionId
			: null;
	if (isOpencodeCommand(program))
		return {
			kind: 'opencode',
			command,
			ownServer: OPENCODE_OWN_SERVER.test(`${program} ${args}`),
		};
	if (isCodexCommand(program))
		return {kind: 'codex', command, threadId: ownedSession()};
	if (isAgyCommand(program))
		return {
			kind: 'agy',
			brainDir: agyBrainDir(env['HOME'] || homedir()),
			conversationId: ownedSession(),
		};
	return {kind: 'other'};
}
