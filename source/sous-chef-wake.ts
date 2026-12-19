// Sous-chef wake-ups: between its turns the sous-chef runs nothing, so
// Pappardelle sends it a note when a space blocks, goes idle or closes, the
// changes `watch --until blocked --until idle` reports. The note goes through
// the sous-chef's own channel where it has one (Claude Code's inbox, Codex's
// queue), and is typed into its input box only where that can't take it. The sous-chef's
// own `space_watch` results acknowledge what it has seen, so a change it
// already read during its turn doesn't wake it again.

import {
	BLOCKED,
	type AgentState,
	type AgentStateReport,
} from './agent-state.ts';
import {
	changesSince,
	decodeCursor,
	encodeCursor,
	snapshot,
	stateOf,
	targetStates,
	type WatchCursor,
} from './space-watch.ts';
import {unwrapped} from './pending-prompt.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import type {SendOutcome} from './schedule.ts';
import {deliverSpaceMessage, type NativeChannel} from './space-message.ts';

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

/**
 * The note for `changes`, measured against `baseline`. Only a space waiting on
 * a person, or with a deferred wake-up, needs its details read; the note gives
 * a cursor for just those, so the sous-chef's context gets nothing else.
 */
export function wakeNote(
	changes: ReadonlyArray<
		Pick<AgentStateReport, 'key' | 'state' | 'deferredSchedules'>
	>,
	baseline: WatchCursor,
): string {
	const needsDetails = (change: (typeof changes)[number]) =>
		BLOCKED.includes(change.state) || Boolean(change.deferredSchedules?.length);
	// What waits on a person leads, so the note opens with what to act on.
	const ordered = [
		...changes.filter(change => needsDetails(change)),
		...changes.filter(change => !needsDetails(change)),
	];
	const list = ordered
		.map(({key, state}) => `${key} ${said(state)}`)
		.join(', ');
	const detailed = ordered
		.filter(change => needsDetails(change))
		.map(({key}) => key);
	if (detailed.length === 0) return `${FROM_PAPPARDELLE} ${list}`;
	const cursor = encodeCursor(
		Object.fromEntries(
			detailed.flatMap(key =>
				baseline[key] === undefined ? [] : [[key, baseline[key]]],
			),
		),
	);
	return `${FROM_PAPPARDELLE} ${list}. Call space_watch with keys ${JSON.stringify(detailed)}, since "${cursor}" and timeout_seconds 1 for the details`;
}

/**
 * The reports that may wake the sous-chef. Idle is where a partner agent waits
 * for its next message, and a chat bot goes idle after each one it answers, so
 * a partner is news only while it waits on a person.
 */
export async function withoutRestingPartners(
	reports: readonly AgentStateReport[],
	isPartnerAgent: (key: string) => Promise<boolean>,
): Promise<AgentStateReport[]> {
	const wakes = await Promise.all(
		reports.map(
			async ({key, state}) =>
				BLOCKED.includes(state) || !(await isPartnerAgent(key)),
		),
	);
	return reports.filter((_, index) => wakes[index]);
}

export type SousChefWakeDeps = {
	/**
	 * Every space but main, and those of `also` that are gone, or null when
	 * the runtime could not be asked.
	 */
	readSpaces: (also: readonly string[]) => Promise<AgentStateReport[] | null>;
	readMain: () => Promise<AgentStateReport | null>;
	/**
	 * Types into main's input box. `force` replaces a note of ours left there.
	 */
	sendToMain: (text: string, options: {force: boolean}) => Promise<SendOutcome>;
	/**
	 * Posts to the sous-chef's Claude Code inbox; false when it couldn't.
	 * Absent outside a Claude Code session.
	 */
	postToMain?: (text: string) => Promise<boolean>;
	/** The sous-chef harness's own message channel, if it has one. */
	mainChannel?: () => Promise<NativeChannel | null>;
	/** The sous-chef's `space_watch` results since the last call. */
	takeAcks: () => WatchAck[];
	log: (entry: {
		sent: string;
		/** `failed`: a channel may have taken it, so it is held, not typed. */
		detail: SendOutcome | 'failed';
		via: NativeChannel['name'] | 'input';
		reason?: string;
	}) => void;
	now: () => Date;
	/** Resolves early when a reported status changes, else after `ms`. */
	waitForChange: (ms: number) => Promise<void>;
	running: () => boolean;
	/** Where a restarted loop takes up from: the baseline its last run reported. */
	since?: WatchCursor;
	/** The baseline as it changes, for a restarted loop to take up from. */
	reportBaseline: (cursor: string) => void;
};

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
		// A closed space is kept while the runtime still lists it, as it does
		// one whose companion runs on, so it isn't reported closed again.
		const kept = news.has(key) ? baseline[key] : seen[key];
		if (kept !== undefined) next[key] = kept;
	}

	return next;
}

function acknowledge(
	baseline: WatchCursor,
	acks: readonly WatchAck[],
): WatchCursor {
	const next = new Map(Object.entries(baseline));
	for (const {keys, cursor} of acks) {
		for (const key of keys) {
			const seen = cursor[key];
			if (seen === undefined) next.delete(key);
			else next.set(key, seen);
		}
	}

	return Object.fromEntries(next);
}

/** How long a note posted to the inbox has to start a turn. */
const TURN_STARTS_MS = 10_000;
const TURN_POLL_MS = 500;

/**
 * Whether the sous-chef started a turn: the inbox gives no reply, and a post
 * it took but dropped would otherwise be lost.
 */
async function startsTurn(deps: SousChefWakeDeps): Promise<boolean> {
	const until = deps.now().getTime() + TURN_STARTS_MS;
	do {
		await deps.waitForChange(TURN_POLL_MS);
		const main = await deps.readMain();
		if (main && main.state !== 'idle' && main.state !== 'draft') return true;
	} while (deps.now().getTime() < until);

	return false;
}

async function mainChannel(
	deps: SousChefWakeDeps,
): Promise<NativeChannel | null> {
	const post = deps.postToMain;
	if (post) {
		return {
			name: 'claude-inbox',
			async deliver(note) {
				if (!(await post(note)))
					return {kind: 'unavailable', reason: 'the inbox took nothing'};
				return (await startsTurn(deps))
					? {kind: 'delivered'}
					: {kind: 'failed', detail: 'no turn started'};
			},
		};
	}

	return (await deps.mainChannel?.()) ?? null;
}

export async function wakeSousChef(deps: SousChefWakeDeps): Promise<void> {
	let baseline: WatchCursor | null = deps.since ?? null;
	let reported: string | null = null;
	let pendingSince: number | null = null;
	let lastOutcome: SendOutcome | undefined;
	/** The last note typed into main that it didn't take. */
	let unsent: string | null = null;
	/** A note a channel may have taken: never sent again, typed or otherwise. */
	let held: string | null = null;
	const settle = async (next: WatchCursor) => {
		baseline = next;
		const cursor = encodeCursor(next);
		if (cursor !== reported) deps.reportBaseline(cursor);
		reported = cursor;
		await deps.waitForChange(POLL_MS);
	};

	while (deps.running()) {
		// Taken before the read, so the read is never older than what they say.
		const acks = deps.takeAcks();
		if (baseline !== null) baseline = acknowledge(baseline, acks);
		// A closed space is asked after no more, so it is forgotten once the
		// runtime stops listing it.
		const reports = await deps.readSpaces(
			Object.entries(baseline ?? {})
				.filter(([, seen]) => stateOf(seen) !== 'no_session')
				.map(([key]) => key),
		);
		if (reports === null) {
			await deps.waitForChange(POLL_MS);
			continue;
		}

		const seen = snapshot(reports);
		// What a new sous-chef finds is its On Invocation routine's to read.
		baseline ??= advance({}, seen, new Set());
		const news = changesSince(baseline, reports, TARGETS);
		if (news.length === 0) {
			pendingSince = null;
			await settle(advance(baseline, seen, new Set()));
			continue;
		}

		const now = deps.now().getTime();
		pendingSince ??= now;
		const newsKeys = new Set(news.map(report => report.key));
		if (now - pendingSince >= COALESCE_MS) {
			const main = await deps.readMain();
			const late = deps.takeAcks();
			if (late.length > 0) {
				// What the sous-chef just read may be this news; read again first.
				baseline = acknowledge(baseline, late);
				continue;
			}

			const note = wakeNote(news, baseline);
			let delivered = false;
			// Typed only into an idle input box, or over our own unsent note.
			const typing = main && deliverable(main, unsent);
			// A channel leaves a draft, which is the person's, where it is.
			const channel =
				main && (main.state === 'idle' || main.state === 'draft')
					? await mainChannel(deps)
					: null;
			if (main && note !== held && (channel ?? typing)) {
				let typed = false;
				const outcome = await deliverSpaceMessage(main, note, {
					channel,
					async send(body) {
						if (!typing) return main.state === 'draft' ? 'draft' : 'busy';
						typed = true;
						return deps.sendToMain(body, typing);
					},
				});
				switch (outcome.kind) {
					case 'delivered': {
						deps.log({sent: note, detail: 'sent', via: outcome.channel});
						delivered = true;
						break;
					}

					case 'channel-failed': {
						deps.log({
							sent: note,
							detail: 'failed',
							via: outcome.channel,
							reason: outcome.detail,
						});
						held = note;
						break;
					}

					case 'sent':
					case 'refused': {
						if (!typed) break;
						const sent = outcome.kind === 'sent' ? 'sent' : outcome.reason;
						// A draft can hold a note for hours; one line per note and outcome.
						if (sent !== lastOutcome) {
							deps.log({
								sent: note,
								detail: sent,
								via: 'input',
								...(outcome.fallback
									? {
											reason: `${outcome.fallback.channel}: ${outcome.fallback.reason}`,
										}
									: {}),
							});
							lastOutcome = sent;
						}

						if (sent === 'sent') delivered = true;
						else unsent = note;
						break;
					}
				}
			}

			if (delivered) {
				newsKeys.clear();
				pendingSince = null;
				lastOutcome = undefined;
				unsent = null;
				held = null;
			}
		}

		await settle(advance(baseline, seen, newsKeys));
	}
}
