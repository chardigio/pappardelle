// Wake-ups for a supervised space: a message at a set time, `continue` once a
// Codex usage limit resets, or a job that keeps an agent working by nudging it
// when it sits idle. An OS user timer runs `pappardelle schedule fire ID` for
// each job.

import type {SendResultName} from './agent-send.ts';
import {
	isEndedAgentState,
	type AgentStateRead,
	type AgentStateReport,
} from './agent-state.ts';

type OneShot = {
	id: string;
	key: string;
	at: string;
	message: string;
	/**
	 * Counts the timers this job has had. A job that has to try again, or
	 * whose limit moved later, keeps its id but needs a new timer, and the
	 * running timer's unit still holds the old name.
	 */
	arm: number;
	/** Last send refusal that deferred this job, and how many times it deferred. */
	deferReason?: SendOutcome;
	deferCount?: number;
};

export type Job =
	| ({kind: 'at'} & OneShot)
	| ({kind: 'after_limit'} & OneShot)
	| {
			kind: 'keep_going';
			id: string;
			key: string;
			everySeconds: number;
			nudge: string;
			until: string | null;
			idleChecks: number;
	  };

export type TimerWhen = {at: Date} | {everySeconds: number};

export type FireResult =
	| 'sent'
	| 'waiting'
	| 'retrying'
	| 'skipped_working'
	| 'skipped_draft'
	/** The message is in the agent's input box but did not submit. */
	| 'unsubmitted'
	/** The message was pasted but not seen in the agent's input box. */
	| 'unconfirmed'
	| 'exited'
	| 'no_session'
	/** The runtime could not be reached; a one-shot tries again later. */
	| 'unavailable'
	| 'expired';

export type SendOutcome = SendResultName;

// Codex can refuse a message sent the second its limit resets.
export const RESET_MARGIN_MS = 60_000;
// How soon a one-shot whose send was refused, say over a draft, tries again.
export const RETRY_MS = 5 * 60_000;
// The idle check after which keep_going nudges, as 3wf.sh did: one idle
// check can catch an agent between two turns.
const IDLE_CHECKS_BEFORE_NUDGE = 2;

/** One repo's scheduled jobs, and the message queued for each space's next send. */
export interface ScheduleDao {
	save(job: Job): Promise<void>;
	load(id: string): Job | null;
	list(): Job[];
	delete(id: string): Promise<void>;
	/** Replace the text a space's next scheduled send carries. */
	queue(key: string, text: string): Promise<void>;
	queued(key: string): string | null;
	clearQueued(key: string): Promise<void>;
}

export function newJobId(): string {
	return crypto.randomUUID().slice(0, 8);
}

const DURATION = /^(\d+)([smh])$/;

export function parseDuration(text: string): number | null {
	const match = DURATION.exec(text.trim());
	if (!match) return null;
	return Number(match[1]) * {s: 1, m: 60, h: 3600}[match[2] as 's' | 'm' | 'h'];
}

/** An ISO time, or `HH:MM` meaning its next occurrence. */
export function parseWhen(text: string, now: Date): Date | null {
	const clock = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
	if (clock) {
		if (Number(clock[1]) > 23 || Number(clock[2]) > 59) return null;
		const at = new Date(now);
		at.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
		if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
		return at;
	}

	const at = new Date(text);
	return Number.isNaN(at.getTime()) ? null : at;
}

/** When `continue` can go: the limit's reset plus a margin. */
export function limitLiftsAt(report: AgentStateReport): Date | null {
	const reset = report.usageLimit?.resetAt;
	return reset ? new Date(reset.getTime() + RESET_MARGIN_MS) : null;
}

export type FireDeps = {
	store: ScheduleDao;
	now: Date;
	readState: (key: string) => Promise<AgentStateRead>;
	send: (key: string, text: string) => Promise<SendOutcome>;
	/**
	 * Escape on a dismissable dialog (Codex's model-switch offer or agy's
	 * Models & Quota panel) before sending a scheduled wake-up.
	 */
	dismissDialog: (key: string, report: AgentStateReport) => Promise<void>;
	createTimer: (job: Job) => Promise<void>;
	/** Removes the job's timer once the job is done. */
	removeTimer: (job: Job) => Promise<void>;
};

/** Dialogs that a scheduled wake-up can safely close with Escape before sending. */
export function isDismissableDialog(report: AgentStateReport): boolean {
	return (
		report.codexDialog?.kind === 'model_switch' ||
		report.agyDialog === 'quota_panel'
	);
}

/** Whether the text went into the agent, submitted or not, as far as is known. */
function wentIn(
	outcome: SendOutcome,
): outcome is 'sent' | 'unsubmitted' | 'unconfirmed' {
	return (
		outcome === 'sent' || outcome === 'unsubmitted' || outcome === 'unconfirmed'
	);
}

async function sendNext(
	job: Job,
	text: string,
	report: AgentStateReport,
	deps: FireDeps,
): Promise<SendOutcome> {
	if (isDismissableDialog(report)) {
		await deps.dismissDialog(job.key, report);
	}

	const queued = deps.store.queued(job.key);
	const outcome = await deps.send(job.key, queued ?? text);
	// Only once it went in, so a refused send keeps it for the next try.
	if (wentIn(outcome) && queued !== null) {
		await deps.store.clearQueued(job.key);
	}

	return outcome;
}

async function finish(job: Job, deps: FireDeps): Promise<void> {
	await deps.store.delete(job.id);
	await deps.removeTimer(job);
}

async function rearm(
	job: Extract<Job, {kind: 'at' | 'after_limit'}>,
	at: Date,
	deps: FireDeps,
	deferReason?: SendOutcome,
): Promise<void> {
	const {deferReason: _prevReason, deferCount: prevCount, ...base} = job;
	const next: Extract<Job, {kind: 'at' | 'after_limit'}> = {
		...base,
		at: at.toISOString(),
		arm: job.arm + 1,
		...(deferReason ? {deferReason, deferCount: (prevCount ?? 0) + 1} : {}),
	};
	await deps.store.save(next);
	await deps.createTimer(next);
	await deps.removeTimer(job);
}

/** The state under a dismissable dialog that a wake-up closes before sending. */
function underDismissableDialog(
	report: AgentStateReport,
): AgentStateReport['state'] {
	if (!isDismissableDialog(report)) return report.state;
	if (report.usageLimit) return 'usage_limit';
	return report.status?.status === 'working' ? 'working' : 'idle';
}

async function fireOneShot(
	job: Extract<Job, {kind: 'at' | 'after_limit'}>,
	deps: FireDeps,
): Promise<FireResult> {
	const {now} = deps;
	const read = await deps.readState(job.key);
	if (read.kind === 'unavailable') {
		await rearm(job, new Date(now.getTime() + RETRY_MS), deps);
		return 'unavailable';
	}

	const {report} = read;
	if (isEndedAgentState(report.state)) {
		await finish(job, deps);
		return report.state;
	}

	if (job.kind === 'after_limit') {
		const lifts = limitLiftsAt(report);
		if (lifts && lifts > now) {
			await rearm(job, lifts, deps);
			return 'waiting';
		}
	}

	// Codex keeps the limit message on screen after the reset until
	// something is sent, so a passed reset sends even though it's showing.
	const outcome = await sendNext(job, job.message, report, deps);
	// Text left in the agent's box is not sent again: a retry would find its own
	// text there as a draft, or deliver it twice once a person submits it.
	if (wentIn(outcome)) {
		await finish(job, deps);
		return outcome;
	}

	if (outcome === 'no-session') {
		await finish(job, deps);
		return 'no_session';
	}

	if (outcome === 'exited') {
		await finish(job, deps);
		return 'exited';
	}

	await rearm(job, new Date(now.getTime() + RETRY_MS), deps, outcome);
	return 'retrying';
}

function nudgeResult(outcome: SendOutcome): FireResult {
	if (wentIn(outcome) || outcome === 'unavailable') return outcome;
	return outcome === 'draft' ? 'skipped_draft' : 'waiting';
}

export async function fireJob(job: Job, deps: FireDeps): Promise<FireResult> {
	if (job.kind !== 'keep_going') return fireOneShot(job, deps);
	const {now} = deps;
	if (job.until && new Date(job.until) <= now) {
		await finish(job, deps);
		return 'expired';
	}

	const read = await deps.readState(job.key);
	if (read.kind === 'unavailable') return 'unavailable';
	const {report} = read;
	const save = async (idleChecks: number) =>
		deps.store.save({...job, idleChecks});
	switch (underDismissableDialog(report)) {
		case 'working': {
			await save(0);
			return 'skipped_working';
		}

		case 'draft': {
			return 'skipped_draft';
		}

		case 'usage_limit': {
			const lifts = limitLiftsAt(report);
			if (!lifts || lifts > now) return 'waiting';
			await save(0);
			return nudgeResult(await sendNext(job, 'continue', report, deps));
		}

		case 'idle': {
			const idleChecks = job.idleChecks + 1;
			if (idleChecks < IDLE_CHECKS_BEFORE_NUDGE) {
				await save(idleChecks);
				return 'waiting';
			}

			await save(0);
			return nudgeResult(await sendNext(job, job.nudge, report, deps));
		}

		case 'permission':
		case 'question':
		case 'auth':
		case 'dialog':
		case 'exited':
		case 'no_session': {
			// The supervising agent's to answer.
			await save(0);
			return 'waiting';
		}
	}
}

// A job whose time passed while its timer was gone fires this soon after.
const LATE_FIRE_MS = 60_000;

/**
 * Gives every saved job without a timer a new one: systemd's transient timers
 * don't survive a reboot, while the saved jobs do. Returns the jobs re-armed.
 */
export async function rearmMissingTimers(
	store: ScheduleDao,
	timers: {
		exists(job: Job): Promise<boolean>;
		create(job: Job, when: TimerWhen): Promise<void>;
	},
	now: Date,
): Promise<Job[]> {
	const rearmed: Job[] = [];
	for (const job of store.list()) {
		if (await timers.exists(job)) continue;
		let next = job;
		if (job.kind !== 'keep_going') {
			const soonest = now.getTime() + LATE_FIRE_MS;
			const at = Math.max(new Date(job.at).getTime(), soonest);
			next = {...job, at: new Date(at).toISOString(), arm: job.arm + 1};
			await store.save(next);
		}

		await timers.create(next, timerWhen(next));
		rearmed.push(next);
	}

	return rearmed;
}

export function timerWhen(job: Job): TimerWhen {
	return job.kind === 'keep_going'
		? {everySeconds: job.everySeconds}
		: {at: new Date(job.at)};
}
