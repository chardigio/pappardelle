// Watching many spaces at once for a supervising agent. Each answer carries a
// cursor of the states it saw, and the next call reports anything that differs
// from it, so a change made while the supervisor was answering another space
// is still reported on its next call.

import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import {
	AGENT_STATES,
	BLOCKED,
	isEndedAgentState,
	type AgentState,
	type AgentStateReport,
} from './agent-state.ts';

/**
 * What each space showed: its state, and for a prompt, question or dialog a
 * short fingerprint of it, so a new prompt after an answered one counts as a
 * change though the state is the same. Two identical prompts in a row still
 * look the same.
 */
export type WatchCursor = Record<string, string>;

/** A state, or `blocked` for any state that waits on a person. */
export type WatchTarget = AgentState | 'blocked';

export const WATCH_TARGETS: readonly WatchTarget[] = [
	...AGENT_STATES,
	'blocked',
];

export function encodeCursor(cursor: WatchCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

export function decodeCursor(text: string): WatchCursor | null {
	let value: unknown;
	try {
		const bytes = Buffer.from(text, 'base64url');
		// Buffer skips characters it can't read rather than failing.
		if (bytes.toString('base64url') !== text) return null;
		value = JSON.parse(bytes.toString('utf8'));
	} catch {
		return null;
	}

	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return null;
	const entries = Object.entries(value);
	return entries.every(
		([, seen]) => typeof seen === 'string' && stateOf(seen) !== null,
	)
		? (Object.fromEntries(entries) as WatchCursor)
		: null;
}

/** The state part of a cursor entry. */
export function stateOf(seen: string): AgentState | null {
	const state = seen.split(':')[0];
	return (AGENT_STATES as readonly string[]).includes(state ?? '')
		? (state as AgentState)
		: null;
}

function shortHash(value: unknown): string {
	return createHash('sha256')
		.update(JSON.stringify(value))
		.digest('hex')
		.slice(0, 8);
}

/** The deferred-schedules fingerprint segment of a cursor entry, if present. */
function deferredOf(seen: string | undefined): string {
	return seen?.split(':')[2] ?? '';
}

function seenAs(report: AgentStateReport): string {
	const prompt = [
		report.permission
			? [
					report.permission.kind ?? null,
					report.permission.tool,
					report.permission.planPath ?? null,
					report.permission.command,
					...report.permission.options.map(option => [
						option.number,
						option.label,
					]),
				]
			: null,
		report.question
			? [
					report.question.question,
					...report.question.tabs,
					...report.question.options.map(option => option.label),
				]
			: null,
		report.codexDialog?.title ?? null,
		report.agyDialog ?? null,
	].filter(part => part !== null);
	const promptHash = prompt.length > 0 ? shortHash(prompt) : '';
	const deferredHash = report.deferredSchedules?.length
		? `d${shortHash(report.deferredSchedules.map(job => [job.id, job.reason]))}`
		: '';
	if (!promptHash && !deferredHash) return report.state;
	if (!deferredHash) return `${report.state}:${promptHash}`;
	return `${report.state}:${promptHash}:${deferredHash}`;
}

export function targetStates(
	until: readonly WatchTarget[],
): ReadonlySet<AgentState> | null {
	if (until.length === 0) return null;
	return new Set(
		until.flatMap(target => (target === 'blocked' ? BLOCKED : [target])),
	);
}

export function snapshot(reports: readonly AgentStateReport[]): WatchCursor {
	return Object.fromEntries(
		reports.map(report => [report.key, seenAs(report)]),
	);
}

/**
 * The spaces to report: each one that shows something other than `baseline`
 * and, when there are targets, is in one of them. A space with no session or
 * an exited agent is always news, so a mistyped key or crashed agent doesn't
 * wait out the timeout.
 */
export function changesSince(
	baseline: WatchCursor,
	reports: readonly AgentStateReport[],
	targets: ReadonlySet<AgentState> | null,
): AgentStateReport[] {
	return reports.filter(report => {
		const seen = seenAs(report);
		const previous = baseline[report.key];
		return (
			seen !== previous &&
			(targets === null ||
				targets.has(report.state) ||
				(Boolean(report.deferredSchedules?.length) &&
					deferredOf(seen) !== deferredOf(previous)) ||
				isEndedAgentState(report.state))
		);
	});
}
