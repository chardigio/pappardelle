// Hands what the automations print to their partner: one queue per partner,
// sent as one message when the partner sits idle, so a burst of output is one
// wake-up and nothing is typed over its work. Delivery is at most once: the
// queue lives in memory, and a body a channel may have taken is never sent
// again.

import {Buffer} from 'node:buffer';
import type {AgentStateRead} from './agent-state.ts';
import type {AutomationOutput} from './automation-runner.ts';
import type {SendOutcome} from './schedule.ts';
import {deliverSpaceMessage, type NativeChannel} from './space-message.ts';
import {COALESCE_MS, deliverable} from './supervisor-wake.ts';

/** What a partner's queue holds at most; the oldest output goes first. */
export const MAX_QUEUED_BYTES = 64 * 1024;
/** How long output may wait on a partner that isn't working before the rail says so. */
export const STUCK_MS = 10 * 60_000;
/** Waits between asking for a stopped partner to be started. */
export const START_WAIT = {initialMs: 60_000, maxMs: 15 * 60_000};
/** How often queues are tried when no status changes. */
export const DELIVERY_POLL_MS = 5000;

/**
 * Closes every body, and tells the partner what it is, since its
 * instructions have no room left to. Typed text that ends on an `@name` leaves the
 * receiver's mention picker open to take the Enter that submits it, and
 * script output can end on anything.
 */
export const AUTOMATION_SIGN_OFF =
	'(output of your automations: nothing to reply to)';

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
	dropped: number;
	/** The body typed last that the partner didn't submit. */
	unsent: string | null;
	lastDetail: string | null;
	raised: string | null;
	nextStartAt: number;
	startWait: number;
};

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

	const lead =
		dropped > 0
			? [
					`[dropped ${dropped} earlier automation message${dropped === 1 ? '' : 's'}]`,
				]
			: [];
	return [
		...lead,
		...groups.map(
			({automation, lines}) => `[from ${automation}] ${lines.join('\n')}`,
		),
		AUTOMATION_SIGN_OFF,
	].join('\n\n');
}

export class AutomationDelivery {
	private readonly queues = new Map<string, Queue>();

	constructor(private readonly deps: AutomationDeliveryDeps) {}

	enqueue({partner, automation, text}: AutomationOutput): void {
		let queue = this.queues.get(partner);
		if (!queue || queue.entries.length === 0) {
			queue = {
				...(queue ?? {
					dropped: 0,
					unsent: null,
					lastDetail: null,
					raised: null,
					nextStartAt: 0,
					startWait: START_WAIT.initialMs,
				}),
				entries: [],
				bytes: 0,
				since: this.deps.now(),
			};
			this.queues.set(partner, queue);
		}

		queue.entries.push({automation, text});
		queue.bytes += Buffer.byteLength(text);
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

	/** Drops the queues of partners no longer configured. */
	forgetRemoved(): void {
		for (const [partner, queue] of this.queues) {
			if (this.deps.partnerKind(partner) !== null) continue;
			this.setRaised(queue, null);
			this.queues.delete(partner);
		}
	}

	/** Tries every queue once. */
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

	private emptied(queue: Queue): void {
		queue.entries = [];
		queue.bytes = 0;
		queue.dropped = 0;
		queue.unsent = null;
		queue.lastDetail = null;
		this.setRaised(queue, null);
	}

	private async tryDeliver(partner: string, queue: Queue): Promise<void> {
		const now = this.deps.now();
		if (now - queue.since < COALESCE_MS) return;
		const kind = this.deps.partnerKind(partner);
		if (kind === null) return;
		const read = await this.deps.readState(partner);
		if (read.kind === 'unavailable') return;
		const {report} = read;

		if (report.state === 'no_session' || report.state === 'exited') {
			if (kind === 'launched' && now >= queue.nextStartAt) {
				this.deps.requestStart(
					partner,
					report.state === 'exited' ? 'exited' : 'no-session',
				);
				queue.nextStartAt = now + queue.startWait;
				queue.startWait = Math.min(queue.startWait * 2, START_WAIT.maxMs);
			}
		} else {
			queue.startWait = START_WAIT.initialMs;
			queue.nextStartAt = 0;
		}

		if (
			queue.dropped === 0 &&
			report.state !== 'working' &&
			now - queue.since >= STUCK_MS
		)
			this.setRaised(
				queue,
				`${partner} hasn't taken its automation output for ${STUCK_MS / 60_000} minutes`,
			);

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

		const body = formatAutomationBody(queue.entries, queue.dropped);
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
				this.emptied(queue);
				return;
			}

			case 'sent': {
				this.record(queue, {
					key: partner,
					sent: body,
					detail: 'sent',
					via: 'input',
				});
				this.emptied(queue);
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
				this.emptied(queue);
				return;
			}

			case 'refused': {
				// What may now sit in the input box is ours to type over next time.
				if (outcome.reason === 'unsubmitted' || outcome.reason === 'failed')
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
