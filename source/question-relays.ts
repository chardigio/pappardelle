// Question relays: a space's question or permission prompt the sous-chef
// mirrored to the chef in its own dialog. The chef may answer it in the space
// instead; then the sous-chef's mirror is moot, and Pappardelle dismisses it
// once every question in it was resolved there and tells the sous-chef what
// happened (question-relay-watch.ts).

import {randomUUID} from 'node:crypto';
import type {AgentStateReport} from './agent-state.ts';
import {onReviewStep, type QuestionDialog} from './agent-screen.ts';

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
	/** The sous-chef's `space_answer` is pressing in the space since `since`. */
	| {kind: 'answering'; since: string}
	/** The sous-chef's `space_answer` took it. */
	| {kind: 'answered'}
	/** It ended in the space; `told` once `space_answer` said so. */
	| {kind: 'resolved'; outcome: RelayOutcome; told: boolean};

/**
 * A dialog of several questions shows one at a time, so each one's question
 * and choices are kept by tab, from the space's transcript, to tell the
 * dialog from the next one under the same headers.
 */
export type RelayPages = Record<number, string>;

/** One question of an AskUserQuestion call, as the transcript records it. */
export type AskedQuestion = {
	header: string;
	question: string;
	options: Array<{label: string; description?: string}>;
};

/** What a relayed prompt showed, as the sous-chef copied it. */
export type RelayedPrompt = {
	/** Stays the same while the prompt is up, however it is redrawn or navigated. */
	fingerprint: string;
	question: string;
};

export type QuestionRelay = RelayedPrompt & {
	/**
	 * Every tab's page of a multi-question dialog, from the space's transcript,
	 * so a replacement under the same headers reads as gone. Empty when the
	 * transcript didn't hold the call.
	 */
	pages: RelayPages;
	key: string;
	group: string;
	/** The tab header the sous-chef gives this space's question. */
	header: string;
	state: RelayState;
	createdAt: string;
	/** When the sous-chef's dialog holding it was seen to close. */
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
 * A relay whose sous-chef dialog closed this long ago no longer stands for
 * anything the sous-chef is about to do.
 */
export const RELAY_EXPIRY_MS = 10 * 60_000;

/** How long a relay watcher follows its group, and a relay counts at most. */
export const RELAY_LIFETIME_MS = 12 * 60 * 60_000;

/** An `answering` mark older than this was left by an answer that died. */
export const ANSWERING_STALE_MS = 30_000;

export function newRelayGroupId(): string {
	return `r${randomUUID().slice(0, 7)}`;
}

/** The space's short number, as the sous-chef names it: 696 for STA-696, dq9 for pappardelle-dq9. */
export function relayHeader(key: string): string {
	return key.slice(key.lastIndexOf('-') + 1);
}

const flat = (text: string) => text.replaceAll(/\s+/g, ' ').trim();

/** No whitespace: a pane's width moves wraps, and text across fields. */
export const unwrapped = (text: string) => text.replaceAll(/\s+/g, '');

/** How every note Pappardelle types into the sous-chef starts. */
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

const pageOf = (question: string, rows: string[]) =>
	JSON.stringify([unwrapped(question), rows]);

/** The page a question dialog shows, or null on its review step, which asks nothing. */
const shownPage = (question: QuestionDialog) =>
	onReviewStep(question.options)
		? null
		: pageOf(question.question, shownChoices(question));

/** Every tab's page of a dialog, from the questions its call asked. */
export function pagesOf(asked: readonly AskedQuestion[]): RelayPages {
	return Object.fromEntries(
		asked.map((question, tab) => [
			tab,
			pageOf(question.question, choices(question.options)),
		]),
	);
}

/**
 * A relayed prompt as its transcript call asked it: every tab's page, and a
 * question the chef's answer names even when the relay was made on the
 * review step.
 */
export function askedPrompt(
	prompt: RelayedPrompt,
	asked: readonly AskedQuestion[],
): RelayedPrompt & Pick<QuestionRelay, 'pages'> {
	const shown =
		asked.find(
			question => unwrapped(question.question) === unwrapped(prompt.question),
		) ?? asked[0]!;
	return {...prompt, question: flat(shown.question), pages: pagesOf(asked)};
}

type TranscriptPart = {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	tool_use_id?: unknown;
	is_error?: unknown;
	input?: {questions?: unknown};
};

type TranscriptEntry = {
	timestamp?: unknown;
	parts: TranscriptPart[];
	answers?: unknown;
};

/** The entries of a Claude transcript that can hold AskUserQuestion calls or their results. */
function* askEntries(jsonl: string): Generator<TranscriptEntry> {
	for (const line of jsonl.split('\n')) {
		if (
			!line.includes('AskUserQuestion') &&
			!line.includes('"tool_result"') &&
			!line.includes('"answers"')
		)
			continue;
		let entry: {
			timestamp?: unknown;
			message?: {content?: unknown};
			toolUseResult?: {answers?: unknown};
		};
		try {
			entry = JSON.parse(line) as typeof entry;
		} catch {
			continue;
		}

		yield {
			timestamp: entry.timestamp,
			parts: Array.isArray(entry.message?.content)
				? (entry.message.content as TranscriptPart[])
				: [],
			answers: entry.toolUseResult?.answers,
		};
	}
}

/** An AskUserQuestion call's id and questions, or null for any other part. */
function askCall(
	part: TranscriptPart,
): {id: string; questions: AskedQuestion[]} | null {
	return part.type === 'tool_use' &&
		part.name === 'AskUserQuestion' &&
		typeof part.id === 'string' &&
		Array.isArray(part.input?.questions)
		? {id: part.id, questions: part.input.questions as AskedQuestion[]}
		: null;
}

/**
 * The questions of the AskUserQuestion call a space's dialog shows, from its
 * Claude transcript: the last call still waiting for its result under the
 * dialog's headers that asks the question on screen, or on the review step,
 * which shows none, the last such call under them. Null when none does, as
 * before Claude has written the call.
 */
export function askedInTranscript(
	jsonl: string,
	dialog: QuestionDialog,
): AskedQuestion[] | null {
	const tabs = dialog.tabs.map(tab => flat(tab));
	const shown = unwrapped(dialog.question);
	const review = onReviewStep(dialog.options);
	const waiting = new Map<string, AskedQuestion[]>();
	for (const {parts} of askEntries(jsonl)) {
		for (const part of parts) {
			const call = askCall(part);
			if (call) waiting.set(call.id, call.questions);
			else if (
				part.type === 'tool_result' &&
				typeof part.tool_use_id === 'string'
			)
				waiting.delete(part.tool_use_id);
		}
	}

	return (
		[...waiting.values()].findLast(
			asked =>
				asked.length === tabs.length &&
				asked.every((question, tab) => flat(question.header) === tabs[tab]) &&
				(review ||
					asked.some(question => unwrapped(question.question) === shown)),
		) ?? null
	);
}

/**
 * What a space shows that the sous-chef can relay, or null. A permission
 * prompt cut off at the top can't be told from the next one.
 */
export function relayedPrompt(report: AgentStateReport): RelayedPrompt | null {
	const {question, permission} = report;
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

/** Whether a space still shows the prompt that was relayed. */
export function relayStatus(
	relay: Pick<QuestionRelay, 'fingerprint' | 'pages'>,
	report: AgentStateReport,
): PromptStatus {
	if (report.state === 'exited' || report.state === 'no_session')
		return 'exited';
	const shown = relayedPrompt(report);
	if (shown) {
		const page = report.question ? shownPage(report.question) : null;
		const pages = Object.values(relay.pages);
		// Any tab may be on screen, and an unstyled capture can't say which.
		const samePage =
			page === null || pages.length === 0 || pages.includes(page);
		return shown.fingerprint === relay.fingerprint && samePage
			? 'shows'
			: 'gone';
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
 * Whether main's agent shows the sous-chef's dialog for this group, told by
 * its tab headers, which `relay` handed out: the sous-chef words its
 * questions its own way. An agy dialog draws no tabs, so it is told by the
 * space's question. `typing`: the chef is writing in its free-text row.
 */
export function relayDialog(
	relays: readonly QuestionRelay[],
	main: AgentStateReport,
): DialogMatch {
	const {question} = main;
	if (main.state !== 'question' || !question || relays.length === 0)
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

/** How one relay ended, for the sous-chef. */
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
		: `${relay.key} closed in the space`;
}

/** The message main's agent gets once its dialog was dismissed. */
export function relayNote(endings: readonly string[]): string {
	return `${FROM_PAPPARDELLE} ${endings.join('. ')}. Your question was dismissed; don't answer ${endings.length === 1 ? 'it' : 'them'} again`;
}

/** What a space's transcript records of the chef's reply to a relayed question. */
export type RelayAnswer =
	| {kind: 'answered'; text: string}
	| {kind: 'declined'}
	// The call is there but its result isn't yet.
	| {kind: 'unrecorded'}
	// No transcript holds a call for it, so none will hold its answer.
	| {kind: 'untracked'};

/**
 * The chef's reply to a relayed question, from the space's transcript: the
 * latest result after the relay of an AskUserQuestion call that asks its
 * question. Answers name it among their pairs, several reading as
 * `"question"="answer"` pairs as Claude reports them; a declined call is an
 * error result for the call's id. Untracked when no call asks it, as for a
 * permission prompt.
 */
export function answerInTranscript(
	jsonl: string,
	relay: Pick<QuestionRelay, 'question' | 'createdAt'>,
): RelayAnswer {
	const after = Date.parse(relay.createdAt);
	const calls = new Set<string>();
	let found: RelayAnswer = {kind: 'unrecorded'};
	for (const {timestamp, parts, answers} of askEntries(jsonl)) {
		for (const part of parts) {
			const call = askCall(part);
			if (
				call?.questions.some(
					question => flat(question.question) === relay.question,
				)
			)
				calls.add(call.id);
		}

		if (typeof timestamp !== 'string' || Date.parse(timestamp) < after)
			continue;
		if (answers && typeof answers === 'object') {
			const pairs = Object.entries(answers as Record<string, unknown>).map(
				([question, answer]) => [flat(question), String(answer)] as const,
			);
			if (!pairs.some(([question]) => question === relay.question)) continue;
			found = {
				kind: 'answered',
				text:
					pairs.length === 1
						? pairs[0]![1]
						: pairs
								.map(([question, answer]) => `"${question}"="${answer}"`)
								.join(', '),
			};
		} else if (
			parts.some(
				part =>
					part.type === 'tool_result' &&
					part.is_error === true &&
					typeof part.tool_use_id === 'string' &&
					calls.has(part.tool_use_id),
			)
		)
			found = {kind: 'declined'};
	}

	return found.kind === 'unrecorded' && calls.size === 0
		? {kind: 'untracked'}
		: found;
}

/** Whether a relay no longer stands for anything the sous-chef is about to do. */
export function relayExpired(relay: QuestionRelay, now: Date): boolean {
	return (
		now.getTime() - Date.parse(relay.createdAt) >= RELAY_LIFETIME_MS ||
		(relay.dialogEndedAt !== null &&
			now.getTime() - Date.parse(relay.dialogEndedAt) >= RELAY_EXPIRY_MS)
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
