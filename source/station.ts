// Who supervises whom. A space opened under a parent is that parent's to
// answer, relay and close while the parent is open, and main's otherwise.
// Every rule about that relation is here, over one reading of it.

import type {SpaceParent} from './space-parents.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';

export type Stations = {
	open: ReadonlySet<string>;
	starting: ReadonlySet<string>;
	/** Every recorded link by child key, whether its spaces are open or closed. */
	parents: ReadonlyMap<string, SpaceParent>;
};

export const NO_STATIONS: Stations = {
	open: new Set(),
	starting: new Set(),
	parents: new Map(),
};

type Ruling<Reason> = {kind: 'allowed'} | {kind: 'refused'; reason: Reason};

/**
 * The recorded parent, while it is open. A partner agent is permanent: it is
 * never opened or closed, so it is its children's parent for good.
 */
export function parentOf(stations: Stations, key: string): string | null {
	const link = stations.parents.get(key);
	if (!link) return null;
	return link.kind === 'partner' || stations.open.has(link.parent)
		? link.parent
		: null;
}

/** The one space that may answer and relay a space's prompts. */
export function supervisorOf(stations: Stations, key: string): string {
	return parentOf(stations, key) ?? MAIN_WORKTREE_KEY;
}

/** The open spaces a supervisor covers. */
export function stationOf(stations: Stations, supervisor: string): string[] {
	return [...stations.open].filter(
		key => supervisorOf(stations, key) === supervisor,
	);
}

/**
 * A parent's children that are open or starting. A starting child counts, or
 * its parent could close while idow is still setting it up.
 */
export function childrenOf(stations: Stations, parent: string): string[] {
	return [...stations.parents.values()]
		.filter(
			link =>
				link.parent === parent &&
				(stations.open.has(link.key) || stations.starting.has(link.key)),
		)
		.map(link => link.key);
}

export type LeadRefusal = 'main' | 'child';

/**
 * Whether a space may have children. Stations are one level deep, and a
 * child stays a child while its parent is closed, since that parent may
 * reopen.
 */
export function mayLeadStation(
	stations: Stations,
	key: string,
): Ruling<LeadRefusal> {
	if (key === MAIN_WORKTREE_KEY) return {kind: 'refused', reason: 'main'};
	if (stations.parents.has(key)) return {kind: 'refused', reason: 'child'};
	return {kind: 'allowed'};
}

/** Who runs a supervision verb: the chef, a schedule's timer, or a space's agent. */
export type Caller =
	| {kind: 'user'}
	| {kind: 'timer'; id: string}
	| {kind: 'space'; key: string};

/**
 * Whether `caller` may act for the space `key`. A space's agent acts for its
 * own space only; the chef, a timer and main act for any.
 */
export function actsFor(caller: Caller, key: string): boolean {
	return (
		caller.kind !== 'space' ||
		caller.key === MAIN_WORKTREE_KEY ||
		caller.key === key
	);
}

export type ParentKind = SpaceParent['kind'];

export type ChildAdmission = {
	opener: Caller;
	parent: string;
	/** A partner agent is in no registry: the config names it. */
	parentKind: ParentKind;
	child: string;
	/** Whether the child's key has a space already, open or closed. */
	childHasSpace: boolean;
};

export type ChildRefusal =
	| {kind: 'not-own-space'}
	| {kind: 'parent-is-main'}
	| {kind: 'parent-not-open'}
	| {kind: 'parent-is-child'}
	| {kind: 'child-is-parent'}
	| {kind: 'child-of-another'; parent: string}
	| {kind: 'already-a-space'}
	| {kind: 'not-tracker-child'};

const PARENT_REFUSALS = {
	main: {kind: 'parent-is-main'},
	child: {kind: 'parent-is-child'},
} as const satisfies Record<LeadRefusal, ChildRefusal>;

/**
 * Whether `child` may open as a child space of `parent`. A child already
 * linked to that parent is admitted without asking the tracker again, so a
 * retry after a failed open and a reopen both pass. One with no link yet is
 * `unlinked`: under a space it takes the parent only as the tracker has it
 * (`mayLinkChild`), and under a partner, which has no issue, as it is.
 */
export function admitChild(
	stations: Stations,
	{opener, parent, parentKind, child, childHasSpace}: ChildAdmission,
):
	| {kind: 'linked'; link: SpaceParent}
	| {kind: 'unlinked'}
	| {kind: 'refused'; reason: ChildRefusal} {
	const refused = (reason: ChildRefusal) =>
		({kind: 'refused', reason}) as const;
	if (!actsFor(opener, parent)) return refused({kind: 'not-own-space'});
	const taken = mayTake(stations, {parent, parentKind, child});
	if (taken.kind === 'refused') return taken;
	const link = stations.parents.get(child);
	if (link) {
		return link.parent === parent
			? {kind: 'linked', link}
			: refused({kind: 'child-of-another', parent: link.parent});
	}

	return childHasSpace
		? refused({kind: 'already-a-space'})
		: {kind: 'unlinked'};
}

type Taking = {parent: string; parentKind: ParentKind; child: string};

type TakeRefusal = Extract<
	ChildRefusal,
	{
		kind:
			| 'parent-is-main'
			| 'parent-not-open'
			| 'parent-is-child'
			| 'child-is-parent';
	}
>;

/** Whether `parent` may have `child` under it, with stations kept one level deep. */
function mayTake(
	stations: Stations,
	{parent, parentKind, child}: Taking,
): Ruling<TakeRefusal> {
	const refused = (reason: TakeRefusal) => ({kind: 'refused', reason}) as const;
	const lead = mayLeadStation(stations, parent);
	if (lead.kind === 'refused') return refused(PARENT_REFUSALS[lead.reason]);
	if (parentKind === 'space' && !stations.open.has(parent))
		return refused({kind: 'parent-not-open'});
	if (isRecordedParent(stations, child))
		return refused({kind: 'child-is-parent'});
	return {kind: 'allowed'};
}

/** Whether any link, its child open or closed, names `key` as the parent. */
export function isRecordedParent(stations: Stations, key: string): boolean {
	return [...stations.parents.values()].some(link => link.parent === key);
}

export type MoveCallerRefusal = {kind: 'not-a-parent'};

/**
 * Whether `caller` may move spaces between stations. The chef, main and a
 * space that runs a station may, and any of them may move any space: the chef
 * wanted parents to rearrange the kitchen, not only their own stations.
 */
export function mayMoveSpaces(
	caller: Caller,
	callerIs: {stationChef: boolean; partner: boolean},
	stations: Stations,
): Ruling<MoveCallerRefusal> {
	if (caller.kind === 'user') return {kind: 'allowed'};
	if (
		caller.kind === 'space' &&
		(caller.key === MAIN_WORKTREE_KEY ||
			callerIs.stationChef ||
			callerIs.partner ||
			isRecordedParent(stations, caller.key))
	)
		return {kind: 'allowed'};
	return {kind: 'refused', reason: {kind: 'not-a-parent'}};
}

/** A space or partner agent a space is opened or moved under. */
export type NamedParent = {key: string; kind: ParentKind};

export type MoveRequest = {
	target: string;
	/** Null detaches the target from its parent. */
	to: NamedParent | null;
	/** Whether the target's key has a space, open or closed. */
	targetHasSpace: boolean;
	/** A partner agent is in no registry: the config names it. */
	targetIsPartner: boolean;
};

export type MoveRefusal =
	| {kind: 'target-is-main'}
	| {kind: 'target-is-partner'}
	| {kind: 'target-starting'}
	| {kind: 'no-space'}
	| {kind: 'own-parent'}
	| {kind: 'parent-is-main'}
	| {kind: 'parent-not-open'}
	| {kind: 'parent-is-child'; grandparent: string}
	| {
			kind: 'child-is-parent';
			children: Array<{key: string; open: boolean}>;
	  };

export type MovePlan =
	| {kind: 'move'; from: SpaceParent | null}
	| {kind: 'unchanged'}
	| {kind: 'refused'; reason: MoveRefusal};

/**
 * What moving `target` to `to` would do. A detach needs only the link, so a
 * child whose first open failed before its space was made can still be let
 * go. A space still being set up is left alone, as a close leaves it.
 */
export function planMove(
	stations: Stations,
	{target, to, targetHasSpace, targetIsPartner}: MoveRequest,
): MovePlan {
	const refused = (reason: MoveRefusal) => ({kind: 'refused', reason}) as const;
	if (target === MAIN_WORKTREE_KEY) return refused({kind: 'target-is-main'});
	if (targetIsPartner) return refused({kind: 'target-is-partner'});
	if (stations.starting.has(target)) return refused({kind: 'target-starting'});
	const from = stations.parents.get(target) ?? null;
	if (to === null) {
		if (from) return {kind: 'move', from};
		return targetHasSpace ? {kind: 'unchanged'} : refused({kind: 'no-space'});
	}

	if (to.key === target) return refused({kind: 'own-parent'});
	if (!targetHasSpace) return refused({kind: 'no-space'});
	if (from?.parent === to.key && from.kind === to.kind)
		return {kind: 'unchanged'};
	const taken = mayTake(stations, {
		parent: to.key,
		parentKind: to.kind,
		child: target,
	});
	if (taken.kind === 'allowed') return {kind: 'move', from};
	switch (taken.reason.kind) {
		case 'parent-is-child': {
			return refused({
				kind: 'parent-is-child',
				grandparent: stations.parents.get(to.key)!.parent,
			});
		}

		case 'child-is-parent': {
			return refused({
				kind: 'child-is-parent',
				children: [...stations.parents.values()]
					.filter(link => link.parent === target)
					.map(link => ({
						key: link.key,
						open:
							stations.open.has(link.key) || stations.starting.has(link.key),
					})),
			});
		}

		case 'parent-is-main':
		case 'parent-not-open': {
			return refused({kind: taken.reason.kind});
		}
	}
}

/**
 * Whether an unlinked child may be linked to `parent`: its issue has to be a
 * child of the parent's issue, as the tracker reports it.
 */
export function mayLinkChild(
	parent: string,
	trackerParent: string | null,
): Ruling<ChildRefusal> {
	return trackerParent === parent
		? {kind: 'allowed'}
		: {kind: 'refused', reason: {kind: 'not-tracker-child'}};
}

export type SettleRefusal = {kind: 'not-supervisor'; supervisor: string};

/**
 * Whether `caller` may answer or relay `target`'s prompt. The relayer of the
 * target's relay may still settle it after the supervisor changed: main holds
 * a relay it asked the chef about when the child's parent reopens, and hears
 * from its answer when the prompt ended in the space meanwhile.
 */
export function maySettle(
	caller: Caller,
	target: string,
	stations: Stations,
	relay: {relayer: string} | null,
): Ruling<SettleRefusal> {
	if (caller.kind !== 'space') return {kind: 'allowed'};
	const supervisor = supervisorOf(stations, target);
	return caller.key === supervisor || caller.key === relay?.relayer
		? {kind: 'allowed'}
		: {kind: 'refused', reason: {kind: 'not-supervisor', supervisor}};
}

/**
 * The space a relay run by `caller` is recorded for. The chef has no dialog
 * of its own to mirror a prompt into, so a relay it runs is main's.
 */
export function relayerOf(caller: Caller): string {
	return caller.kind === 'space' ? caller.key : MAIN_WORKTREE_KEY;
}

export type RelayRefusal =
	| SettleRefusal
	| {kind: 'relay-held'; relayer: string};

export type OpenRelay = {
	relayer: string;
	/** Whether the config names the relayer as a partner agent. */
	relayerIsPartner: boolean;
};

/**
 * Whether a relay's dialog can still be up. A space that closed has none,
 * though the relay's row can outlive it. A partner agent is never open: the
 * config names it, or the links under it once it is taken out of `agents:`.
 */
const mayHaveDialog = (
	stations: Stations,
	{relayer, relayerIsPartner}: OpenRelay,
) =>
	relayer === MAIN_WORKTREE_KEY ||
	relayerIsPartner ||
	stations.open.has(relayer) ||
	[...stations.parents.values()].some(
		link => link.kind === 'partner' && link.parent === relayer,
	);

/**
 * Whether `caller` may relay `target`'s prompt. An open relay stays its
 * relayer's after the supervisor changed: the chef may be answering it in
 * that relayer's dialog, and a second relay would take the answer from it.
 */
export function mayRelay(
	caller: Caller,
	target: string,
	stations: Stations,
	openRelay: OpenRelay | null,
): Ruling<RelayRefusal> {
	const settle = maySettle(caller, target, stations, openRelay);
	if (settle.kind === 'refused') return settle;
	return openRelay !== null &&
		openRelay.relayer !== relayerOf(caller) &&
		mayHaveDialog(stations, openRelay)
		? {
				kind: 'refused',
				reason: {kind: 'relay-held', relayer: openRelay.relayer},
			}
		: {kind: 'allowed'};
}

export type HoldRefusal = {kind: 'holds-are-the-chefs'};

/**
 * Whether `caller` may approve or dismiss a hold. A hold is what leaves a
 * space for the chef, so no parent resolves one, its own children's included.
 */
export function mayResolveHold(caller: Caller): Ruling<HoldRefusal> {
	return caller.kind === 'space' && caller.key !== MAIN_WORKTREE_KEY
		? {kind: 'refused', reason: {kind: 'holds-are-the-chefs'}}
		: {kind: 'allowed'};
}
