// OSC 7577 program resume under Rex. Rex is the terminal of every block: it
// gives each block's first process its token, checks the reports, and keeps
// the record it would resume. Pappardelle keeps that record as the pane's own
// resume record, and restores it when it starts the pane again. A Rex server
// that restarts brings each block back running a shell, unless a trust rule
// in its config lets it run the record itself.

import path from 'node:path';
import type {ResumePane, ResumeRecord} from '../program-resume.ts';
import type {ResumePanes} from '../resume-panes.ts';
import {
	blockCreatedAtMs,
	rexLockDir,
	type ParsedBlockLabel,
	type RexPlace,
} from './blocks.ts';
import {isRealRexClient, rexArray, type RexClient} from './client.ts';
import {succeeded, type RexResult} from './failure.ts';
import {withFileLock} from './file-lock.ts';

/** When the Rex server started: a block made before it was restored by it. */
export async function serverStartedAtMs(
	client: RexClient,
): Promise<RexResult<number>> {
	const status = await client.call<{started_at?: string}>('server.status');
	if (!status.ok) return status;
	const started = Date.parse(status.value.started_at ?? '');
	if (Number.isNaN(started))
		return {
			ok: false,
			failure: {
				kind: 'other',
				transport: null,
				call: 'server.status',
				message: 'server.status returned no started_at',
				hint: null,
			},
		};
	return succeeded(started);
}

export function restoredByServer(
	blockId: string,
	serverStartedAt: number,
): boolean {
	const created = blockCreatedAtMs(blockId);
	return created !== null && created < serverStartedAt;
}

export function resumePaneOf(
	parsed: Extract<ParsedBlockLabel, {kind: 'agent' | 'companion' | 'split'}>,
): ResumePane {
	switch (parsed.kind) {
		case 'agent': {
			return {kind: 'agent'};
		}

		case 'companion': {
			return {kind: 'main'};
		}

		case 'split': {
			return {kind: 'split', name: parsed.name};
		}
	}
}

type RexResumeRecord = {
	owner?: {pid?: number} | null;
	cwd?: string;
	reported_at?: string;
	chosen?: boolean;
	command?: string[];
};

/**
 * The record Rex would resume, as the pane's resume record. Rex checked the
 * report's owner, so it is this user's, and the pane's only record.
 */
export function recordsOf(
	rexRecords: readonly RexResumeRecord[],
	uid: number,
): ResumeRecord[] {
	const chosen = rexRecords.find(record => record.chosen);
	const pid = chosen?.owner?.pid;
	const time = Date.parse(chosen?.reported_at ?? '');
	if (!chosen?.command?.length || pid === undefined || Number.isNaN(time))
		return [];
	return [
		{
			pid,
			started: '',
			uid,
			depth: 0,
			time: Math.floor(time / 1000),
			argv: chosen.command,
			...(chosen.cwd ? {cwd: chosen.cwd} : {}),
			cwdSource: 'report',
		},
	];
}

/** Keep what Rex would resume for the pane `blockId` runs. */
export async function syncBlockRecords(
	resume: ResumePanes,
	key: string,
	pane: ResumePane,
	sessionId: string,
	blockId: string,
	client: RexClient,
): Promise<void> {
	const uid = process.getuid?.();
	if (uid === undefined) return;
	const listed = await client.call<{records?: RexResumeRecord[]}>(
		'com.superlogical.terminal.program_resume_records',
		{block_id: blockId, args: {}},
		{sessionId},
	);
	if (!listed.ok) return;
	await resume.keepRecords(
		key,
		pane,
		blockId,
		recordsOf(rexArray<RexResumeRecord>(listed.value.records), uid),
	);
}

/**
 * One launcher of a space's pane at a time, across processes, so two of
 * them never both start it and restore its record twice.
 */
export async function withPaneLock<T>(
	place: RexPlace,
	client: RexClient,
	repo: string,
	key: string,
	pane: ResumePane,
	run: () => Promise<T>,
): Promise<T> {
	if (!isRealRexClient(client)) return run();
	const safe = (value: string) => value.replaceAll(/[^\w.-]/g, '_');
	const id = pane.kind === 'split' ? `split-${pane.name}` : pane.kind;
	return withFileLock(
		path.join(
			rexLockDir(place),
			`rex-pane-${safe(repo)}-${safe(key)}-${safe(id)}`,
		),
		run,
	);
}
