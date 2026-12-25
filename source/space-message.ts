// One agent messaging another space's agent: tagged with who sent it, and
// handed to the receiving harness's own channel when it has one, so nothing is
// typed over the receiver's work. Typing into its input box is the fallback.

import {isEndedAgentState, type AgentStateReport} from './agent-state.ts';
import {createLogger} from './logger.ts';
import {unwrapped} from './pending-prompt.ts';
import type {SendOutcome} from './schedule.ts';

const log = createLogger('space-message');

/** A receiving harness's own way to take a message without typing. */
export type ChannelName =
	| 'codex-queue'
	| 'opencode-api'
	| 'agy-inbox'
	/** Only the session's own, so only for Pappardelle's notes to a supervisor. */
	| 'claude-inbox';

export type ChannelResult =
	| {kind: 'delivered'}
	/** Nothing was handed over, so typing it can't deliver it twice. */
	| {kind: 'unavailable'; reason: string}
	/** It may have been handed over, so it is never typed as well. */
	| {kind: 'failed'; detail: string};

export type NativeChannel = {
	name: ChannelName;
	deliver(body: string, report: AgentStateReport): Promise<ChannelResult>;
};

export type MessageRefusal = Exclude<SendOutcome, 'sent'>;

/** A channel that could not take the message, so it was typed instead. */
export type ChannelFallback = {channel: ChannelName; reason: string};

export type SpaceMessageOutcome =
	| {kind: 'delivered'; channel: ChannelName}
	| {kind: 'sent'; fallback: ChannelFallback | null}
	| {kind: 'channel-failed'; channel: ChannelName; detail: string}
	| {
			kind: 'refused';
			reason: MessageRefusal;
			fallback: ChannelFallback | null;
	  };

export type SpaceMessageDeps = {
	channel: NativeChannel | null;
	/** Type the body into the receiver's input box and submit it. */
	send: (body: string) => Promise<SendOutcome>;
};

/**
 * The text a receiver gets. It starts with `[`, so no agent reads it as a
 * slash command, skill, shell escape or note, and ends on a word rather than
 * an `@KEY`, since typed text ending on an @-mention leaves the receiver's
 * mention picker open to take the Enter that submits it.
 */
export function formatSpaceMessage(sender: string, text: string): string {
	return `[from @${sender}] ${text} (reply to @${sender} with space_message)`;
}

/**
 * Whether Pappardelle's own text may be typed into an agent's input box: it
 * is idle, or holds exactly the text it last failed to submit, which `force`
 * replaces. Anything a person added makes it their draft.
 */
export function deliverable(
	report: AgentStateReport,
	unsent: string | null,
): {force: boolean} | null {
	if (report.state === 'idle') return {force: false};
	if (
		report.state === 'draft' &&
		unsent !== null &&
		report.composer !== null &&
		unwrapped(report.composer) === unwrapped(unsent)
	)
		return {force: true};
	return null;
}

export async function deliverSpaceMessage(
	report: AgentStateReport,
	body: string,
	deps: SpaceMessageDeps,
): Promise<SpaceMessageOutcome> {
	// A shell left in the pane would run the message as a command.
	if (isEndedAgentState(report.state)) {
		return {
			kind: 'refused',
			reason: report.state === 'exited' ? 'exited' : 'no-session',
			fallback: null,
		};
	}

	let fallback: ChannelFallback | null = null;
	if (deps.channel) {
		const result = await deps.channel.deliver(body, report);
		switch (result.kind) {
			case 'delivered': {
				return {kind: 'delivered', channel: deps.channel.name};
			}

			case 'failed': {
				log.error(`${deps.channel.name} failed: ${result.detail}`);
				return {
					kind: 'channel-failed',
					channel: deps.channel.name,
					detail: result.detail,
				};
			}

			case 'unavailable': {
				fallback = {channel: deps.channel.name, reason: result.reason};
				break;
			}
		}
	}

	const sent = await deps.send(body);
	return sent === 'sent'
		? {kind: 'sent', fallback}
		: {kind: 'refused', reason: sent, fallback};
}
