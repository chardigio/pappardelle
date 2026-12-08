// The relay watcher: follows one relay group while the sous-chef's dialog
// for it is up. Once every relayed prompt has ended in its space, the dialog
// is moot: it presses Escape on it and tells the sous-chef what happened.
// The sous-chef's turn is held by that dialog, so nothing else can.

import type {RelayAnswer} from './agent-prompts.ts';
import type {AgentStateReport} from './agent-state.ts';
import {
	isResolved,
	isWatched,
	RELAY_LIFETIME_MS,
	relayDialog,
	relayEnding,
	relayNote,
	relayOutcome,
	relayStatus,
	type DialogMatch,
	type QuestionRelay,
	type QuestionRelayDao,
	type ResolvedRelay,
} from './question-relays.ts';
import type {SendOutcome} from './schedule.ts';

export type RelayWatchDeps = {
	group: string;
	relays: QuestionRelayDao;
	/** A space's agent, or null when the backend could not be asked. */
	read: (key: string) => Promise<AgentStateReport | null>;
	/** Main's agent, where the sous-chef runs. */
	readMain: () => Promise<AgentStateReport | null>;
	pressEscapeOnMain: () => Promise<'sent' | 'no-session' | 'failed'>;
	sendToMain: (text: string) => Promise<SendOutcome>;
	/** What the chef chose in the space, when its transcript shows it. */
	answerOf: (relay: QuestionRelay) => Promise<RelayAnswer>;
	log: (entry: {
		action: 'answer' | 'send';
		sent: string;
		detail: string;
	}) => Promise<void>;
	now: () => Date;
	/** Resolves early when a reported status changes, else after `ms`. */
	waitForChange: (ms: number) => Promise<void>;
};

const POLL_MS = 2000;
// A redraw can drop a prompt from one read; an answer keeps it gone.
const ENDED_READS = 2;
const CLOSED_READS = 2;
// The sous-chef may show the chef context before asking.
const DIALOG_APPEAR_MS = 10 * 60_000;
const DISMISS_SETTLE_MS = 3000;
const DISMISS_POLL_MS = 250;
// Claude writes the chef's answer to its transcript a moment after the
// dialog leaves the screen.
const ANSWER_WAIT_MS = 5000;

type Dismissed = {endings: string[]; lastSent?: SendOutcome};

/** Follows the group until it is done; resolves when the watcher should exit. */
export async function watchRelayGroup(deps: RelayWatchDeps): Promise<void> {
	const started = deps.now().getTime();
	const endedReads = new Map<string, EndedReads>();
	let dialogSeen = false;
	let closedReads: SpacedReads | undefined;
	// Endings once Escape went to main, before its dialog was seen to close.
	let escaped: string[] | null = null;
	let dismissed: Dismissed | null = null;
	const elapsed = () => deps.now().getTime() - started;

	for (;;) {
		const relays = deps.relays.group(deps.group);
		if (relays.length === 0) return;
		if (elapsed() >= RELAY_LIFETIME_MS) {
			await deps.relays.deleteGroups([deps.group]);
			return;
		}

		if (dismissed) {
			const note = relayNote(dismissed.endings);
			const sent = await deps.sendToMain(note);
			// A draft can hold the note for hours; one line per outcome.
			if (sent !== dismissed.lastSent) {
				await deps.log({action: 'send', sent: note, detail: sent});
				dismissed.lastSent = sent;
			}
			// The note is all that tells the sous-chef why its dialog went, so a
			// draft or a busy agent is waited out. Unsent, the endings still reach
			// it through space_answer.
			if (sent === 'sent') {
				await deps.relays.deleteGroups([deps.group]);
				return;
			}

			if (sent === 'unsubmitted' || sent === 'no-session') {
				await stampDialogEnded(deps);
				return;
			}

			await deps.waitForChange(POLL_MS);
			continue;
		}

		await resolveEnded(relays, endedReads, deps);
		const current = deps.relays.group(deps.group);
		const main = await deps.readMain();
		if (main === null) {
			await deps.waitForChange(POLL_MS);
			continue;
		}

		if (main.state === 'exited' || main.state === 'no_session') {
			await stampDialogEnded(deps);
			return;
		}

		const match: DialogMatch = relayDialog(current, main);
		if (match !== 'none') {
			dialogSeen = true;
			closedReads = undefined;
		} else if (dialogSeen) {
			closedReads = spacedRead(closedReads, deps.now().getTime());
			if (closedReads.count >= CLOSED_READS) {
				if (escaped) {
					dismissed = {endings: escaped};
					continue;
				}

				// The chef answered or dismissed it; what ended in the spaces
				// reaches the sous-chef through space_answer.
				await stampDialogEnded(deps);
				return;
			}
		} else if (elapsed() >= DIALOG_APPEAR_MS) {
			// The sous-chef never asked: nothing stands for these relays.
			await deps.relays.deleteGroups([deps.group]);
			return;
		}

		const ended = current.filter(relay => isResolved(relay));
		if (!escaped && match === 'match' && ended.length === current.length) {
			const pressed = await dismiss(ended, deps);
			if (pressed) {
				escaped = pressed.endings;
				if (pressed.closed) {
					dismissed = {endings: pressed.endings};
					continue;
				}
			}
		}

		await deps.waitForChange(POLL_MS);
	}
}

type SpacedReads = {count: number; last: number};

/** A status event wakes the watcher early, so reads count a poll apart. */
function spacedRead(seen: SpacedReads | undefined, now: number): SpacedReads {
	if (!seen) return {count: 1, last: now};
	return now - seen.last >= POLL_MS ? {count: seen.count + 1, last: now} : seen;
}

type EndedReads = SpacedReads & {status: 'gone' | 'exited'};

async function resolveEnded(
	relays: readonly QuestionRelay[],
	endedReads: Map<string, EndedReads>,
	deps: RelayWatchDeps,
): Promise<void> {
	const now = deps.now().getTime();
	for (const relay of relays) {
		if (!isWatched(relay, deps.now())) continue;
		const report = await deps.read(relay.key);
		const status = report ? relayStatus(relay, report) : 'unknown';
		if (status === 'shows') endedReads.delete(relay.key);
		if (status !== 'gone' && status !== 'exited') continue;
		const seen = endedReads.get(relay.key);
		const reads = {
			status,
			...spacedRead(seen?.status === status ? seen : undefined, now),
		};
		endedReads.set(relay.key, reads);
		if (reads.count >= ENDED_READS) {
			await deps.relays.transition(relay, {
				kind: 'resolved',
				outcome: relayOutcome(status),
				told: false,
			});
		}
	}
}

async function dismiss(
	relays: readonly ResolvedRelay[],
	deps: RelayWatchDeps,
): Promise<{endings: string[]; closed: boolean} | null> {
	// Checked again just before the key, which would otherwise land in
	// whatever main shows by then.
	const main = await deps.readMain();
	if (!main || relayDialog(relays, main) !== 'match') return null;
	// A newer relay of the same space takes its row, and its dialog the same
	// header, while main was read.
	if (!sameRelays(relays, deps.relays.group(deps.group))) return null;
	const pressed = await deps.pressEscapeOnMain();
	const closed = pressed === 'sent' && (await dialogCloses(relays, deps));
	await deps.log({
		action: 'answer',
		sent: 'Escape',
		detail: `dismissed the relayed question: ${closed ? 'closed' : `still up (${pressed})`}`,
	});
	if (pressed !== 'sent') return null;
	const endings = await Promise.all(
		relays.map(async relay =>
			relayEnding(
				relay,
				relay.state.outcome,
				relay.state.outcome === 'closed'
					? await answerOnceWritten(relay, deps)
					: {kind: 'unrecorded'},
			),
		),
	);
	return {endings, closed};
}

async function answerOnceWritten(
	relay: QuestionRelay,
	deps: RelayWatchDeps,
): Promise<RelayAnswer> {
	const deadline = deps.now().getTime() + ANSWER_WAIT_MS;
	for (;;) {
		const answer = await deps.answerOf(relay);
		if (answer.kind !== 'unrecorded' || deps.now().getTime() >= deadline)
			return answer;
		await deps.waitForChange(DISMISS_POLL_MS);
	}
}

function sameRelays(
	read: readonly QuestionRelay[],
	now: readonly QuestionRelay[],
): boolean {
	return (
		read.length === now.length &&
		now.every(relay => isResolved(relay)) &&
		read.every(relay => now.some(row => row.key === relay.key))
	);
}

async function dialogCloses(
	relays: readonly QuestionRelay[],
	deps: RelayWatchDeps,
): Promise<boolean> {
	const deadline = deps.now().getTime() + DISMISS_SETTLE_MS;
	while (deps.now().getTime() < deadline) {
		await deps.waitForChange(DISMISS_POLL_MS);
		const main = await deps.readMain();
		// Judged by the screen: an interrupted turn may leave the hook's
		// question status behind.
		if (main && !main.question) return true;
		if (main && relayDialog(relays, main) === 'none') return true;
	}

	return false;
}

async function stampDialogEnded(deps: RelayWatchDeps): Promise<void> {
	await deps.relays.markDialogEnded(deps.group, deps.now().toISOString());
}
