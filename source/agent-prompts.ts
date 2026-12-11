// The port a space's agent answers through about the prompt it is blocked on:
// what the agent itself recorded of it, and, where the agent takes answers
// from outside its TUI, the reply.

import type {PermissionPrompt, QuestionDialog} from './agent-screen.ts';
import type {Unavailable} from './backend-port.ts';
import type {PendingPrompt} from './pending-prompt.ts';

/** What the screen shows of a prompt, as the agent draws it. */
export type ShownPrompt = {
	permission: PermissionPrompt | null;
	question: QuestionDialog | null;
};

export type PromptLookup =
	| {kind: 'prompt'; prompt: PendingPrompt}
	| {kind: 'none'}
	/** The agent has prompts pending, but none is the one on screen. */
	| {kind: 'unmatched'; reason: string}
	| Unavailable;

/** One answer per question, in the prompt's order. */
export type QuestionAnswer = {picks: string[]; text: string | null};

export type PromptReply =
	| {kind: 'approval'; grant: 'once' | 'deny'}
	| {kind: 'question'; answers: QuestionAnswer[]};

export type ReplyOutcome =
	| {kind: 'replied'}
	/** The prompt replied to is no longer the one pending: nothing was answered. */
	| {kind: 'changed'}
	| {kind: 'refused'; reason: string}
	| Unavailable;

export type AgentPrompts = {
	read(shown: ShownPrompt): Promise<PromptLookup>;
	/** Null where the agent takes answers only as keys in its TUI. */
	reply:
		| ((prompt: PendingPrompt, reply: PromptReply) => Promise<ReplyOutcome>)
		| null;
};
