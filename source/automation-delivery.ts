// Hands what the automations print to their partner: one queue per partner,
// sent as one message when the partner sits idle, so a burst of output is one
// wake-up and nothing is typed over its work. Delivery is at most once: the
// queue lives in memory, and a body a channel may have taken is never sent
// again.

import {Buffer} from 'node:buffer';
import type {AgentStateRead} from './agent-state.ts';
import type {AutomationOutput} from './automation-runner.ts';
import type {SendOutcome} from './schedule.ts';
import {
	deliverable,
	deliverSpaceMessage,
	type NativeChannel,
} from './space-message.ts';
import {COALESCE_MS} from './supervisor-wake.ts';

/** What a partner's queue holds at most; the oldest output goes first. */
export const MAX_QUEUED_BYTES = 64 * 1024;
/** How long output may wait on a partner that isn't working before the rail says so. */
export const STUCK_MS = 10 * 60_000;
/** Waits between asking for a stopped partner to be started. */
export const START_WAIT = {initialMs: 60_000, maxMs: 15 * 60_000};
/** How often queues are tried when no status changes. */
export const DELIVERY_POLL_MS = 5000;

/**
 * Typed text that ends on an `@name` leaves the receiver's mention picker
 * open to take the Enter that submits it, so a body that would is closed
 * with this.
 */
const AFTER_MENTION = '(end)';

export type PartnerKind = 'launched' | 'attached';

export type StartReason = 'no-session' | 'exited';

export type AutomationDeliveryDeps = {
	now: () => number;
	/** Null for a name that is no longer a configured partner. */
	partnerKind: (partner: string) => PartnerKind | null;
	readState: (partner: string) => Promise<AgentStateRead>;
	channel: (partner: string, sender: string) => Promise<NativeChannel | null>;
	send: (
		partner: string,
		text: string,
		options: {force: boolean},
	) => Promise<SendOutcome>;
	/** Asks the TUI to start a launched partner whose agent isn't running. */
	requestStart: (partner: string, why: StartReason) => void;
	raise: (line: string) => void;
	dismiss: (line: string) => void;
	log: (entry: {
		key: string;
		sent: string;
		detail: string;
		via: string;
	}) => void;
};

type Entry = {automation: string; text: string};

type Queue = {
	entries: Entry[];
	bytes: number;
	/** When the oldest entry still queued arrived. */
	since: number;
	/** When it was last seen working, else `since`: from here the partner could have taken it. */
	waitingSince: number;
	dropped: number;
	/** The body typed last that the partner didn't submit. */
	unsent: string | null;
	lastDetail: string | null;
	raised: string | null;
	/** When it was last asked to start. */
	startedAt: number;
	/** How long after `startedAt` it may be asked again. */
	startWait: number;
};

type Batch = Pick<
	Queue,
	'entries' | 'bytes' | 'dropped' | 'since' | 'waitingSince'
>;

/**
 * One message for everything queued: each automation's consecutive output
 * under one `[from <name>]` header.
 */
export function formatAutomationBody(
	entries: readonly Entry[],
	dropped = 0,
): string {
	const groups: Array<{automation: string; lines: string[]}> = [];
	for (const entry of entries) {
		const last = groups.at(-1);
		if (last?.automation === entry.automation) last.lines.push(entry.text);
		else groups.push({automation: entry.automation, lines: [entry.text]});
	}

	// Said in the message, as the partner's instructions have no room for it.
	const several = new Set(entries.map(entry => entry.automation)).size > 1;
	const droppedNote =
		dropped > 0
			? [
					`[dropped ${dropped} earlier automation message${dropped === 1 ? '' : 's'}]`,
				]
			: [];
	const body = [
		`This is from your automation${several ? 's' : ''}:`,
		...droppedNote,
		...groups.map(
			({automation, lines}) => `[from ${automation}] ${lines.join('\n')}`,
		),
	].join('\n\n');
	return /@\S*$/.test(body) ? `${body}\n\n${AFTER_MENTION}` : body;
}

export class AutomationDelivery {
	private readonly queues = new Map<string, Queue>();

	constructor(private readonly deps: AutomationDeliveryDeps) {}

	enqueue({partner, automation, text}: AutomationOutput): void {
		const now = this.deps.now();
		let queue = this.queues.get(partner);
		if (!queue) {
			queue = {
				entries: [],
				bytes: 0,
				since: now,
				waitingSince: now,
				dropped: 0,
				unsent: null,
				lastDetail: null,
				raised: null,
				startedAt: Number.NEGATIVE_INFINITY,
				startWait: START_WAIT.initialMs,
			};
			this.queues.set(partner, queue);
		}

		if (queue.entries.length === 0) {
			queue.since = now;
			queue.waitingSince = now;
		}

		queue.entries.push({automation, text});
		queue.bytes += Buffer.byteLength(text);
		this.capQueue(partner, queue);
	}

	/** Drops the queues of partners no longer configured. */
	forgetRemoved(): void {
		for (const [partner, queue] of this.queues) {
			if (this.deps.partnerKind(partner) !== null) continue;
			this.setRaised(queue, null);
			this.queues.delete(partner);
		}
	}

	async pass(): Promise<void> {
		for (const [partner, queue] of this.queues)
			if (queue.entries.length > 0) await this.tryDeliver(partner, queue);
	}

	private setRaised(queue: Queue, line: string | null): void {
		if (queue.raised === line) return;
		if (queue.raised) this.deps.dismiss(queue.raised);
		queue.raised = line;
		if (line) this.deps.raise(line);
	}

	private record(
		queue: Queue,
		entry: {key: string; sent: string; detail: string; via: string},
	): void {
		// A draft can hold a queue for hours; one line per outcome.
		if (entry.detail === queue.lastDetail) return;
		queue.lastDetail = entry.detail;
		this.deps.log(entry);
	}

	private capQueue(partner: string, queue: Queue): void {
		while (queue.bytes > MAX_QUEUED_BYTES && queue.entries.length > 1) {
			const oldest = queue.entries.shift()!;
			queue.bytes -= Buffer.byteLength(oldest.text);
			queue.dropped++;
		}

		if (queue.dropped > 0)
			this.setRaised(
				queue,
				`${partner}: automation output dropped, its queue is full`,
			);
	}

	/** Takes what is queued out, as scripts go on printing while it is sent. */
	private take(queue: Queue): Batch {
		const {entries, bytes, dropped, since, waitingSince} = queue;
		queue.entries = [];
		queue.bytes = 0;
		queue.dropped = 0;
		return {entries, bytes, dropped, since, waitingSince};
	}

	private putBack(partner: string, queue: Queue, batch: Batch): void {
		// Its partner was removed while the body was being sent.
		if (this.queues.get(partner) !== queue) return;
		queue.entries.unshift(...batch.entries);
		queue.bytes += batch.bytes;
		queue.dropped += batch.dropped;
		queue.since = batch.since;
		queue.waitingSince = batch.waitingSince;
		this.capQueue(partner, queue);
	}

	private handedOver(queue: Queue): void {
		queue.unsent = null;
		queue.lastDetail = null;
		if (queue.dropped === 0) this.setRaised(queue, null);
	}

	/**
	 * Waits longer each time a partner needs starting again soon after the
	 * last time, whatever it did in between: one that keeps failing can read
	 * idle, or even take a message, before it exits.
	 */
	private startIfDue(partner: string, queue: Queue, why: StartReason): void {
		const now = this.deps.now();
		const since = now - queue.startedAt;
		if (since < queue.startWait) return;
		queue.startWait =
			since < 2 * queue.startWait
				? Math.min(2 * queue.startWait, START_WAIT.maxMs)
				: START_WAIT.initialMs;
		queue.startedAt = now;
		this.deps.requestStart(partner, why);
	}

	private async tryDeliver(partner: string, queue: Queue): Promise<void> {
		const now = this.deps.now();
		if (now - queue.since < COALESCE_MS) return;
		const kind = this.deps.partnerKind(partner);
		if (kind === null) return;
		const read = await this.deps.readState(partner);
		if (this.queues.get(partner) !== queue) return;
		const report = read.kind === 'unavailable' ? null : read.report;
		if (report?.state === 'working') queue.waitingSince = now;
		if (queue.dropped === 0 && now - queue.waitingSince >= STUCK_MS)
			this.setRaised(
				queue,
				`${partner} hasn't taken its automation output for ${STUCK_MS / 60_000} minutes`,
			);
		if (!report) return;

		if (kind === 'launched' && report.state === 'no_session')
			this.startIfDue(partner, queue, 'no-session');
		if (kind === 'launched' && report.state === 'exited')
			this.startIfDue(partner, queue, 'exited');

		// A pane that is still starting reads idle with no input box drawn, and
		// a paste there would go to whatever runs in it.
		const own = deliverable(report, queue.unsent);
		const typing = own && (own.force || report.composer === '') ? own : null;
		const senders = [...new Set(queue.entries.map(entry => entry.automation))];
		const channel =
			report.state === 'idle' || report.state === 'draft'
				? await this.deps.channel(partner, senders.join(','))
				: null;
		if (!channel && !typing) return;

		const batch = this.take(queue);
		const body = formatAutomationBody(batch.entries, batch.dropped);
		const outcome = await deliverSpaceMessage(report, body, {
			channel,
			send: async text =>
				typing
					? this.deps.send(partner, text, typing)
					: report.state === 'draft'
						? 'draft'
						: 'busy',
		});
		switch (outcome.kind) {
			case 'delivered': {
				this.record(queue, {
					key: partner,
					sent: body,
					detail: 'delivered',
					via: outcome.channel,
				});
				this.handedOver(queue);
				return;
			}

			case 'sent': {
				this.record(queue, {
					key: partner,
					sent: body,
					detail: 'sent',
					via: 'input',
				});
				this.handedOver(queue);
				return;
			}

			case 'channel-failed': {
				// It may have arrived, so it is never sent again.
				this.record(queue, {
					key: partner,
					sent: body,
					detail: `dropped: ${outcome.channel} failed: ${outcome.detail}`,
					via: outcome.channel,
				});
				this.handedOver(queue);
				return;
			}

			case 'refused': {
				this.putBack(partner, queue, batch);
				// What may now sit in the input box is ours to type over next time.
				if (
					outcome.reason === 'unsubmitted' ||
					outcome.reason === 'unconfirmed' ||
					outcome.reason === 'failed'
				)
					queue.unsent = body;
				this.record(queue, {
					key: partner,
					sent: body,
					detail: outcome.reason,
					via: 'input',
				});
			}
		}
	}
}
