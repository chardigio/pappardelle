// Sous-chef wake-ups: between its turns the sous-chef runs nothing, so
// Pappardelle types a note into it when a space blocks, goes idle or closes,
// the changes `watch --until blocked --until idle` reports. The sous-chef's
// own `space_watch` results acknowledge what it has seen, so a change it
// already read during its turn doesn't wake it again.

import type {AgentState, AgentStateReport} from './agent-state.ts';
import {
	changesSince,
	decodeCursor,
	encodeCursor,
	snapshot,
	stateOf,
	targetStates,
	type WatchCursor,
} from './space-watch.ts';
import type {SendOutcome} from './schedule.ts';

export const WAKE_PREFIX = '[from pappardelle]';

const TARGETS = targetStates(['blocked', 'idle'])!;

const POLL_MS = 2000;
/** A burst of changes goes out as one note. */
export const COALESCE_MS = 3000;

/** What one of the sous-chef's `space_watch` calls showed it. */
export type WatchAck = {keys: string[]; cursor: WatchCursor};

/** A `watch --json` result as the sous-chef got it, or null. */
export function parseWatchAck(line: string): WatchAck | null {
	let value: {changes?: unknown; cursor?: unknown};
	try {
		value = JSON.parse(line) as typeof value;
	} catch {
		return null;
	}

	const cursor =
		typeof value.cursor === 'string' ? decodeCursor(value.cursor) : null;
	if (!cursor || !Array.isArray(value.changes)) return null;
	const keys = value.changes
		.map(change => (change as {key?: unknown}).key)
		.filter((key): key is string => typeof key === 'string');
	return {keys, cursor};
}

const said = (state: AgentState) => (state === 'no_session' ? 'closed' : state);

/** The note that wakes the sous-chef. */
export function wakeNote(
	changes: ReadonlyArray<{key: string; state: AgentState}>,
	cursor: string,
): string {
	const list = changes.map(({key, state}) => `${key} ${said(state)}`);
	return `${WAKE_PREFIX} ${list.join(', ')}. Call space_watch with since "${cursor}" and timeout_seconds 1 for the details`;
}

export type SousChefWakeDeps = {
	/**
	 * Every space but main, and those of `also` that are gone, or null when
	 * the runtime could not be asked.
	 */
	readSpaces: (also: readonly string[]) => Promise<AgentStateReport[] | null>;
	readMain: () => Promise<AgentStateReport | null>;
	/** `force` replaces a note of ours left in main's input box. */
	sendToMain: (text: string, options: {force: boolean}) => Promise<SendOutcome>;
	/** The sous-chef's `space_watch` results since the last call. */
	takeAcks: () => WatchAck[];
	log: (entry: {sent: string; detail: string}) => void;
	now: () => Date;
	/** Resolves early when a reported status changes, else after `ms`. */
	waitForChange: (ms: number) => Promise<void>;
	running: () => boolean;
};

/** No whitespace: the input box wraps a long note at the pane's width. */
const unwrapped = (text: string) => text.replaceAll(/\s+/g, '');

/**
 * Whether main can take a note: idle, or holding exactly the note it last
 * failed to submit. Anything a person added makes it their draft.
 */
function deliverable(
	main: AgentStateReport,
	unsent: string | null,
): {force: boolean} | null {
	if (main.state === 'idle') return {force: false};
	if (
		main.state === 'draft' &&
		unsent !== null &&
		main.composer !== null &&
		unwrapped(main.composer) === unwrapped(unsent)
	)
		return {force: true};
	return null;
}

/**
 * The cursor of what the sous-chef has seen: each space as it last showed,
 * except one with news, which keeps what it showed before it.
 */
function advance(
	baseline: WatchCursor,
	seen: WatchCursor,
	news: ReadonlySet<string>,
): WatchCursor {
	const next: WatchCursor = {};
	for (const key of Object.keys({...baseline, ...seen})) {
		const kept = news.has(key) ? baseline[key] : seen[key];
		// A closed space the sous-chef has seen is forgotten.
		if (kept !== undefined && stateOf(kept) !== 'no_session') next[key] = kept;
	}

	return next;
}

function acknowledge(baseline: WatchCursor, acks: readonly WatchAck[]): void {
	for (const {keys, cursor} of acks) {
		for (const key of keys) {
			const seen = cursor[key];
			if (seen === undefined) delete baseline[key];
			else baseline[key] = seen;
		}
	}
}

/** Wakes the sous-chef until `running` turns false. */
export async function wakeSousChef(deps: SousChefWakeDeps): Promise<void> {
	let baseline: WatchCursor | null = null;
	let pendingSince: number | null = null;
	let lastOutcome: SendOutcome | undefined;
	/** The last note typed into main that it didn't take. */
	let unsent: string | null = null;

	while (deps.running()) {
		const reports = await deps.readSpaces(Object.keys(baseline ?? {}));
		if (reports === null) {
			await deps.waitForChange(POLL_MS);
			continue;
		}

		const seen = snapshot(reports);
		if (baseline === null) {
			// What a new sous-chef finds is its On Invocation routine's to read.
			baseline = advance({}, seen, new Set());
			deps.takeAcks();
		}

		acknowledge(baseline, deps.takeAcks());
		const news = changesSince(baseline, reports, TARGETS);
		if (news.length === 0) {
			pendingSince = null;
			baseline = advance(baseline, seen, new Set());
			await deps.waitForChange(POLL_MS);
			continue;
		}

		const now = deps.now().getTime();
		pendingSince ??= now;
		const newsKeys = new Set(news.map(report => report.key));
		if (now - pendingSince >= COALESCE_MS) {
			const main = await deps.readMain();
			const delivery = main && deliverable(main, unsent);
			if (delivery) {
				const note = wakeNote(
					news.map(({key, state}) => ({key, state})),
					encodeCursor(baseline),
				);
				const sent = await deps.sendToMain(note, delivery);
				// A draft can hold a note for hours; one line per note and outcome.
				if (sent !== lastOutcome) {
					deps.log({sent: note, detail: sent});
					lastOutcome = sent;
				}

				if (sent === 'sent') {
					newsKeys.clear();
					pendingSince = null;
					lastOutcome = undefined;
					unsent = null;
				} else {
					unsent = note;
				}
			}
		}

		baseline = advance(baseline, seen, newsKeys);
		await deps.waitForChange(POLL_MS);
	}
}
