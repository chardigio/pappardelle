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
// integration-tests/verify-inbox-agy.ts checks the format against a real agy.

import {stripVTControlCharacters} from 'node:util';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {
	CHANNEL_TIMEOUT_MS,
	lastLine,
	runChannelCommand,
	type AgentEndpoint,
	type ChannelCommand,
	type ChannelRun,
} from './agent-endpoint.ts';
import {opencodeService} from './opencode-service.ts';
import type {AgentStateReport} from './agent-state.ts';
import {pathExists} from './path-exists.ts';
import type {ChannelResult, NativeChannel} from './space-message.ts';

// Codex pauses its queue after an interrupted turn until someone types, so a
// message queued then would sit unseen.
const CODEX_INTERRUPTED = '■ Conversation interrupted';
const CODEX_OUTPUT = '• ';

/** The lines on an agent's screen while its input box is on it, no turn running. */
function restingScreen(report: AgentStateReport): string[] | null {
	return report.state === 'idle' || report.state === 'draft'
		? stripVTControlCharacters(report.screen).split('\n')
		: null;
}

function codexInterrupted(lines: readonly string[]): boolean {
	const interrupted = lines.findLastIndex(line =>
		line.startsWith(CODEX_INTERRUPTED),
	);
	return (
		interrupted !== -1 &&
		interrupted > lines.findLastIndex(line => line.startsWith(CODEX_OUTPUT))
	);
}

// Each may stand past the Command Center, whose edge is a `│` and a space.
const CODEX_HEADER = /^(?:[^│]*│ )?\s*>_ OpenAI Codex \(/;
const CODEX_PROMPT = /^(?:[^│]*│ )?›(?:[ \u2801-\u28FF]|$)/;

/**
 * Whether Codex shows a conversation with no prompt in it yet, as after /new or
 * /clear. Its hook hears of that one only at its first prompt, so the recorded
 * thread is the one before it.
 */
function codexUnprompted(lines: readonly string[]): boolean {
	const header = lines.findLastIndex(line => CODEX_HEADER.test(line));
	// The input box has the same `›` as the prompts above it.
	return (
		header !== -1 &&
		lines.slice(header).filter(line => CODEX_PROMPT.test(line)).length < 2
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
			const resting = restingScreen(report);
			if (resting && codexInterrupted(resting)) {
				return {
					kind: 'unavailable',
					reason: 'codex holds its queue after an interrupted turn',
				};
			}

			if (resting && codexUnprompted(resting)) {
				return {
					kind: 'unavailable',
					reason: 'codex shows a new conversation',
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

export function opencodeApiChannel(
	endpoint: AgentEndpoint & {kind: 'opencode'},
	sender: string,
	run: ChannelRun = runChannelCommand,
): NativeChannel {
	const service = opencodeService(endpoint, run);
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

			const session = await service.session();
			if (session.kind === 'unavailable') return session;
			const sent = await service.call(
				'POST',
				`/api/session/${session.id}/prompt`,
				{text: body, delivery: 'queue', metadata: {pappardelleFrom: sender}},
			);
			switch (sent.kind) {
				case 'ok': {
					return {kind: 'delivered'};
				}

				// A request the service turned down queued nothing.
				case 'rejected': {
					return {kind: 'unavailable', reason: sent.detail};
				}

				case 'failed': {
					return {kind: 'failed', detail: sent.detail};
				}
			}
		},
	};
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

/** The receiving space's own channel, or null where it has none and a message is typed. */
export function channelFor(
	endpoint: AgentEndpoint,
	sender: string,
	run?: ChannelRun,
): NativeChannel | null {
	switch (endpoint.kind) {
		case 'opencode': {
			return endpoint.unreachable === null
				? opencodeApiChannel(endpoint, sender, run)
				: null;
		}

		case 'codex': {
			return endpoint.threadId
				? codexQueueChannel(endpoint.command, endpoint.threadId, run)
				: null;
		}

		case 'agy': {
			return endpoint.conversationId
				? agyInboxChannel({
						brainDir: endpoint.brainDir,
						conversationId: endpoint.conversationId,
						sender,
					})
				: null;
		}

		case 'claude':
		case 'other': {
			return null;
		}
	}
}
