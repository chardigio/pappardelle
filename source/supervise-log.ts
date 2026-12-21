// Every keystroke one agent sends into another space's agent, and every wake-up
// it schedules there, is recorded here, so the user can see afterwards who
// approved what and why.

import {appendFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
import type {StructuredFrom} from './pending-prompt.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {Caller} from './station.ts';
import {DEFAULT_REPO_STATE_ROOT} from './tui-marker.ts';

export type SuperviseAction =
	| 'send'
	| 'message'
	| 'watch'
	| 'answer'
	| 'queue'
	| 'relay'
	| 'reparent'
	| 'schedule'
	| 'unschedule'
	| 'fire';

export type ActionEntry = {
	action: SuperviseAction;
	/** The target space. */
	key: string;
	/** What was typed or pressed, or the scheduled message. */
	sent?: string;
	/** The tool of the permission prompt that was answered. */
	tool?: string;
	/** What that prompt's call runs, or the files it reads or writes. */
	command?: string;
	verdict?: string;
	detail?: string;
	/** The agent's own channel an answer went through instead of keys. */
	through?: StructuredFrom;
};

/** A prompt declined for the chef, and the message the agent was sent. */
export type HoldEntry = {
	action: 'hold';
	key: string;
	hold: string;
	tool: string;
	command: string;
	reason: string;
	sent: string;
	/** How the message went: sent, or why it didn't. */
	detail: string;
};

/** The chef's decision on a hold, or the retry an approved hold let through. */
export type HoldChangeEntry = {
	action: 'hold_approve' | 'hold_dismiss' | 'hold_use';
	key: string;
	hold: string;
	command: string;
};

export type SuperviseEntry = ActionEntry | HoldEntry | HoldChangeEntry;

/**
 * Who is acting, from the session's environment. The main space's session
 * has no PAPPARDELLE_SPACE, since its checkout changes branch, but every
 * space's session carries PAPPARDELLE_REPO.
 */
export function callerFromEnv(env: NodeJS.ProcessEnv): Caller {
	if (env['PAPPARDELLE_SPACE'])
		return {kind: 'space', key: env['PAPPARDELLE_SPACE']};
	return env['PAPPARDELLE_REPO']
		? {kind: 'space', key: MAIN_WORKTREE_KEY}
		: {kind: 'user'};
}

/** How a log line names a caller: its space, `timer:{id}`, or `user`. */
export function callerLabel(caller: Caller): string {
	switch (caller.kind) {
		case 'user': {
			return 'user';
		}

		case 'timer': {
			return `timer:${caller.id}`;
		}

		case 'space': {
			return caller.key;
		}
	}
}

export function superviseLogPath(
	repo: string,
	root = DEFAULT_REPO_STATE_ROOT,
): string {
	return path.join(root, repo, 'supervise.jsonl');
}

export async function recordSupervision(
	repo: string,
	/** A caller's label, or the Pappardelle process that acted for no caller. */
	caller: string,
	entry: SuperviseEntry,
	now: Date,
	root = DEFAULT_REPO_STATE_ROOT,
): Promise<void> {
	const file = superviseLogPath(repo, root);
	await mkdir(path.dirname(file), {recursive: true});
	await appendFile(
		file,
		JSON.stringify({time: now.toISOString(), caller, ...entry}) + '\n',
	);
}
