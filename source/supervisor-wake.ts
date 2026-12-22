// Wake-ups: between its turns a supervisor (the sous-chef, or a parent
// space) runs nothing, so Pappardelle sends it a note when a space of its
// station blocks, goes idle or closes, the changes `watch --until blocked
// --until idle` reports. The note goes through the supervisor's own channel
// where it has one (Claude Code's inbox, Codex's queue), and is typed into its
// input box only where that can't take it. The supervisor's own `space_watch`
// results acknowledge what it has seen, so a change it already read during its
// turn doesn't wake it again.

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
import type {createLogger} from './logger.ts';
import {isNotAsked, notAskedMessage, type NotAsked} from './not-asked.ts';
import {unwrapped} from './pending-prompt.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import type {SendOutcome} from './schedule.ts';
import {deliverSpaceMessage, type NativeChannel} from './space-message.ts';
import {parentOf, supervisorOf, type Stations} from './station.ts';
import type {PidLock} from './tui-marker.ts';

const TARGETS = targetStates(['blocked', 'idle'])!;
const WAITS_ON_A_PERSON = targetStates(['blocked'])!;

const POLL_MS = 2000;
/** A burst of changes goes out as one note. */
export const COALESCE_MS = 3000;
/** How long the loop fails to cover its station before the log says so: one slow read is no outage. */
const OUTAGE_MS = 10_000;

/** What one of the supervisor's `space_watch` calls showed it. */
export type WatchAck = {keys: string[]; cursor: WatchCursor};

/** A `watch --json` result as the supervisor got it, or null. */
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

/** How a supervisor's loop treats a space. */
type Cover =
	| {kind: 'own'}
	/**
	 * In the station of `parent`, which runs no loop of its own (a Codex or
	 * OpenCode parent can't): its supervisor hears the news and passes it on.
	 */
	| {kind: 'for-parent'; parent: string}
	| {kind: 'none'};

const coverOf =
	(
		stations: Stations,
		supervisor: string,
		/** The parents whose own loop runs. */
		looping: ReadonlySet<string>,
	) =>
	(key: string): Cover => {
		if (key === supervisor) return {kind: 'none'};
		const over = supervisorOf(stations, key);
		if (over === supervisor) return {kind: 'own'};
		return supervisorOf(stations, over) === supervisor && !looping.has(over)
			? {kind: 'for-parent', parent: over}
			: {kind: 'none'};
	};

function newsSince(
	baseline: WatchCursor,
	reports: readonly AgentStateReport[],
	/** The spaces whose idle is no news, only what they wait on a person for. */
	idleIsNoNews: (key: string) => boolean,
): AgentStateReport[] {
	return reports.filter(
		report =>
			changesSince(
				baseline,
				[report],
				idleIsNoNews(report.key) ? WAITS_ON_A_PERSON : TARGETS,
			).length > 0,
	);
}

export type WakeChange = Pick<
	AgentStateReport,
	'key' | 'state' | 'deferredSchedules'
> & {
	/** The parent the supervisor passes this on to, when the space is not its own. */
	parent?: string;
};

/**
 * The note for `changes`, measured against `baseline`. Only a space waiting on
 * a person, or with a deferred wake-up, needs its details read; the note gives
 * a cursor for just those, so the supervisor's context gets nothing else.
 */
export function wakeNote(
	changes: readonly WakeChange[],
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
		.map(
			({key, state, parent}) =>
				`${key} ${said(state)}${parent === undefined ? '' : ` (child of ${parent})`}`,
		)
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
 * The reports that may wake a supervisor. Idle is where a partner agent waits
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

export type SupervisorWakeDeps = {
	/** Who supervises whom. */
	stations: () => Stations | NotAsked;
	/** Whether a space's own loop covers its station: a running process holds its loop lock. */
	wakeLoopRuns: (key: string) => Promise<boolean>;
	/**
	 * Takes the lock that tells main this loop covers its station, for as long
	 * as this process runs. Absent for main, whose station is nobody else's.
	 */
	takeLoopLock?: () => Promise<PidLock>;
	/**
	 * The spaces with an agent, and those of `also` that are gone, that
	 * `covered` takes.
	 */
	readSpaces: (
		covered: (key: string) => boolean,
		also: readonly string[],
	) => Promise<AgentStateReport[] | NotAsked>;
	readSupervisor: () => Promise<AgentStateReport | null>;
	/**
	 * Types into the supervisor's input box. `force` replaces a note of ours
	 * left there.
	 */
	sendToSupervisor: (
		text: string,
		options: {force: boolean},
	) => Promise<SendOutcome>;
	/**
	 * Posts to the supervisor's Claude Code inbox; false when it couldn't.
	 * Absent outside a Claude Code session.
	 */
	postToSupervisor?: (text: string) => Promise<boolean>;
	/** The supervisor harness's own message channel, if it has one. */
	supervisorChannel?: () => Promise<NativeChannel | null>;
	/** The supervisor's `space_watch` results since the last call. */
	takeAcks: () => WatchAck[];
	log: (entry: {
		sent: string;
		/** `failed`: a channel may have taken it, so it is held, not typed. */
		detail: SendOutcome | 'failed';
		via: NativeChannel['name'] | 'input';
		reason?: string;
	}) => void;
	/** Told when the loop stops covering its station, and when it is back. */
	logger: Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>;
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
 * Whether the supervisor can take a note: idle, or holding exactly the note
 * it last failed to submit. Anything a person added makes it their draft.
 */
export function deliverable(
	supervisor: AgentStateReport,
	unsent: string | null,
): {force: boolean} | null {
	if (supervisor.state === 'idle') return {force: false};
	if (
		supervisor.state === 'draft' &&
		unsent !== null &&
		supervisor.composer !== null &&
		unwrapped(supervisor.composer) === unwrapped(unsent)
	)
		return {force: true};
	return null;
}

/**
 * The cursor of what the supervisor has seen: each space as it last showed,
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

/**
 * What a restart's cursor says of an open space the loop left to another: the
 * supervisor saw nothing of it. It reads as a cursor entry like any other, so
 * it passes through a server that only checks that the cursor decodes.
 */
const LEFT_TO_ANOTHER = 'idle:left';

function withLeft(baseline: WatchCursor, left: ReadonlySet<string>) {
	return {
		...baseline,
		...Object.fromEntries([...left].map(key => [key, LEFT_TO_ANOTHER])),
	};
}

/** The baseline a cursor of `withLeft` holds, and the spaces left to another loop. */
function splitLeft(cursor: WatchCursor): {
	baseline: WatchCursor;
	left: ReadonlySet<string>;
} {
	const entries = Object.entries(cursor);
	return {
		baseline: Object.fromEntries(
			entries.filter(([, seen]) => seen !== LEFT_TO_ANOTHER),
		),
		left: new Set(
			entries
				.filter(([, seen]) => seen === LEFT_TO_ANOTHER)
				.map(([key]) => key),
		),
	};
}

/** How long a note posted to the inbox has to start a turn. */
const TURN_STARTS_MS = 10_000;
const TURN_POLL_MS = 500;

/**
 * Whether the supervisor started a turn: the inbox gives no reply, and a post
 * it took but dropped would otherwise be lost.
 */
async function startsTurn(deps: SupervisorWakeDeps): Promise<boolean> {
	const until = deps.now().getTime() + TURN_STARTS_MS;
	do {
		await deps.waitForChange(TURN_POLL_MS);
		const report = await deps.readSupervisor();
		if (report && report.state !== 'idle' && report.state !== 'draft')
			return true;
	} while (deps.now().getTime() < until);

	return false;
}

async function supervisorChannel(
	deps: SupervisorWakeDeps,
): Promise<NativeChannel | null> {
	const post = deps.postToSupervisor;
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

	return (await deps.supervisorChannel?.()) ?? null;
}

export async function wakeSupervisor(
	supervisor: string,
	deps: SupervisorWakeDeps,
): Promise<void> {
	const since = deps.since ? splitLeft(deps.since) : null;
	let baseline = since?.baseline ?? null;
	let reported: string | null = null;
	let pendingSince: number | null = null;
	let lastOutcome: SendOutcome | undefined;
	/** The last note typed into the supervisor that it didn't take. */
	let unsent: string | null = null;
	/** A note a channel may have taken: never sent again, typed or otherwise. */
	let held: string | null = null;
	/** The open spaces the last pass left to another loop. */
	let uncovered = since?.left ?? new Set<string>();
	/** Absent once taken. */
	let takeLock = deps.takeLoopLock;
	/** The passes in a row that could not cover the station. */
	let outage = null as {since: number; told: boolean} | null;
	const settle = async (next: WatchCursor, left: ReadonlySet<string>) => {
		baseline = next;
		uncovered = left;
		const cursor = encodeCursor(withLeft(next, left));
		if (cursor !== reported) deps.reportBaseline(cursor);
		reported = cursor;
		await deps.waitForChange(POLL_MS);
	};

	const waitOutOutage = async (why: string) => {
		const now = deps.now().getTime();
		outage ??= {since: now, told: false};
		if (!outage.told && now - outage.since >= OUTAGE_MS) {
			outage.told = true;
			deps.logger.warn(`Wake-ups for ${supervisor} are off: ${why}`);
		}

		await deps.waitForChange(POLL_MS);
	};

	while (deps.running()) {
		// Taken before the read, so the read is never older than what they say.
		const acks = deps.takeAcks();
		if (baseline !== null) baseline = acknowledge(baseline, acks);
		const stations = deps.stations();
		if (isNotAsked(stations)) {
			await waitOutOutage(notAskedMessage(stations));
			continue;
		}

		// A partner agent is a parent too, and it is in no registry.
		const parents = [
			...new Set(
				[...stations.open].flatMap(key => parentOf(stations, key) ?? []),
			),
		];
		const loops = await Promise.all(
			parents.map(async key => deps.wakeLoopRuns(key)),
		);
		const looping = new Set(parents.filter((_, index) => loops[index]));
		const cover = coverOf(stations, supervisor, looping);
		// A closed space is asked after no more, so it is forgotten once the
		// runtime stops listing it.
		const reports = await deps.readSpaces(
			key => cover(key).kind !== 'none',
			Object.entries(baseline ?? {})
				.filter(([, seen]) => stateOf(seen) !== 'no_session')
				.map(([key]) => key),
		);
		if (isNotAsked(reports)) {
			await waitOutOutage(notAskedMessage(reports));
			continue;
		}

		const seen = snapshot(reports);
		// What a new supervisor finds is its On Invocation routine's to read.
		baseline ??= advance({}, seen, new Set());
		// Taken only once a pass has read the station, or main would leave the
		// children to a loop that can't.
		if (takeLock) {
			const lock = await takeLock();
			if (!lock.held) {
				const holder =
					lock.holder === null ? 'another process' : `process ${lock.holder}`;
				await waitOutOutage(
					`could not take its loop lock: ${lock.error ?? `${holder} holds it`}`,
				);
				continue;
			}

			takeLock = undefined;
		}

		if (outage?.told) deps.logger.info(`Wake-ups for ${supervisor} are back`);
		outage = null;

		// A parent whose own loop runs goes idle after every note about a
		// child, so its idle tells its supervisor nothing. And an open space
		// this loop starts to cover, a child whose parent's loop stopped, is
		// found as a new supervisor finds its station: only one waiting on a
		// person, which its parent is no longer woken for, is news.
		const takenOver = uncovered;
		const news = newsSince(
			baseline,
			reports,
			key => takenOver.has(key) || looping.has(key),
		);
		const left = new Set(
			[...stations.open].filter(key => cover(key).kind === 'none'),
		);
		if (news.length === 0) {
			pendingSince = null;
			await settle(advance(baseline, seen, new Set()), left);
			continue;
		}

		const now = deps.now().getTime();
		pendingSince ??= now;
		const newsKeys = new Set(news.map(report => report.key));
		if (now - pendingSince >= COALESCE_MS) {
			const shown = await deps.readSupervisor();
			const late = deps.takeAcks();
			if (late.length > 0) {
				// What the supervisor just read may be this news; read again first.
				baseline = acknowledge(baseline, late);
				continue;
			}

			const note = wakeNote(
				news.map(report => {
					const covered = cover(report.key);
					return covered.kind === 'for-parent'
						? {...report, parent: covered.parent}
						: report;
				}),
				baseline,
			);
			let delivered = false;
			// Typed only into an idle input box, or over our own unsent note.
			const typing = shown && deliverable(shown, unsent);
			// A channel leaves a draft, which is the person's, where it is.
			const channel =
				shown && (shown.state === 'idle' || shown.state === 'draft')
					? await supervisorChannel(deps)
					: null;
			if (shown && note !== held && (channel ?? typing)) {
				let typed = false;
				const outcome = await deliverSpaceMessage(shown, note, {
					channel,
					async send(body) {
						if (!typing) return shown.state === 'draft' ? 'draft' : 'busy';
						typed = true;
						return deps.sendToSupervisor(body, typing);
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

		await settle(advance(baseline, seen, newsKeys), left);
	}
}
