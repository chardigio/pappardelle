// The receiving harnesses' own channels for a space message (space-message.ts).
//
// codex: `codex queue` hands the message to the recorded session, which takes
// it at once when idle and after the turn when working, and leaves a draft
// alone.
// OpenCode 2: its background service's documented HTTP API, through
// `opencode2 api`, queues the message on the space's session the same way.
// agy: agy agents message each other through a file inbox in the recipient
// conversation's brain directory, a message file and an `undelivered` marker,
// which the recipient reads at its next turn or between steps. It is agy's
// internal format, and a drop doesn't wake an idle agent, so an idle agy with
// an empty input box is typed into instead.

import {stripVTControlCharacters} from 'node:util';
import {mkdir, realpath, rename, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {isOwnerAlive, type AgentSession} from './agent-sessions.ts';
import type {AgentStateReport} from './agent-state.ts';
import {
	isAgyCommand,
	isCodexCommand,
	isOpencodeCommand,
} from './config-launch-flags.ts';
import type {ResolvedAgentProfile} from './config.ts';
import {pathExists} from './path-exists.ts';
import {profileSideCommand, sideCommandSpawn} from './side-command.ts';
import type {ChannelResult, NativeChannel} from './space-message.ts';
import {commandFailedMessage, runProcess} from './subprocess.ts';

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

/** How a side command is spawned: its executable, environment and directory. */
export type ChannelCommand = {
	executable: string;
	env: NodeJS.ProcessEnv;
	cwd: string;
};

// Codex pauses its queue after an interrupted turn until someone types, so a
// message queued then would sit unseen.
const CODEX_INTERRUPTED = '■ Conversation interrupted';
const CODEX_OUTPUT = '• ';

function codexInterrupted(report: AgentStateReport): boolean {
	if (report.state !== 'idle' && report.state !== 'draft') return false;
	const lines = stripVTControlCharacters(report.screen).split('\n');
	const interrupted = lines.findLastIndex(line =>
		line.startsWith(CODEX_INTERRUPTED),
	);
	return (
		interrupted !== -1 &&
		interrupted > lines.findLastIndex(line => line.startsWith(CODEX_OUTPUT))
	);
}

// The recorded thread is gone, so nothing was queued.
const CODEX_NO_THREAD = 'no rollout found';

// A codex from before `queue` reads it as a prompt and rejects the flags with
// its argument parser's usage-error exit.
const CLAP_USAGE_ERROR_EXIT = 2;
const CODEX_WITHOUT_QUEUE =
	/unexpected argument '--thread'|unrecognized subcommand 'queue'/;

export function codexQueueChannel(
	command: ChannelCommand,
	threadId: string,
	run: ChannelRun = runChannelCommand,
): NativeChannel {
	return {
		name: 'codex-queue',
		async deliver(body, report) {
			if (codexInterrupted(report)) {
				return {
					kind: 'unavailable',
					reason: 'codex holds its queue after an interrupted turn',
				};
			}

			const result = await run(
				command.executable,
				['queue', '--thread', threadId, '--message', body],
				{env: command.env, cwd: command.cwd, timeoutMs: CHANNEL_TIMEOUT_MS},
			);
			switch (result.kind) {
				case 'spawn-error': {
					return {kind: 'unavailable', reason: result.message};
				}

				case 'timed-out': {
					return {kind: 'failed', detail: 'codex queue timed out'};
				}

				case 'exited': {
					if (result.code === 0) return {kind: 'delivered'};
					if (
						result.code === CLAP_USAGE_ERROR_EXIT &&
						CODEX_WITHOUT_QUEUE.test(result.stderr)
					) {
						return {kind: 'unavailable', reason: 'this codex has no queue'};
					}

					if (result.stderr.includes(CODEX_NO_THREAD)) {
						return {kind: 'unavailable', reason: lastLine(result.stderr)};
					}

					return {kind: 'failed', detail: lastLine(result.stderr)};
				}
			}
		},
	};
}

// The OpenCode logo shows only on the home screen, above an empty box.
const OPENCODE_HOME_SCREEN = '█▀▀█ █▀▀█ █▀▀█ █▀▀▄';
const HTTP_CLIENT_ERROR = /^HTTP 4\d\d /m;
// Flags that keep an OpenCode TUI off the shared background service.
const OPENCODE_OWN_SERVER = /(?:^|\s)--(?:standalone|server)(?:[\s=]|$)/;

type OpencodeSession = {
	id?: unknown;
	location?: {directory?: unknown};
	time?: {viewed?: unknown; updated?: unknown};
};

/**
 * The space's session among every session the service holds: the one in the
 * agent's directory that was viewed last, which is the one its TUI shows.
 */
export async function opencodeSessionFor(
	listing: string,
	directory: string,
): Promise<string | undefined> {
	let sessions: OpencodeSession[];
	try {
		const parsed = JSON.parse(listing) as {data?: unknown};
		sessions = Array.isArray(parsed.data)
			? (parsed.data as OpencodeSession[])
			: [];
	} catch {
		return undefined;
	}

	const [here, ...dirs] = await Promise.all([
		canonical(directory),
		...sessions.map(async session => {
			const dir = session.location?.directory;
			return typeof dir === 'string' ? canonical(dir) : undefined;
		}),
	]);
	let best: {id: string; at: number} | undefined;
	for (const [index, session] of sessions.entries()) {
		if (typeof session.id !== 'string' || dirs[index] !== here) continue;
		const at = Number(session.time?.viewed ?? session.time?.updated ?? 0);
		if (!best || at > best.at) best = {id: session.id, at};
	}

	return best?.id;
}

export function opencodeApiChannel(
	command: ChannelCommand,
	sender: string,
	run: ChannelRun = runChannelCommand,
): NativeChannel {
	const opencode = async (...args: string[]) =>
		run(command.executable, args, {
			env: command.env,
			cwd: command.cwd,
			timeoutMs: CHANNEL_TIMEOUT_MS,
		});
	return {
		name: 'opencode-api',
		async deliver(body, report) {
			// After /new the TUI shows its home screen with no session yet, and the
			// service still lists the old one, which nobody is looking at.
			if (
				stripVTControlCharacters(report.screen).includes(OPENCODE_HOME_SCREEN)
			) {
				return {kind: 'unavailable', reason: 'OpenCode is on its home screen'};
			}

			// `opencode api` starts the service when none runs, and then the
			// space's TUI isn't on it; `service status` only looks.
			const status = await opencode('service', 'status');
			if (
				status.kind !== 'exited' ||
				status.code !== 0 ||
				!status.stdout.trim().startsWith('http')
			) {
				return {kind: 'unavailable', reason: 'no OpenCode service is running'};
			}

			const listing = await opencode('api', 'GET', '/api/session');
			if (listing.kind !== 'exited' || listing.code !== 0) {
				return {
					kind: 'unavailable',
					reason: 'the OpenCode service did not answer',
				};
			}

			const session = await opencodeSessionFor(listing.stdout, command.cwd);
			if (!session) {
				return {
					kind: 'unavailable',
					reason: `no OpenCode session in ${command.cwd}`,
				};
			}

			const sent = await opencode(
				'api',
				'POST',
				`/api/session/${session}/prompt`,
				'--data',
				JSON.stringify({
					text: body,
					delivery: 'queue',
					metadata: {pappardelleFrom: sender},
				}),
			);
			if (sent.kind === 'exited' && sent.code === 0) return {kind: 'delivered'};
			if (sent.kind !== 'exited') {
				return {
					kind: 'failed',
					detail:
						sent.kind === 'timed-out' ? 'opencode api timed out' : sent.message,
				};
			}

			const output = `${sent.stdout}\n${sent.stderr}`;
			const detail = apiErrorMessage(output) ?? lastLine(output);
			// A request the service turned down queued nothing.
			return HTTP_CLIENT_ERROR.test(output)
				? {kind: 'unavailable', reason: detail}
				: {kind: 'failed', detail};
		},
	};
}

/** The `message` of the JSON error `opencode api` prints above its HTTP status. */
function apiErrorMessage(output: string): string | undefined {
	for (const line of output.split('\n')) {
		try {
			const parsed = JSON.parse(line) as {message?: unknown};
			if (typeof parsed.message === 'string') return parsed.message;
		} catch {}
	}

	return undefined;
}

/** Where agy keeps its conversations' state under a HOME. */
export function agyBrainDir(home: string): string {
	return path.join(home, '.gemini', 'antigravity-cli', 'brain');
}

export function agyInboxChannel(options: {
	brainDir: string;
	conversationId: string;
	sender: string;
	newId?: () => string;
	now?: () => Date;
}): NativeChannel {
	const {brainDir, conversationId, sender} = options;
	const newId = options.newId ?? (() => crypto.randomUUID());
	const now = options.now ?? (() => new Date());
	return {
		name: 'agy-inbox',
		async deliver(body, report: AgentStateReport): Promise<ChannelResult> {
			// Only a turn reads the inbox; typing starts one.
			if (report.state === 'idle') {
				return {kind: 'unavailable', reason: 'agy is idle'};
			}

			const conversation = path.join(brainDir, conversationId);
			if (!(await pathExists(conversation))) {
				return {
					kind: 'unavailable',
					reason: `no agy conversation ${conversationId}`,
				};
			}

			const messages = path.join(conversation, '.system_generated', 'messages');
			const id = newId();
			const message = {
				id,
				recipient: conversationId,
				sender: `pappardelle-${sender}`,
				priority: 'MESSAGE_PRIORITY_HIGH',
				timestamp: now().toISOString(),
				renderDetails: {messageTitle: `Message from ${sender}`},
				content: body,
			};
			try {
				await mkdir(path.join(messages, 'undelivered'), {recursive: true});
				// agy reads the message when it sees the marker, so the message is
				// whole on disk first, written beside its directory so agy never
				// finds a half-written file in it.
				const staged = path.join(
					conversation,
					'.system_generated',
					`.message-${id}.tmp`,
				);
				await writeFile(staged, JSON.stringify(message), {mode: 0o644});
				await rename(staged, path.join(messages, `${id}.json`));
				await writeFile(path.join(messages, 'undelivered', id), '');
			} catch (error) {
				return {
					kind: 'failed',
					detail: `could not drop a message in agy conversation ${conversationId}: ${(error as Error).message}`,
				};
			}

			return {kind: 'delivered'};
		},
	};
}

/**
 * The receiving space's own channel, or null where it has none and a message
 * is typed. Codex and agy need the session their running agent recorded: a
 * record from an earlier agent process names a conversation nobody is
 * looking at.
 */
export function channelFor(target: {
	profile: Pick<ResolvedAgentProfile, 'command' | 'args' | 'env'>;
	session: AgentSession | undefined;
	processes: () => ReadonlyMap<number, {started: string}>;
	/** The receiving agent's directory, where its side commands run. */
	cwd: string;
	sender: string;
	baseEnv?: NodeJS.ProcessEnv;
	run?: ChannelRun;
}): NativeChannel | null {
	const side = profileSideCommand(target.profile);
	if (!side) return null;
	const {executable, env} = sideCommandSpawn(side, target.baseEnv);
	const command = {executable, env, cwd: target.cwd};
	const ownedSession = () =>
		target.session && isOwnerAlive(target.session, target.processes())
			? target.session
			: undefined;
	if (isOpencodeCommand(target.profile.command)) {
		return OPENCODE_OWN_SERVER.test(
			`${target.profile.command} ${target.profile.args}`,
		)
			? null
			: opencodeApiChannel(command, target.sender, target.run);
	}

	if (isCodexCommand(target.profile.command)) {
		const session = ownedSession();
		return session
			? codexQueueChannel(command, session.sessionId, target.run)
			: null;
	}

	if (isAgyCommand(target.profile.command)) {
		const session = ownedSession();
		return session
			? agyInboxChannel({
					brainDir: agyBrainDir(env['HOME'] || homedir()),
					conversationId: session.sessionId,
					sender: target.sender,
				})
			: null;
	}

	return null;
}

async function canonical(directory: string): Promise<string> {
	try {
		return await realpath(directory);
	} catch {
		return path.resolve(directory);
	}
}

function lastLine(text: string): string {
	const lines = text.trim().split('\n');
	return lines.at(-1) ?? '';
}
