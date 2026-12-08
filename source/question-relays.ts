// Question relays: a space's question or permission prompt its supervisor,
// the relayer, mirrored in its own dialog. The chef may answer it in the
// space instead; then the relayer's mirror is moot, and Pappardelle dismisses
// it once every question in it was resolved there and tells the relayer what
// happened (question-relay-watch.ts).

import type {AgentStateReport} from './agent-state.ts';
import type {QuestionDialog} from './agent-screen.ts';
import type {RelayAnswer} from './agent-prompts.ts';
import {flat, unwrapped, type PendingPrompt} from './pending-prompt.ts';

/**
 * How a relayed prompt ended in its space: `closed` by the chef there (the
 * transcript tells what was chosen, if anything), or with its agent `exited`.
 */
export type RelayOutcome = 'closed' | 'exited';

export function relayOutcome(status: 'gone' | 'exited'): RelayOutcome {
	return status === 'exited' ? 'exited' : 'closed';
}

export type RelayState =
	| {kind: 'open'}
	/** The relayer's `space_answer` is pressing in the space since `since`. */
	| {kind: 'answering'; since: string}
	/** The relayer's `space_answer` took it. */
	| {kind: 'answered'}
	/** It ended in the space; `told` once `space_answer` said so. */
	| {kind: 'resolved'; outcome: RelayOutcome; told: boolean};

/** What a relayed prompt showed, as the relayer copied it. */
export type RelayedPrompt = {
	/** Stays the same while the prompt is up, however it is redrawn or navigated. */
	fingerprint: string;
	question: string;
};

export type QuestionRelay = RelayedPrompt & {
	key: string;
	group: string;
	/** The tab header the relayer gives this space's question. */
	header: string;
	/** The space that recorded the relay and asks it in its own dialog. */
	relayer: string;
	state: RelayState;
	createdAt: string;
	/** When the relayer's dialog holding it was seen to close. */
	dialogEndedAt: string | null;
};

export type ResolvedRelay = QuestionRelay & {
	state: Extract<RelayState, {kind: 'resolved'}>;
};

export const isResolved = (relay: QuestionRelay): relay is ResolvedRelay =>
	relay.state.kind === 'resolved';

// The watcher and `space_answer` both move a relay, each from what it read
// a moment ago, so a move lands only while the row is still as read.
export interface QuestionRelayDao {
	/** Saves each relay, replacing the one of the same space. */
	save(relays: readonly QuestionRelay[]): Promise<void>;
	/** Moves the relay to `to`; false when its row is no longer as read. */
	transition(relay: QuestionRelay, to: RelayState): Promise<boolean>;
	/** Stamps the group's relays whose dialog end isn't stamped yet. */
	markDialogEnded(group: string, at: string): Promise<void>;
	get(key: string): QuestionRelay | null;
	group(group: string): QuestionRelay[];
	list(): QuestionRelay[];
	/** Deletes every relay of these groups. */
	deleteGroups(groups: readonly string[]): Promise<void>;
	/** Deletes the relays of these spaces. */
	deleteRelays(keys: readonly string[]): Promise<void>;
}

/**
 * A relay whose relayer's dialog closed this long ago no longer stands for
 * anything the relayer is about to do.
 */
export const RELAY_EXPIRY_MS = 10 * 60_000;

/** How long a relay watcher follows its group, and a relay counts at most. */
export const RELAY_LIFETIME_MS = 12 * 60 * 60_000;

/** An `answering` mark older than this was left by an answer that died. */
export const ANSWERING_STALE_MS = 30_000;

export function newRelayGroupId(): string {
	return `r${crypto.randomUUID().slice(0, 7)}`;
}

/** The space's short number, as the relayer names it: 696 for STA-696, dq9 for pappardelle-dq9. */
export function relayHeader(key: string): string {
	return key.slice(key.lastIndexOf('-') + 1);
}

/** How every note Pappardelle types into a supervisor starts. */
export const FROM_PAPPARDELLE = '[from pappardelle]';

/**
 * Each row a person picks, label and description together: where a long
 * label wraps into the description depends on the pane's width.
 */
function choices(
	options: ReadonlyArray<{label: string; description?: string}>,
): string[] {
	return options.map(option =>
		unwrapped(`${option.label}${option.description ?? ''}`),
	);
}

function shownChoices(question: QuestionDialog): string[] {
	return choices(
		question.options.filter(
			option => option.number !== question.textOption?.number,
		),
	);
}

/** The question a relay asks the chef for a prompt its agent recorded. */
function recordedQuestion(
	prompt: PendingPrompt,
	report: AgentStateReport,
): string {
	switch (prompt.kind) {
		case 'question': {
			const shown = report.question
				? unwrapped(report.question.question)
				: null;
			const asked =
				prompt.questions.find(
					question => unwrapped(question.question) === shown,
				) ?? prompt.questions[0];
			return flat(asked?.question ?? '');
		}

		case 'plan_approval': {
			return flat(report.permission?.question ?? 'Approve the plan?');
		}

		case 'approval': {
			return flat(report.permission?.question ?? `Allow ${prompt.tool}?`);
		}
	}
}

/**
 * What a space shows that its supervisor can relay, or null. A prompt its
 * agent recorded is known by its id, so another under the same headers reads
 * as gone. A permission prompt cut off at the top can't be told from the
 * next one.
 */
export function relayedPrompt(report: AgentStateReport): RelayedPrompt | null {
	const {question, permission, prompt} = report;
	if (report.state !== 'question' && report.state !== 'permission') return null;
	if (prompt?.source.kind === 'structured')
		return {
			fingerprint: JSON.stringify(['call', prompt.source.id]),
			question: recordedQuestion(prompt, report),
		};

	if (report.state === 'question' && question) {
		const tabs = question.tabs.map(tab => flat(tab));
		const several = tabs.length > 1;
		return {
			// The current question of a multi-question dialog changes as the
			// chef moves between its tabs; the tabs don't.
			fingerprint: several
				? JSON.stringify(['question', tabs])
				: JSON.stringify([
						'question',
						tabs,
						unwrapped(question.question),
						shownChoices(question),
					]),
			question: flat(question.question),
		};
	}

	if (report.state === 'permission' && permission && !permission.cutOff) {
		return {
			fingerprint: JSON.stringify([
				'permission',
				flat(permission.tool),
				permission.subagent,
				// Not the description: a tip Claude draws above it wraps into it
				// in a narrow pane.
				unwrapped(permission.command),
			]),
			question: flat(permission.question),
		};
	}

	return null;
}

export type PromptStatus = 'shows' | 'gone' | 'exited' | 'unknown';

const byCall = (fingerprint: string) => fingerprint.startsWith('["call",');

/** Whether a space still shows the prompt that was relayed. */
export function relayStatus(
	relay: Pick<QuestionRelay, 'fingerprint'>,
	report: AgentStateReport,
): PromptStatus {
	if (report.state === 'exited' || report.state === 'no_session')
		return 'exited';
	const shown = relayedPrompt(report);
	if (shown) {
		if (shown.fingerprint === relay.fingerprint) return 'shows';
		// One read from the agent's record and one from the screen can't be
		// compared.
		return byCall(shown.fingerprint) === byCall(relay.fingerprint)
			? 'gone'
			: 'unknown';
	}

	// Blocked on a prompt the screen didn't parse, or one cut off at the top.
	if (report.state === 'question' || report.state === 'permission')
		return 'unknown';
	return 'gone';
}

export type DialogMatch = 'match' | 'typing' | 'none';

const sameSet = (a: readonly string[], b: readonly string[]) =>
	new Set(a).size === new Set(b).size && a.every(item => b.includes(item));

/**
 * Whether the relayer's agent shows its dialog for this group, told by its
 * tab headers, which `relay` handed out: the relayer words its questions its
 * own way. An agy dialog draws no tabs, so it is told by the space's
 * question. `typing`: the chef is writing in its free-text row.
 */
export function relayDialog(
	relays: readonly QuestionRelay[],
	relayer: AgentStateReport,
): DialogMatch {
	const {question} = relayer;
	if (relayer.state !== 'question' || !question || relays.length === 0)
		return 'none';
	const tabs = question.tabs.map(tab => flat(tab));
	const headers = relays.map(relay => relay.header);
	const [only] = relays;
	const matches =
		tabs.length > 0
			? sameSet(tabs, headers)
			: relays.length === 1 &&
				unwrapped(question.question).includes(unwrapped(only!.question));
	if (!matches) return 'none';
	const row = question.textOption;
	return row && (row.open || row.text !== '') ? 'typing' : 'match';
}

/** How one relay ended, for the relayer. */
export function relayEnding(
	relay: QuestionRelay,
	outcome: RelayOutcome,
	answer: RelayAnswer,
): string {
	if (outcome === 'exited') return `${relay.key}'s agent exited`;
	if (answer.kind === 'answered')
		return `${relay.key} answered in the space: ${answer.text}`;
	return answer.kind === 'declined'
		? `${relay.key} declined in the space`
		: `${relay.key}'s prompt ended in the space`;
}

/** The message the relayer's agent gets once its dialog was dismissed. */
export function relayNote(endings: readonly string[]): string {
	return `${FROM_PAPPARDELLE} ${endings.join('. ')}. Your question was dismissed; don't answer ${endings.length === 1 ? 'it' : 'them'} again`;
}

/** Whether a relay no longer stands for anything the relayer is about to do. */
export function relayExpired(relay: QuestionRelay, now: Date): boolean {
	return (
		now.getTime() - Date.parse(relay.createdAt) >= RELAY_LIFETIME_MS ||
		(relay.dialogEndedAt !== null &&
			now.getTime() - Date.parse(relay.dialogEndedAt) >= RELAY_EXPIRY_MS)
	);
}

/**
 * Whether a relay is still open: neither answered nor ended in its space, and
 * not expired. An `answering` mark is an open relay mid-press.
 */
export function isOpenRelay(relay: QuestionRelay, now: Date): boolean {
	return (
		(relay.state.kind === 'open' || relay.state.kind === 'answering') &&
		!relayExpired(relay, now)
	);
}

/**
 * Whether a relay is still its relayer's to answer: open, or ended in its
 * space before the relayer's answer heard so.
 */
export function isUnfinishedRelay(relay: QuestionRelay, now: Date): boolean {
	return (
		isOpenRelay(relay, now) ||
		(relay.state.kind === 'resolved' &&
			!relay.state.told &&
			!relayExpired(relay, now))
	);
}

/** An `answering` mark left by an answer that died counts as open. */
export function isWatched(relay: QuestionRelay, now: Date): boolean {
	return (
		relay.state.kind === 'open' ||
		(relay.state.kind === 'answering' &&
			now.getTime() - Date.parse(relay.state.since) >= ANSWERING_STALE_MS)
	);
}
