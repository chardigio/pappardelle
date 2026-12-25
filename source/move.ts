// Moving spaces between stations: a child to another parent, a space with
// no parent adopted under one, or a child detached. The tracker's parent is
// written before the link, so a space is never a child the tracker disowns.
// Pappardelle never rewrites a branch: a moved space whose branch carries
// another station's work is told so, and rebasing it is its agent's call.

import type {IssueTrackerProvider} from './providers/types.ts';
import {checkedOutBranch, type GitRunner} from './open-space-command.ts';
import type {LiveSpaces} from './backend-port.ts';
import {createLogger} from './logger.ts';
import {readStations} from './space-parents-sqlite.ts';
import {
	baseBranchOf,
	type SpaceParent,
	type SpaceParentDao,
} from './space-parents.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {StateDaos} from './state-daos.ts';
import type {Unreadable} from './state-db.ts';
import {
	mayMoveSpaces,
	planMove,
	supervisorOf,
	type Caller,
	type MoveCallerRefusal,
	type MoveRefusal,
	type MoveRequest,
	type NamedParent,
	type Stations,
} from './station.ts';
import {succeeded} from './subprocess.ts';
import {reportToRules} from './companion-rules.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';

const log = createLogger('move');

export type MoveDeps = {
	daos: Pick<StateDaos, 'registry' | 'spaceIdentities' | 'spaceState'> & {
		spaceParents: Pick<SpaceParentDao, 'list' | 'replace' | 'remove'>;
	};
	tracker: Pick<IssueTrackerProvider, 'getIssueLineage' | 'setIssueParent'>;
	git: GitRunner;
	liveSpaces: () => Promise<LiveSpaces>;
	/** Whether a key names a partner agent (`agents:` in the config). */
	isPartnerAgent: (key: string) => Promise<boolean>;
	/** The repo's default branch, as the worktree at `cwd` names it. */
	defaultBase: (cwd: string) => Promise<string | null>;
};

export type MoveCall = {
	caller: Caller;
	keys: string[];
	/** The parent's key, or null to detach. */
	to: string | null;
};

/** Why a key was not moved, found before anything was written. */
export type MoveKeyRefusal =
	| MoveRefusal
	| {kind: 'lineage-unavailable'}
	| {kind: 'issue-not-found'}
	| {kind: 'parent-detached'}
	| {kind: 'git-failed'; failure: string};

/** `was`: the tracker parent it had, for the log. */
export type TrackerParentWrite =
	| {kind: 'set'; was: string | null}
	| {kind: 'kept'}
	| {kind: 'untouched'};

/** What a moved branch carries from its old base that its new base lacks. */
export type Carried = {count: number; oldBase: string; newBase: string};

export type MoveOutcome =
	| {
			kind: 'moved';
			key: string;
			from: SpaceParent | null;
			/** Null once detached. */
			to: SpaceParent | null;
			trackerParent: TrackerParentWrite;
			stationChefCleared: boolean;
			carried: Carried | null;
	  }
	| {kind: 'unchanged'; key: string}
	| {kind: 'failed'; key: string; reason: MoveFailure};

export type MoveFailure =
	| {kind: 'tracker-unsupported'; how: string}
	| {kind: 'tracker-failed'; detail: string}
	/** The stations changed between the check and the write. */
	| {kind: 'changed-meanwhile'; trackerParent: TrackerParentWrite};

export type MoveResult =
	| {kind: 'done'; before: Stations; after: Stations; outcomes: MoveOutcome[]}
	| {
			kind: 'refused';
			/** A null key: the caller may move no space. */
			refusals: Array<
				| {key: string; reason: MoveKeyRefusal}
				| {key: null; reason: MoveCallerRefusal}
			>;
	  }
	| Unreadable;

type Planned = {
	key: string;
	request: MoveRequest;
	from: SpaceParent | null;
	trackerParent: TrackerParentWrite;
	worktree: string | null;
};

/**
 * Move every key in `call` to its parent, or detach them. Every key is
 * checked before anything is written, and one refusal refuses the call.
 * Each key is then moved on its own, so one whose write fails leaves the
 * others moved.
 */
export async function moveSpaces(
	call: MoveCall,
	deps: MoveDeps,
): Promise<MoveResult> {
	const {daos} = deps;
	// A failed open leaves its start behind, and no TUI may be running to
	// settle it.
	await daos.registry
		.settle({closing: new Set(), liveSpaces: deps.liveSpaces})
		.catch((error: unknown) => {
			log.warn(
				'Could not settle unfinished spaces',
				error instanceof Error ? error : undefined,
			);
		});
	const read = readStations(daos);
	if (read.kind === 'unreadable') return read;
	const before = read.stations;
	const gate = await mayMove(call.caller, before, deps);
	if (gate.kind === 'unreadable') return gate;
	if (gate.kind === 'refused')
		return {kind: 'refused', refusals: [{key: null, reason: gate.reason}]};

	const to: NamedParent | null =
		call.to === null
			? null
			: {
					key: call.to,
					kind: (await deps.isPartnerAgent(call.to)) ? 'partner' : 'space',
				};
	const refusals: Array<{key: string; reason: MoveKeyRefusal}> = [];
	const planned: Planned[] = [];
	const unchanged: string[] = [];
	for (const key of call.keys) {
		const identity = daos.spaceIdentities.get(key);
		if (identity.kind === 'unreadable') return identity;
		const request: MoveRequest = {
			target: key,
			to,
			targetHasSpace: identity.kind === 'identity',
			targetIsPartner: await deps.isPartnerAgent(key),
		};
		const plan = planMove(before, request);
		if (plan.kind === 'refused') refusals.push({key, reason: plan.reason});
		if (plan.kind === 'unchanged') unchanged.push(key);
		if (plan.kind !== 'move') continue;
		const lineage =
			to?.kind === 'space'
				? await trackerParentOf(key, to.key, deps)
				: ({kind: 'untouched'} as const);
		if (lineage.kind === 'refused') {
			refusals.push({key, reason: lineage.reason});
			continue;
		}

		planned.push({
			key,
			request,
			from: plan.from,
			trackerParent: lineage,
			worktree:
				identity.kind === 'identity' ? identity.identity.worktreePath : null,
		});
	}

	const parentBranch =
		to?.kind === 'space' && planned.length > 0
			? await branchOfParent(to.key, deps)
			: null;
	if (parentBranch?.kind === 'refused')
		for (const {key} of planned)
			refusals.push({key, reason: parentBranch.reason});
	if (parentBranch?.kind === 'unreadable') return parentBranch;
	if (refusals.length > 0) return {kind: 'refused', refusals};

	const newBase = parentBranch?.kind === 'branch' ? parentBranch.branch : null;
	const outcomes: MoveOutcome[] = unchanged.map(key => ({
		kind: 'unchanged',
		key,
	}));
	for (const planning of planned) {
		const link: SpaceParent | null =
			to === null
				? null
				: to.kind === 'partner'
					? {key: planning.key, parent: to.key, kind: 'partner'}
					: {
							key: planning.key,
							parent: to.key,
							kind: 'space',
							baseBranch: newBase!,
						};
		outcomes.push(await moveOne(planning, link, deps));
	}

	const after = readStations(daos);
	if (after.kind === 'unreadable') return after;
	return {kind: 'done', before, after: after.stations, outcomes};
}

async function mayMove(
	caller: Caller,
	stations: Stations,
	deps: MoveDeps,
): Promise<ReturnType<typeof mayMoveSpaces> | Unreadable> {
	if (caller.kind !== 'space')
		return mayMoveSpaces(
			caller,
			{stationChef: false, partner: false},
			stations,
		);
	const state = deps.daos.spaceState.lookup(caller.key);
	if (state.kind === 'unreadable') return state;
	return mayMoveSpaces(
		caller,
		{
			stationChef: state.kind === 'state' && state.state.stationChef === true,
			partner: await deps.isPartnerAgent(caller.key),
		},
		stations,
	);
}

async function trackerParentOf(
	key: string,
	parent: string,
	deps: MoveDeps,
): Promise<TrackerParentWrite | {kind: 'refused'; reason: MoveKeyRefusal}> {
	const lineage = await deps.tracker.getIssueLineage(key);
	if (lineage.kind === 'unavailable')
		return {kind: 'refused', reason: {kind: 'lineage-unavailable'}};
	if (lineage.kind === 'not-found')
		return {kind: 'refused', reason: {kind: 'issue-not-found'}};
	return lineage.lineage.parent === parent
		? {kind: 'kept'}
		: {kind: 'set', was: lineage.lineage.parent};
}

async function branchOfParent(
	parent: string,
	deps: MoveDeps,
): Promise<
	| {kind: 'branch'; branch: string}
	| {kind: 'refused'; reason: MoveKeyRefusal}
	| Unreadable
> {
	const identity = deps.daos.spaceIdentities.get(parent);
	if (identity.kind === 'unreadable') return identity;
	if (identity.kind === 'unknown')
		return {kind: 'refused', reason: {kind: 'parent-not-open'}};
	const checkedOut = await checkedOutBranch(
		deps.git,
		identity.identity.worktreePath,
	);
	if (checkedOut.kind === 'detached')
		return {kind: 'refused', reason: {kind: 'parent-detached'}};
	if (checkedOut.kind === 'git-failed')
		return {kind: 'refused', reason: checkedOut};
	return checkedOut;
}

async function moveOne(
	planning: Planned,
	link: SpaceParent | null,
	deps: MoveDeps,
): Promise<MoveOutcome> {
	const {key} = planning;
	const changed = (trackerParent: TrackerParentWrite): MoveOutcome => ({
		kind: 'failed',
		key,
		reason: {kind: 'changed-meanwhile', trackerParent},
	});
	// Checked again before the tracker is written, so a key that can no longer
	// move gets no tracker write.
	const fresh = readStations(deps.daos);
	if (fresh.kind === 'unreadable') throw fresh.error;
	const again = planMove(fresh.stations, planning.request);
	if (again.kind === 'unchanged') return {kind: 'unchanged', key};
	if (again.kind === 'refused') return changed({kind: 'untouched'});

	const {trackerParent} = planning;
	if (trackerParent.kind === 'set' && link !== null) {
		const written = await deps.tracker.setIssueParent(key, link.parent);
		if (written.kind === 'unsupported')
			return {
				kind: 'failed',
				key,
				reason: {kind: 'tracker-unsupported', how: written.how},
			};
		if (written.kind === 'failed')
			return {
				kind: 'failed',
				key,
				reason: {kind: 'tracker-failed', detail: written.detail},
			};
	}

	let stationChefCleared = false;
	if (link === null) {
		await deps.daos.spaceParents.remove(key);
	} else {
		const replaced = await deps.daos.spaceParents.replace(link);
		if (replaced.kind === 'refused') return changed(trackerParent);
		stationChefCleared = replaced.stationChefCleared;
	}

	return {
		kind: 'moved',
		key,
		from: again.from,
		to: link,
		trackerParent,
		stationChefCleared,
		carried: await carriedFrom(again.from, planning.worktree, link, deps),
	};
}

/**
 * The commits a moved branch carries from its old base that its new base
 * lacks: those reachable from where the branch left the old base and not
 * from the new one. Nothing is said when the old base is gone, since its
 * work has been merged or dropped.
 */
async function carriedFrom(
	from: SpaceParent | null,
	worktree: string | null,
	link: SpaceParent | null,
	deps: MoveDeps,
): Promise<Carried | null> {
	const oldBase = from && baseBranchOf(from);
	if (!oldBase || worktree === null) return null;
	const newBase =
		(link && baseBranchOf(link)) ?? (await deps.defaultBase(worktree));
	if (newBase === null || newBase === oldBase) return null;
	const left = await deps.git(worktree, ['merge-base', 'HEAD', oldBase]);
	if (!succeeded(left)) return null;
	const counted = await deps.git(worktree, [
		'rev-list',
		'--count',
		`${newBase}..${left.stdout.trim()}`,
	]);
	if (!succeeded(counted)) return null;
	const count = Number(counted.stdout.trim());
	return count > 0 ? {count, oldBase, newBase} : null;
}

export type MoveNote = {to: string; body: string};

export type MoveNoteContext = {
	caller: Caller;
	/** Who moved the spaces, as the notes name them: `the chef`, `@sous-chef` or `@KEY`. */
	mover: string;
	/** The sentence telling `key` to report to the sous-chef; null outside sous-chef mode. */
	sousChefReport: ((key: string) => string) | null;
};

/**
 * The notes a move sends: one to each moved space, and one to each
 * supervisor a space left or joined, covering all its keys. A closed space
 * has no prompts to answer, so its move tells nobody. Main hears only in
 * sous-chef mode, and whoever moved the spaces hears nothing.
 */
export function moveNotes(
	outcomes: MoveOutcome[],
	{before, after}: {before: Stations; after: Stations},
	context: MoveNoteContext,
): MoveNote[] {
	const moved = outcomes.filter(
		(outcome): outcome is Extract<MoveOutcome, {kind: 'moved'}> =>
			outcome.kind === 'moved' && after.open.has(outcome.key),
	);
	const left = new Map<string, typeof moved>();
	const joined = new Map<string, typeof moved>();
	for (const outcome of moved) {
		const was = supervisorOf(before, outcome.key);
		const now = supervisorOf(after, outcome.key);
		if (was === now) continue;
		left.set(was, [...(left.get(was) ?? []), outcome]);
		joined.set(now, [...(joined.get(now) ?? []), outcome]);
	}

	const notes: MoveNote[] = [
		...moved.map(outcome => ({
			to: outcome.key,
			body: movedNote(outcome, context),
		})),
		...[...joined].map(([supervisor, keys]) => ({
			to: supervisor,
			body: joinedNote(supervisor, keys, context.mover),
		})),
		...[...left].map(([supervisor, keys]) => ({
			to: supervisor,
			body: leftNote(keys, context.mover),
		})),
	];
	const callerKey = context.caller.kind === 'space' ? context.caller.key : null;
	return notes.filter(
		note =>
			note.to !== callerKey &&
			(note.to !== MAIN_WORKTREE_KEY || context.sousChefReport !== null),
	);
}

function movedNote(
	outcome: Extract<MoveOutcome, {kind: 'moved'}>,
	{mover, sousChefReport}: MoveNoteContext,
): string {
	const {key, from, to} = outcome;
	const sentences: string[] = [];
	if (to === null) {
		const detached = `${FROM_PAPPARDELLE} ${mover} detached this space from ${from!.parent}`;
		sentences.push(
			sousChefReport
				? `${detached}: the sous-chef answers your prompts now. ${sousChefReport(key)}`
				: `${detached}, so it has no parent now.`,
		);
	} else {
		sentences.push(
			`${FROM_PAPPARDELLE} ${mover} moved this space under ${to.parent} (${from ? `was under ${from.parent}` : 'had no parent'}). ${to.parent} alone answers your prompts now. ${reportToRules(to.parent, null)}`,
		);
		if (outcome.stationChefCleared)
			sentences.push(
				'This space is no longer a station chef: a child space runs no station.',
			);
		const base = baseBranchOf(to);
		if (base) sentences.push(`This space's PR/MR now goes into ${base}.`);
	}

	if (outcome.carried) sentences.push(carriedSentence(key, outcome.carried));
	return sentences.join(' ');
}

function joinedNote(
	supervisor: string,
	outcomes: Array<Extract<MoveOutcome, {kind: 'moved'}>>,
	mover: string,
): string {
	const one = outcomes.length === 1;
	const keys = listed(outcomes.map(outcome => outcome.key));
	const how =
		outcomes[0]!.to === null
			? detachedHow(outcomes, mover)
			: `moved by ${mover}`;
	return [
		`${FROM_PAPPARDELLE} ${keys} ${one ? 'is' : 'are'} now in your station, ${how}: you alone answer ${one ? 'its' : 'their'} prompts. Check on ${one ? 'it' : 'them'} now, pending questions included.`,
		...(supervisor === MAIN_WORKTREE_KEY
			? []
			: ["/station-chef's Running the Station has the routine."]),
		...outcomes.flatMap(outcome =>
			outcome.carried ? [carriedSentence(outcome.key, outcome.carried)] : [],
		),
	].join(' ');
}

function detachedHow(
	outcomes: Array<Extract<MoveOutcome, {kind: 'moved'}>>,
	mover: string,
): string {
	const parents = new Set(outcomes.map(outcome => outcome.from!.parent));
	if (parents.size === 1)
		return `detached from ${outcomes[0]!.from!.parent} by ${mover}`;
	return `detached by ${mover}, ${listed(outcomes.map(outcome => `${outcome.key} from ${outcome.from!.parent}`))}`;
}

function leftNote(
	outcomes: Array<Extract<MoveOutcome, {kind: 'moved'}>>,
	mover: string,
): string {
	const it = outcomes.length === 1 ? 'it' : 'them';
	const {to} = outcomes[0]!;
	return `${FROM_PAPPARDELLE} ${listed(outcomes.map(outcome => outcome.key))} left your station: ${mover} ${to ? `moved ${it} under ${to.parent}` : `detached ${it}`}.`;
}

/** What a moved branch carries, for its space and whoever supervises it now. */
export function carriedSentence(
	key: string,
	{count, oldBase, newBase}: Carried,
): string {
	return `${key}'s branch carries ${count} ${count === 1 ? 'commit' : 'commits'} from ${oldBase} that ${newBase} lacks; rebase it onto ${newBase}.`;
}

function listed(keys: string[]): string {
	return keys.length === 1
		? keys[0]!
		: `${keys.slice(0, -1).join(', ')} and ${keys.at(-1)}`;
}
