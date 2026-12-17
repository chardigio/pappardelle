// OSC 7577 program resume under Rex. Rex is the terminal of every block: it
// gives each block's first process its token, checks the reports, and keeps
// the record it would resume. Pappardelle keeps that record as the pane's own
// resume record, and restores it when it starts the pane again. A Rex server
// that restarts brings each block back running a shell, unless a trust rule
// in its config lets it run the record itself.

import path from 'node:path';
import type {ResumePane, ResumeRecord} from '../program-resume.ts';
import type {ResumePanes} from '../resume-panes.ts';
import type {
	Failed,
	PreparedLaunch,
	SpaceRef,
	Unavailable,
} from '../backend-port.ts';
import {describeLockNotTaken, withFileLock} from '../file-lock.ts';
import {resumePaneId} from '../program-resume.ts';
import type {SplitLaunch} from '../resume-records-sqlite.ts';
import {
	blockCreatedAtMs,
	closeBlock,
	createDetachedBlock,
	rexLockDir,
	type ParsedBlockLabel,
	type RexPlace,
	type RexProcessResult,
} from './blocks.ts';
import {
	isRealRexClient,
	REX_LOCK_TIMEOUT_MS,
	rexArray,
	type RexClient,
} from './client.ts';
import {outcomeOf, succeeded, type RexResult} from './failure.ts';
import {setBlockMeta, type RexBlockMeta} from './block-meta.ts';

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

/**
 * A block the server restored that only runs the user's shell, or no longer
 * runs anything: its pane is started again from Pappardelle's copy.
 */
export function isRestoredShell(proc: RexProcessResult): boolean {
	return proc.last_exit !== null || proc.foreground?.pid === proc.child?.pid;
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
 * them never both start it and restore its record twice. Without the lock
 * nothing is started.
 */
export async function withPaneLock<T>(
	place: RexPlace,
	client: RexClient,
	repo: string,
	key: string,
	pane: ResumePane,
	run: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T | Failed> {
	if (!isRealRexClient(client)) return run();
	const safe = (value: string) => value.replaceAll(/[^\w.-]/g, '_');
	const paneId = resumePaneId(pane);
	const locked = await withFileLock(
		path.join(
			rexLockDir(place),
			`rex-pane-${safe(repo)}-${safe(key)}-${safe(paneId)}`,
		),
		run,
		{timeoutMs: REX_LOCK_TIMEOUT_MS, signal},
	);
	return locked.kind === 'acquired'
		? locked.value
		: {
				kind: 'failed',
				reason: `Cannot start ${key}'s ${paneId} pane: ${describeLockNotTaken(locked)}`,
			};
}

/**
 * Start a resumable pane's block with the token Rex gives it, restoring the
 * pane's record when `restore`, and keep what its program reported before
 * the launch was committed, which found no launch to land on. The block's
 * metadata comes first, so the mirror takes every report after that read.
 */
export async function createResumableBlock(
	client: RexClient,
	resume: ResumePanes | undefined,
	target: {
		space: SpaceRef;
		pane: ResumePane;
		sessionId: string;
		place: RexPlace;
	},
	block: {
		label: string;
		meta: RexBlockMeta;
		launch: PreparedLaunch;
		wrapperPrefix?: readonly string[];
		restore: boolean;
		split?: SplitLaunch;
	},
): Promise<{kind: 'created'; blockId: string} | Failed | Unavailable> {
	const {space, pane, sessionId} = target;
	const restore = await resume?.prepareRestore(
		space,
		pane,
		block.launch.cwd,
		block.restore,
	);
	const created = await createDetachedBlock(
		sessionId,
		{
			label: block.label,
			launch: block.launch,
			wrapperPrefix: block.wrapperPrefix,
			files: {restoreFile: restore?.restoreFile, terminalToken: true},
		},
		client,
	);
	if (!created.ok) {
		await resume?.finishRestore(space, restore, undefined, block.split);
		return outcomeOf(created.failure);
	}

	const blockId = created.value;
	const recorded = await setBlockMeta(
		target.place,
		client,
		blockId,
		block.meta,
	);
	if (recorded.kind === 'not-written') {
		// Unowned, the block would be passed over and the pane started again.
		// A block that may still run the restored record uses it up; one that is
		// gone leaves it for the next launch.
		const closed = await closeBlock(sessionId, blockId, client);
		const named = `${space.key}'s new ${pane.kind === 'split' ? pane.name : pane.kind} pane block`;
		await resume?.finishRestore(
			space,
			restore,
			closed.kind === 'killed' ? undefined : blockId,
			block.split,
		);
		return {
			kind: 'failed',
			reason:
				closed.kind === 'killed'
					? `Closed ${named}: ${recorded.reason}`
					: `Could not close ${named} ${blockId}, which runs unrecorded (${closed.reason}): ${recorded.reason}`,
		};
	}

	await resume?.finishRestore(space, restore, blockId, block.split);
	if (resume)
		await syncBlockRecords(resume, space.key, pane, sessionId, blockId, client);
	return {kind: 'created', blockId};
}
