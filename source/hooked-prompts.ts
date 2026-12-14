// The prompt an agent with a PreToolUse hook is blocked on: the call its hook
// kept, or, when the hook kept none, a call its transcript holds unfinished.
// Such agents take answers only as keys.

import type {
	AgentPrompts,
	RelayAnswer,
	RelayedQuestion,
} from './agent-prompts.ts';
import type {PendingCall, PendingCallsDao} from './pending-calls.ts';
import {
	newestShown,
	type PendingPrompt,
	type StructuredFrom,
} from './pending-prompt.ts';

export function hookedPrompts({
	statusKey,
	calls,
	transcript,
	unfinished,
	answerIn,
	promptOf,
	hook,
	backup,
}: {
	statusKey: string;
	calls: PendingCallsDao;
	transcript: () => Promise<string | null>;
	/** The calls a transcript holds with no result after them. */
	unfinished: (transcript: string) => PendingCall[];
	/** The chef's reply to a relayed question, as a transcript holds it. */
	answerIn: (transcript: string, asked: RelayedQuestion) => RelayAnswer;
	promptOf: (call: PendingCall, from: StructuredFrom) => PendingPrompt;
	hook: StructuredFrom;
	backup: StructuredFrom;
}): AgentPrompts {
	return {
		async read(shown) {
			const kept = await calls.list(statusKey);
			if (Array.isArray(kept) && kept.length > 0)
				return newestShown(
					kept.map(call => ({prompt: promptOf(call, hook), at: call.at})),
					shown,
				);
			const text = await transcript();
			const left = text === null ? [] : unfinished(text);
			if (left.length === 0 && !Array.isArray(kept)) return kept;
			return newestShown(
				left.map(call => ({prompt: promptOf(call, backup), at: call.at})),
				shown,
			);
		},
		async answer(asked) {
			const text = await transcript();
			return text === null ? {kind: 'untracked'} : answerIn(text, asked);
		},
		reply: null,
	};
}
