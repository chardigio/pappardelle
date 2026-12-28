import os from 'node:os';
import {expect, test} from 'bun:test';
import {exited} from '../test/helpers/process-outcome.ts';
import {recordIdentities, testState} from '../test/helpers/state.ts';
import {
	moveNotes,
	moveSpaces,
	type MoveDeps,
	type MoveOutcome,
} from './move.ts';
import {decideOpen} from './open-space-command.ts';
import type {IssueLineageLookup, TrackerWrite} from './providers/types.ts';
import {worktreePathFor} from './space-identity.ts';
import type {SpaceParent} from './space-parents.ts';
import type {Caller, Stations} from './station.ts';

const EPIC = 'STA-1';
const OTHER_EPIC = 'STA-5';
const KID = 'STA-2';
const SOLO = 'STA-3';
const SOLO_TOO = 'STA-4';
const PARTNER = 'ops';

const issue = (parent: string | null): IssueLineageLookup => ({
	kind: 'lineage',
	lineage: {kind: 'issue', parent},
});

const branchOf = (key: string) => `sd-${key}`;

/**
 * EPIC and OTHER_EPIC are open parents, each on its own branch; KID is
 * EPIC's open child; SOLO and SOLO_TOO are open with no parent.
 */
async function kitchen(
	options: {
		lineage?: Record<string, IssueLineageLookup>;
		writes?: Record<string, TrackerWrite>;
		/** What each worktree's branch carries from a base: `<key> <base>` to a count. */
		carried?: Record<string, number>;
		/** Runs as the tracker is asked a key's lineage or written. */
		onLineage?: (key: string) => Promise<void>;
		onWrite?: (key: string) => Promise<void>;
	} = {},
) {
	const state = await testState({
		spaces: [EPIC, OTHER_EPIC, KID, SOLO, SOLO_TOO],
	});
	await state.daos.spaceParents.record({
		key: KID,
		parent: EPIC,
		kind: 'space',
		baseBranch: branchOf(EPIC),
	});
	const worktrees = new Map(
		[EPIC, OTHER_EPIC, KID, SOLO, SOLO_TOO, 'STA-9'].map(key => [
			worktreePathFor(os.homedir(), state.repo, key),
			key,
		]),
	);
	const asked: string[] = [];
	const written: Array<[string, string]> = [];
	const gitCalls: string[][] = [];
	const deps: MoveDeps = {
		daos: state.daos,
		tracker: {
			async getIssueLineage(key) {
				asked.push(key);
				await options.onLineage?.(key);
				return options.lineage?.[key] ?? issue(null);
			},
			async setIssueParent(key, parent) {
				written.push([key, parent]);
				await options.onWrite?.(key);
				return options.writes?.[key] ?? {kind: 'written'};
			},
		},
		async git(cwd, args) {
			gitCalls.push(args);
			const key = worktrees.get(cwd);
			const [verb] = args;
			if (verb === 'symbolic-ref' && key)
				return exited(0, '', `${branchOf(key)}\n`);
			if (verb === 'merge-base') {
				const base = args.at(-1)!;
				return options.carried?.[`${key} ${base}`] === undefined
					? exited(128, 'fatal: Not a valid object name')
					: exited(0, '', `${key}-from-${base}\n`);
			}

			if (verb === 'rev-list') {
				const [, mergeBase] = /\.\.(.*)-from-/.exec(args.at(-1)!) ?? [];
				const base = args.at(-1)!.split('-from-')[1]!;
				return exited(
					0,
					'',
					`${options.carried?.[`${mergeBase} ${base}`] ?? 0}\n`,
				);
			}

			return exited(1);
		},
		liveSpaces: async () => ({kind: 'live', keys: new Set()}),
		isPartnerAgent: async key => key === PARTNER,
		defaultBase: async () => 'main',
	};
	const move = async (keys: string[], to: string | null, caller?: Caller) =>
		moveSpaces({caller: caller ?? {kind: 'user'}, keys, to}, deps);
	const links = (): SpaceParent[] => {
		const listed = state.daos.spaceParents.list();
		if (listed.kind === 'unreadable') throw listed.error;
		return listed.parents;
	};

	return {state, deps, move, links, asked, written, gitCalls};
}

const outcomes = (result: Awaited<ReturnType<typeof moveSpaces>>) => {
	if (result.kind !== 'done')
		throw new Error(`not moved: ${JSON.stringify(result)}`);
	return result.outcomes;
};

const kidLink: SpaceParent = {
	key: KID,
	parent: EPIC,
	kind: 'space',
	baseBranch: branchOf(EPIC),
};

test("a space adopted under a space takes it as its tracker parent, then is linked on the parent's branch", async () => {
	const k = await kitchen();
	expect(outcomes(await k.move([SOLO], EPIC))).toStrictEqual([
		{
			kind: 'moved',
			key: SOLO,
			from: null,
			to: {key: SOLO, parent: EPIC, kind: 'space', baseBranch: branchOf(EPIC)},
			trackerParent: {kind: 'set', was: null},
			stationChefCleared: false,
			carried: null,
		},
	]);
	expect(k.written).toStrictEqual([[SOLO, EPIC]]);
	expect(k.links()).toContainEqual({
		key: SOLO,
		parent: EPIC,
		kind: 'space',
		baseBranch: branchOf(EPIC),
	});
});

test('a tracker parent already right is not written again', async () => {
	const k = await kitchen({lineage: {[KID]: issue(OTHER_EPIC)}});
	const [moved] = outcomes(await k.move([KID], OTHER_EPIC));
	expect(moved).toMatchObject({kind: 'moved', trackerParent: {kind: 'kept'}});
	expect(k.written).toStrictEqual([]);
	expect(k.links()).toStrictEqual([
		{
			key: KID,
			parent: OTHER_EPIC,
			kind: 'space',
			baseBranch: branchOf(OTHER_EPIC),
		},
	]);
});

test('a move under a partner asks neither the tracker nor git', async () => {
	const k = await kitchen();
	const [moved] = outcomes(await k.move([SOLO], PARTNER));
	expect(moved).toMatchObject({
		kind: 'moved',
		to: {key: SOLO, parent: PARTNER, kind: 'partner'},
		trackerParent: {kind: 'untouched'},
	});
	expect(k.asked).toStrictEqual([]);
	expect(k.gitCalls).toStrictEqual([]);
});

test('a child whose open failed can be let go, its first open or a later one, and one still being set up cannot', async () => {
	const k = await kitchen();
	const {registry, spaceParents} = k.state.daos;
	const link: SpaceParent = {
		key: 'STA-9',
		parent: EPIC,
		kind: 'space',
		baseBranch: branchOf(EPIC),
	};
	await spaceParents.record(link);
	await registry.reserveStart('STA-9', process.ppid);
	expect(await k.move(['STA-9'], null)).toMatchObject({
		kind: 'refused',
		refusals: [{key: 'STA-9', reason: {kind: 'target-starting'}}],
	});

	await registry.remove('STA-9');
	const letGo = async () => {
		// Above any pid_max, so no process has it.
		await registry.reserveStart('STA-9', 99_999_999);
		expect(outcomes(await k.move(['STA-9'], null))).toMatchObject([
			{kind: 'moved', key: 'STA-9', from: link, to: null},
		]);
		expect(k.links()).toStrictEqual([kidLink]);
	};

	await letGo();
	await recordIdentities(k.state, ['STA-9']);
	await spaceParents.record(link);
	await letGo();
});

test('one refused key moves no key, and asks the tracker to write nothing', async () => {
	const k = await kitchen();
	const result = await k.move([SOLO, 'main', EPIC], OTHER_EPIC);
	expect(result).toStrictEqual({
		kind: 'refused',
		refusals: [
			{key: 'main', reason: {kind: 'target-is-main'}},
			{
				key: EPIC,
				reason: {kind: 'child-is-parent', children: [{key: KID, open: true}]},
			},
		],
	});
	expect(k.written).toStrictEqual([]);
	expect(k.links()).toStrictEqual([kidLink]);
});

test('an issue the tracker cannot vouch for is refused before anything is written', async () => {
	const k = await kitchen({
		lineage: {[SOLO]: {kind: 'unavailable'}, [SOLO_TOO]: {kind: 'not-found'}},
	});
	expect(await k.move([SOLO, SOLO_TOO], EPIC)).toStrictEqual({
		kind: 'refused',
		refusals: [
			{key: SOLO, reason: {kind: 'lineage-unavailable'}},
			{key: SOLO_TOO, reason: {kind: 'issue-not-found'}},
		],
	});
});

test('a key whose tracker write failed keeps its link, and the others move', async () => {
	const k = await kitchen({
		writes: {[SOLO]: {kind: 'failed', detail: 'bd: database is locked'}},
	});
	const [failed, moved] = outcomes(await k.move([SOLO, SOLO_TOO], EPIC));
	expect(failed).toStrictEqual({
		kind: 'failed',
		key: SOLO,
		reason: {kind: 'tracker-failed', detail: 'bd: database is locked'},
	});
	expect(moved).toMatchObject({kind: 'moved', key: SOLO_TOO});
	expect(k.links().map(link => link.key)).toStrictEqual([KID, SOLO_TOO]);
});

test('a tracker that cannot set a parent says how, and a rerun passes once the tracker has it', async () => {
	const how =
		"acli can't set a work item's parent: set STA-3's parent to STA-1 in Jira, then run this again";
	const k = await kitchen({writes: {[SOLO]: {kind: 'unsupported', how}}});
	expect(outcomes(await k.move([SOLO], EPIC))).toStrictEqual([
		{kind: 'failed', key: SOLO, reason: {kind: 'tracker-unsupported', how}},
	]);
	const rerun = await kitchen({
		lineage: {[SOLO]: issue(EPIC)},
		writes: {[SOLO]: {kind: 'unsupported', how}},
	});
	expect(outcomes(await rerun.move([SOLO], EPIC))).toMatchObject([
		{kind: 'moved', trackerParent: {kind: 'kept'}},
	]);
});

test('a child opened under the space after the check refuses its move before the tracker write', async () => {
	const k: Awaited<ReturnType<typeof kitchen>> = await kitchen({
		async onLineage() {
			await k.state.daos.spaceParents.record({
				key: 'STA-9',
				parent: SOLO,
				kind: 'partner',
			});
		},
	});
	expect(outcomes(await k.move([SOLO], EPIC))).toStrictEqual([
		{
			kind: 'failed',
			key: SOLO,
			reason: {kind: 'changed-meanwhile', trackerParent: {kind: 'untouched'}},
		},
	]);
	expect(k.written).toStrictEqual([]);
});

test('a child opened under the space during the tracker write leaves it unlinked, its tracker parent written', async () => {
	const k: Awaited<ReturnType<typeof kitchen>> = await kitchen({
		async onWrite() {
			await k.state.daos.spaceParents.record({
				key: 'STA-9',
				parent: SOLO,
				kind: 'partner',
			});
		},
	});
	expect(outcomes(await k.move([SOLO], EPIC))).toStrictEqual([
		{
			kind: 'failed',
			key: SOLO,
			reason: {
				kind: 'changed-meanwhile',
				trackerParent: {kind: 'set', was: null},
			},
		},
	]);
	expect(k.links().some(link => link.key === SOLO)).toBe(false);
});

test('a space already where it is asked to go is left as it is', async () => {
	const k = await kitchen();
	expect(outcomes(await k.move([KID], EPIC))).toStrictEqual([
		{kind: 'unchanged', key: KID},
	]);
	expect(outcomes(await k.move([SOLO], null))).toStrictEqual([
		{kind: 'unchanged', key: SOLO},
	]);
	expect(k.asked).toStrictEqual([]);
});

test('a detached child has no link, and its tracker parent is left alone', async () => {
	const k = await kitchen();
	expect(outcomes(await k.move([KID], null))).toMatchObject([
		{
			kind: 'moved',
			from: kidLink,
			to: null,
			trackerParent: {kind: 'untouched'},
		},
	]);
	expect(k.links()).toStrictEqual([]);
	expect(k.asked).toStrictEqual([]);
});

test('a link whose space was never made is detached', async () => {
	const k = await kitchen();
	await k.state.daos.spaceParents.record({
		key: 'STA-9',
		parent: EPIC,
		kind: 'space',
		baseBranch: 'x',
	});
	expect(outcomes(await k.move(['STA-9'], null))).toMatchObject([
		{kind: 'moved', key: 'STA-9', to: null, carried: null},
	]);
});

test('a closed child moved to another parent reopens under it', async () => {
	const k = await kitchen();
	await k.state.daos.registry.remove(KID);
	outcomes(await k.move([KID], OTHER_EPIC));
	expect(
		await decideOpen(
			{
				opener: {kind: 'user'},
				issueKey: KID,
				parent: null,
				stationChef: false,
				sousChefEnabled: false,
			},
			{...k.deps, daos: k.state.daos},
		),
	).toStrictEqual({
		kind: 'child',
		parent: OTHER_EPIC,
		baseBranch: branchOf(OTHER_EPIC),
	});
});

test('adopting a station chef takes its mark off', async () => {
	const k = await kitchen();
	await k.state.daos.spaceState.write(SOLO, {stationChef: true});
	expect(outcomes(await k.move([SOLO], EPIC))).toMatchObject([
		{kind: 'moved', stationChefCleared: true},
	]);
});

test('only the chef, main and a parent move spaces', async () => {
	const k = await kitchen();
	expect(
		await k.move([SOLO], EPIC, {kind: 'space', key: SOLO_TOO}),
	).toStrictEqual({
		kind: 'refused',
		refusals: [{key: null, reason: {kind: 'not-a-parent'}}],
	});
	expect(
		await k.move([SOLO], EPIC, {kind: 'space', key: PARTNER}),
	).toMatchObject({
		kind: 'done',
	});
	expect(
		await k.move([SOLO_TOO], OTHER_EPIC, {kind: 'space', key: EPIC}),
	).toMatchObject({
		kind: 'done',
	});
});

test('a parent with no branch checked out gives its children no base', async () => {
	const k = await kitchen();
	k.deps.git = async () => exited(1);
	expect(await k.move([SOLO], EPIC)).toStrictEqual({
		kind: 'refused',
		refusals: [{key: SOLO, reason: {kind: 'parent-detached'}}],
	});
});

test('what a moved branch carries from its old base that its new base lacks is counted', async () => {
	const k = await kitchen({carried: {[`${KID} ${branchOf(EPIC)}`]: 3}});
	expect(outcomes(await k.move([KID], OTHER_EPIC))).toMatchObject([
		{
			kind: 'moved',
			carried: {
				count: 3,
				oldBase: branchOf(EPIC),
				newBase: branchOf(OTHER_EPIC),
			},
		},
	]);
	const gone = await kitchen();
	expect(outcomes(await gone.move([KID], PARTNER))).toMatchObject([
		{kind: 'moved', carried: null},
	]);
});

// Notes

const stations = (
	links: SpaceParent[],
	open = [EPIC, OTHER_EPIC, KID, SOLO, SOLO_TOO],
): Stations => ({
	open: new Set(open),
	starting: new Set(),
	parents: new Map(links.map(link => [link.key, link])),
});

const toOther: SpaceParent = {
	key: KID,
	parent: OTHER_EPIC,
	kind: 'space',
	baseBranch: branchOf(OTHER_EPIC),
};

type Moved = Extract<MoveOutcome, {kind: 'moved'}>;

const movedKid = (rest: Partial<Moved> = {}): Moved => ({
	kind: 'moved',
	key: KID,
	from: kidLink,
	to: toOther,
	trackerParent: {kind: 'set', was: EPIC},
	stationChefCleared: false,
	carried: null,
	...rest,
});

const REPORT =
	'Update `sous-chef` with `space_message` when blocked, done, opening a PR or changing plan.';

test('a move tells the moved space and both its supervisors, but never the one who moved it', () => {
	const notes = moveNotes(
		[movedKid()],
		{before: stations([kidLink]), after: stations([toOther])},
		{
			caller: {kind: 'space', key: OTHER_EPIC},
			mover: '@STA-5',
			sousChefReport: null,
		},
	);
	expect(notes).toStrictEqual([
		{
			to: KID,
			body: "[from pappardelle] @STA-5 moved this space under STA-5 (was under STA-1). STA-5 alone answers your prompts now. Update `STA-5` when blocked, done, opening a PR or changing plan. This space's PR/MR now goes into sd-STA-5.",
		},
		{
			to: EPIC,
			body: '[from pappardelle] STA-2 left your station: @STA-5 moved it under STA-5.',
		},
	]);
});

test('the new supervisor hears of every space moved to it in one note, with what each carries', () => {
	const solo: SpaceParent = {
		key: SOLO,
		parent: OTHER_EPIC,
		kind: 'space',
		baseBranch: branchOf(OTHER_EPIC),
	};
	const notes = moveNotes(
		[
			movedKid({
				carried: {
					count: 2,
					oldBase: branchOf(EPIC),
					newBase: branchOf(OTHER_EPIC),
				},
			}),
			{
				...movedKid(),
				key: SOLO,
				from: null,
				to: solo,
				trackerParent: {kind: 'set', was: null},
			},
		],
		{before: stations([kidLink]), after: stations([toOther, solo])},
		{caller: {kind: 'user'}, mover: 'the chef', sousChefReport: null},
	);
	expect(notes.find(note => note.to === OTHER_EPIC)?.body).toBe(
		"[from pappardelle] STA-2 and STA-3 are now in your station, moved by the chef: you alone answer their prompts. Check on them now, pending questions included. /station-chef's Running the Station has the routine. STA-2's branch carries 2 commits from sd-STA-1 that sd-STA-5 lacks; rebase it onto sd-STA-5.",
	);
	expect(notes.find(note => note.to === KID)?.body).toContain(
		"STA-2's branch carries 2 commits from sd-STA-1 that sd-STA-5 lacks; rebase it onto sd-STA-5.",
	);
	// Main supervised SOLO, and is told nothing outside sous-chef mode.
	expect(notes.map(note => note.to).sort()).toStrictEqual(
		[EPIC, KID, SOLO, OTHER_EPIC].sort(),
	);
});

test('in sous-chef mode a detached space is told to report to the sous-chef, which takes it on', () => {
	const notes = moveNotes(
		[movedKid({to: null, trackerParent: {kind: 'untouched'}})],
		{before: stations([kidLink]), after: stations([])},
		{
			caller: {kind: 'space', key: EPIC},
			mover: '@STA-1',
			sousChefReport: () => REPORT,
		},
	);
	expect(notes).toStrictEqual([
		{
			to: KID,
			body: `[from pappardelle] @STA-1 detached this space from STA-1: the sous-chef answers your prompts now. ${REPORT}`,
		},
		{
			to: 'main',
			body: '[from pappardelle] STA-2 is now in your station, detached from STA-1 by @STA-1: you alone answer its prompts. Check on it now, pending questions included.',
		},
	]);
});

test('the sous-chef hears which parent each space it takes on was detached from', () => {
	const soloLink: SpaceParent = {
		key: SOLO,
		parent: OTHER_EPIC,
		kind: 'space',
		baseBranch: branchOf(OTHER_EPIC),
	};
	const notes = moveNotes(
		[
			movedKid({to: null, trackerParent: {kind: 'untouched'}}),
			{
				...movedKid({to: null, trackerParent: {kind: 'untouched'}}),
				key: SOLO,
				from: soloLink,
			},
		],
		{before: stations([kidLink, soloLink]), after: stations([])},
		{caller: {kind: 'user'}, mover: 'the chef', sousChefReport: () => REPORT},
	);
	expect(notes.find(note => note.to === 'main')?.body).toBe(
		'[from pappardelle] STA-2 and STA-3 are now in your station, detached by the chef, STA-2 from STA-1 and STA-3 from STA-5: you alone answer their prompts. Check on them now, pending questions included.',
	);
});

test('outside sous-chef mode a detached space is told only that it has no parent', () => {
	const notes = moveNotes(
		[movedKid({to: null, trackerParent: {kind: 'untouched'}})],
		{before: stations([kidLink]), after: stations([])},
		{caller: {kind: 'user'}, mover: 'the chef', sousChefReport: null},
	);
	expect(notes).toStrictEqual([
		{
			to: KID,
			body: '[from pappardelle] the chef detached this space from STA-1, so it has no parent now.',
		},
		{
			to: EPIC,
			body: '[from pappardelle] STA-2 left your station: the chef detached it.',
		},
	]);
});

test('a closed space moved, and a failed move, tell nobody', () => {
	expect(
		moveNotes(
			[
				movedKid(),
				{
					kind: 'failed',
					key: SOLO,
					reason: {kind: 'tracker-failed', detail: 'x'},
				},
			],
			{
				before: stations([kidLink], [EPIC, OTHER_EPIC]),
				after: stations([toOther], [EPIC, OTHER_EPIC]),
			},
			{caller: {kind: 'user'}, mover: 'the chef', sousChefReport: null},
		),
	).toStrictEqual([]);
});

test('an adopted station chef is told it no longer runs a station', () => {
	const [note] = moveNotes(
		[movedKid({from: null, stationChefCleared: true})],
		{before: stations([]), after: stations([toOther])},
		{caller: {kind: 'user'}, mover: 'the chef', sousChefReport: null},
	);
	expect(note?.body).toContain(
		'This space is no longer a station chef: a child space runs no station.',
	);
	expect(note?.body).toContain('(had no parent)');
});
