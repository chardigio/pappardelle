// One agent messaging another space's agent: tagged with who sent it, and
// handed to the receiving harness's own channel when it has one, so nothing is
// typed over the receiver's work. Typing into its input box is the fallback.

import {isEndedAgentState, type AgentStateReport} from './agent-state.ts';
import type {SendOutcome} from './schedule.ts';

/** A receiving harness's own way to take a message without typing. */
export type ChannelName = 'codex-queue' | 'opencode-api' | 'agy-inbox';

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

export type MessageRefusal = Exclude<SendOutcome, 'sent'> | 'exited';

export type SpaceMessageOutcome =
	| {kind: 'delivered'; channel: ChannelName}
	| {kind: 'sent'}
	| {kind: 'channel-failed'; channel: ChannelName; detail: string}
	| {kind: 'refused'; reason: MessageRefusal};

export type SpaceMessageDeps = {
	channel: NativeChannel | null;
	/** Type the body into the receiver's input box and submit it. */
	send: (body: string) => Promise<SendOutcome>;
	/** Told why a channel couldn't take the message before it is typed. */
	onUnavailable?: (channel: ChannelName, reason: string) => void;
};

/**
 * The text a receiver gets. It starts with `[`, so no agent reads it as a
 * slash command, skill, shell escape or note.
 */
export function formatSpaceMessage(sender: string, text: string): string {
	return `[from ${sender}] ${text} (to reply: space_message to ${sender})`;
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
		};
	}

	if (deps.channel) {
		const result = await deps.channel.deliver(body, report);
		switch (result.kind) {
			case 'delivered': {
				return {kind: 'delivered', channel: deps.channel.name};
			}

			case 'failed': {
				return {
					kind: 'channel-failed',
					channel: deps.channel.name,
					detail: result.detail,
				};
			}

			case 'unavailable': {
				deps.onUnavailable?.(deps.channel.name, result.reason);
				break;
			}
		}
	}

	const sent = await deps.send(body);
	return sent === 'sent' ? {kind: 'sent'} : {kind: 'refused', reason: sent};
}
