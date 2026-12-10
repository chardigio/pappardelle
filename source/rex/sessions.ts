// A space's agent and companion as Rex terminal blocks.
//
// Each space's agent and companion run as detached blocks inside the repo's
// Rex session, started with `launchArgv` via `createDetachedBlock`. They keep
// running whether placed in the rail's window or detached.

import {reportHeldBack} from '../agent-launch.ts';
import type {ResumePane} from '../program-resume.ts';
import type {ResumePanes} from '../resume-panes.ts';
import type {
	EnsureOutcome,
	KillOutcome,
	MaintenanceOutcome,
	SpaceRef,
	StartPolicy,
	Unavailable,
} from '../backend-port.ts';
import {createLogger} from '../logger.ts';
import {internalEntryCommand} from '../runtime.ts';
import {MAIN_WORKTREE_KEY} from '../space-utils.ts';
import {
	deleteBlockMeta,
	pruneRepoBlockMeta,
	readBlockMetaMap,
	markRestoredSpace,
	resolveBlockMeta,
	setBlockMeta,
} from './block-meta.ts';
import {
	blockOwnsRepo,
	closeBlock,
	invalidateRepoSession,
	listBlocks,
	readBlockProcess,
	resolveRepoSession,
	type ParsedBlockLabel,
	type RexBlockSummary,
	type RexPlace,
	type RexProcessResult,
} from './blocks.ts';
import type {RexClient} from './client.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	succeeded,
	type RexResult,
} from './failure.ts';
import {
	restoredByServer,
	serverStartedAtMs,
	createResumableBlock,
	isRestoredShell,
	withPaneLock,
} from './resume.ts';

const log = createLogger('rex-sessions');

export type SpaceBlockEntry = {
	block: RexBlockSummary;
	parsed: Extract<ParsedBlockLabel, {kind: 'agent' | 'companion' | 'split'}>;
};

export type RepoBlocks =
	| {kind: 'none'}
	| {kind: 'blocks'; sessionId: string; entries: SpaceBlockEntry[]};

/** List all Pappardelle-owned space blocks for `repo` in its Rex session. */
export async function listRepoBlocks(
	repo: string,
	place: RexPlace,
	client: RexClient,
): Promise<RexResult<RepoBlocks>> {
	const resolved = await resolveRepoSession(repo, place, client, {
		create: false,
	});
	if (!resolved.ok) return resolved;
	if (resolved.value.kind !== 'session') return succeeded({kind: 'none'});
	const {sessionId} = resolved.value;
	const snapshotStartedAtMs = Date.now();
	const blocks = await listBlocks(sessionId, client);
	if (!blocks.ok) {
		if (isAbsent(blocks.failure)) {
			invalidateRepoSession(repo, client);
			return succeeded({kind: 'none'});
		}

		return blocks;
	}

	const liveIds = new Set(blocks.value.map(b => b.block_id));
	await pruneRepoBlockMeta(place, client, repo, liveIds, snapshotStartedAtMs);

	const metaMap = await readBlockMetaMap(place, client);
	const entries: SpaceBlockEntry[] = [];
	for (const block of blocks.value) {
		const parsed = resolveBlockMeta(block, metaMap);
		if (blockOwnsRepo(parsed, repo)) entries.push({block, parsed});
	}

	return succeeded({
		kind: 'blocks',
		sessionId,
		entries: await closeRestoredShells(entries, sessionId, place, client),
	});
}

/**
 * A Rex server that restarts brings each block back running a shell where
 * Pappardelle's program ran. Such a block is closed, so its space starts the
 * pane again, as after a tmux restart, and restores the pane's record. One
 * where something runs, a program Rex's trust rules brought back or one the
 * user started, is kept.
 */
export async function closeRestoredShells(
	entries: SpaceBlockEntry[],
	sessionId: string,
	place: RexPlace,
	client: RexClient,
): Promise<SpaceBlockEntry[]> {
	const started = await serverStartedAtMs(client);
	if (!started.ok) return entries;
	const kept: SpaceBlockEntry[] = [];
	const closedSplits = new Set<string>();
	for (const entry of entries) {
		const blockId = entry.block.block_id;
		if (
			!(await closeRestoredShell(sessionId, blockId, started.value, client))
		) {
			kept.push(entry);
			continue;
		}

		await deleteBlockMeta(place, client, blockId);
		await markRestoredSpace(place, client, entry.parsed.repo, entry.parsed.key);
		if (entry.parsed.kind === 'split') closedSplits.add(entry.parsed.key);
		log.info(
			`Closed the shell Rex restored in ${entry.parsed.key}'s ${entry.parsed.kind} block ${blockId}`,
		);
	}

	// Splits start with their companion, so one kept running seeds again.
	for (const entry of kept)
		if (
			entry.parsed.kind === 'companion' &&
			closedSplits.has(entry.parsed.key)
		) {
			const recorded = await setBlockMeta(place, client, entry.block.block_id, {
				...entry.parsed,
				seeded: false,
			});
			if (recorded.kind === 'not-written')
				log.warn(
					`${entry.parsed.key}'s closed splits stay closed until its companion restarts: ${recorded.reason}`,
				);
		}

	return kept;
}

/** Close `blockId` if the server restored it running only the user's shell. */
export async function closeRestoredShell(
	sessionId: string,
	blockId: string,
	serverStartedAt: number,
	client: RexClient,
): Promise<boolean> {
	if (!restoredByServer(blockId, serverStartedAt)) return false;
	const proc = await readBlockProcess(sessionId, blockId, client);
	if (!proc.ok || !isRestoredShell(proc.value)) return false;
	const closed = await closeBlock(sessionId, blockId, client);
	if (closed.kind === 'killed') return true;
	log.warn(`Could not close restored Rex block ${blockId}: ${closed.reason}`);
	return false;
}

export type BlockStateLookup =
	| {
			kind: 'found';
			sessionId: string;
			block: RexBlockSummary;
			process: RexProcessResult;
	  }
	| {
			kind: 'finished';
			sessionId: string;
			block: RexBlockSummary;
			process: RexProcessResult;
	  }
	| {kind: 'absent'; sessionId: string | null}
	| Unavailable;

type FoundBlock = Extract<BlockStateLookup, {kind: 'found'}>;

type RoleBlockOptions = {
	statusFilter?: boolean;
	resume?: ResumePanes;
	/** Whether the agent of a running block has ended and left its shell. */
	backAtShell?: (found: FoundBlock) => Promise<boolean>;
	/** Ends a wait for another process starting the same pane. */
	signal?: AbortSignal;
};

/** Look up a space's agent or companion block and check whether its process is still running. */
export async function lookupSpaceBlock(
	space: SpaceRef,
	role: 'agent' | 'companion',
	place: RexPlace,
	client: RexClient,
): Promise<BlockStateLookup> {
	const listed = await listRepoBlocks(space.repo, place, client);
	if (!listed.ok) {
		return {kind: 'unavailable', reason: describeFailure(listed.failure)};
	}

	if (listed.value.kind === 'none') return {kind: 'absent', sessionId: null};
	const {sessionId, entries} = listed.value;
	const match = entries.find(
		entry => entry.parsed.kind === role && entry.parsed.key === space.key,
	);
	if (!match) return {kind: 'absent', sessionId};

	const proc = await readBlockProcess(sessionId, match.block.block_id, client);
	if (!proc.ok) {
		if (isAbsent(proc.failure)) return {kind: 'absent', sessionId};
		return {kind: 'unavailable', reason: describeFailure(proc.failure)};
	}

	return proc.value.last_exit === null
		? {kind: 'found', sessionId, block: match.block, process: proc.value}
		: {kind: 'finished', sessionId, block: match.block, process: proc.value};
}

async function ensureRoleBlock(
	space: SpaceRef,
	role: 'agent' | 'companion',
	policy: StartPolicy,
	place: RexPlace,
	client: RexClient,
	options: RoleBlockOptions,
): Promise<EnsureOutcome> {
	const pane: ResumePane = role === 'agent' ? {kind: 'agent'} : {kind: 'main'};
	return withPaneLock(
		place,
		client,
		space.repo,
		space.key,
		pane,
		async () =>
			startRoleBlock(space, role, pane, policy, place, client, options),
		options.signal,
	);
}

async function startRoleBlock(
	space: SpaceRef,
	role: 'agent' | 'companion',
	pane: ResumePane,
	policy: StartPolicy,
	place: RexPlace,
	client: RexClient,
	{statusFilter = false, resume, backAtShell}: RoleBlockOptions,
): Promise<EnsureOutcome> {
	const lookup = await lookupSpaceBlock(space, role, place, client);
	if (lookup.kind === 'unavailable') {
		log.warn(`Could not check ${role} for ${space.key}: ${lookup.reason}`);
		return lookup;
	}

	const relaunches =
		lookup.kind === 'found' &&
		policy.kind === 'start' &&
		policy.relaunch &&
		(await backAtShell?.(lookup));
	if (lookup.kind === 'found' && !relaunches) return {kind: 'running'};

	if (policy.kind === 'existing-only') {
		reportHeldBack(space.key, policy.because);
		return {kind: 'held-back'};
	}

	// Remove a finished block, or one whose agent is back at its shell, so the
	// new launch holds the sole block for this role.
	if (lookup.kind !== 'absent') {
		const closed = await closeBlock(
			lookup.sessionId,
			lookup.block.block_id,
			client,
		);
		if (closed.kind !== 'killed') return closed;
		await deleteBlockMeta(place, client, lookup.block.block_id);
		await resume?.dropLaunch(space.key, pane, lookup.block.block_id);
	}

	const prepared = await policy.prepare();
	if (prepared.kind === 'failed') {
		log.warn(`Could not start ${role} for ${space.key}: ${prepared.reason}`);
		return prepared;
	}

	const resolved = await resolveRepoSession(space.repo, place, client, {
		create: true,
	});
	if (!resolved.ok) {
		log.error(
			`Could not resolve Rex session for ${space.repo}: ${describeFailure(resolved.failure)}`,
		);
		return outcomeOf(resolved.failure);
	}

	if (resolved.value.kind !== 'session') {
		return {
			kind: 'failed',
			reason:
				resolved.value.kind === 'locked-out'
					? resolved.value.reason
					: `No Rex session available for ${space.repo}`,
		};
	}

	const label = role === 'agent' ? `agent · ${space.key}` : 'companion';
	const {launch} = prepared;
	const wrapperPrefix =
		role === 'agent' && statusFilter
			? [
					...internalEntryCommand(
						'--internal-status-filter',
						'rex/status-filter-cli',
					),
					space.repo,
					space.key,
					'--',
				]
			: undefined;
	const created = await createResumableBlock(
		client,
		resume,
		{space, pane, sessionId: resolved.value.sessionId, place},
		{
			label,
			meta:
				role === 'agent'
					? {kind: 'agent', repo: space.repo, key: space.key}
					: {
							kind: 'companion',
							repo: space.repo,
							key: space.key,
							seeded: false,
						},
			launch,
			wrapperPrefix,
			restore: true,
		},
	);
	if (created.kind !== 'created') {
		log.error(
			`Failed to create Rex ${role} block for ${space.key}: ${created.reason}`,
		);
		return created;
	}

	log.info(`Created Rex ${role} block ${created.blockId} for ${space.key}`);
	return {kind: 'started'};
}

export async function ensureRexAgentSession(
	space: SpaceRef,
	policy: StartPolicy,
	place: RexPlace,
	client: RexClient,
	options: RoleBlockOptions = {},
): Promise<EnsureOutcome> {
	return ensureRoleBlock(space, 'agent', policy, place, client, options);
}

export async function ensureRexCompanionSession(
	space: SpaceRef,
	policy: StartPolicy,
	place: RexPlace,
	client: RexClient,
	options: Pick<RoleBlockOptions, 'resume' | 'signal'> = {},
): Promise<EnsureOutcome> {
	return ensureRoleBlock(space, 'companion', policy, place, client, options);
}

/** Close a space's blocks in order: splits first, then companion, then agent. */
export async function killRexSpaceSessions(
	space: SpaceRef,
	place: RexPlace,
	client: RexClient,
): Promise<KillOutcome> {
	const listed = await listRepoBlocks(space.repo, place, client);
	if (!listed.ok) return outcomeOf(listed.failure);
	if (listed.value.kind === 'none') return {kind: 'killed'};

	const {sessionId, entries} = listed.value;
	const owned = entries.filter(entry => entry.parsed.key === space.key);
	const ordered = [
		...owned.filter(entry => entry.parsed.kind === 'split'),
		...owned.filter(entry => entry.parsed.kind === 'companion'),
		...owned.filter(entry => entry.parsed.kind === 'agent'),
	];
	for (const entry of ordered) {
		const killed = await closeBlock(sessionId, entry.block.block_id, client);
		if (killed.kind !== 'killed') {
			log.warn(
				`Could not close Rex block ${entry.block.block_id}: ${killed.reason}`,
			);
			return killed;
		}

		await deleteBlockMeta(place, client, entry.block.block_id);
	}

	return {kind: 'killed'};
}

/** Close blocks left behind by spaces no longer registered for `repo`. */
export async function cleanupOrphanedRexBlocks(
	repo: string,
	keep: ReadonlySet<string>,
	place: RexPlace,
	client: RexClient,
): Promise<MaintenanceOutcome> {
	const listed = await listRepoBlocks(repo, place, client);
	if (!listed.ok) {
		const reason = `Could not list ${repo}'s Rex blocks to sweep: ${describeFailure(listed.failure)}`;
		log.warn(reason);
		return {kind: 'unavailable', reason};
	}

	if (listed.value.kind === 'none') return {kind: 'done', changed: 0};
	const {sessionId, entries} = listed.value;
	let swept = 0;
	for (const entry of entries) {
		const {key} = entry.parsed;
		if (key === MAIN_WORKTREE_KEY || keep.has(key)) continue;
		const closed = await closeBlock(sessionId, entry.block.block_id, client);
		if (closed.kind === 'killed') {
			await deleteBlockMeta(place, client, entry.block.block_id);
			swept++;
		} else {
			log.warn(
				`Could not sweep Rex block ${entry.block.block_id}: ${closed.reason}`,
			);
		}
	}

	return {kind: 'done', changed: swept};
}
