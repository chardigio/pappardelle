import {expect, test} from 'bun:test';
import {
	actsFor,
	admitChild,
	childrenOf,
	isRecordedParent,
	mayLeadStation,
	mayLinkChild,
	mayMoveSpaces,
	mayRelay,
	mayResolveHold,
	maySettle,
	parentOf,
	planMove,
	stationOf,
	supervisorOf,
	type ChildAdmission,
	type MoveRequest,
	type Stations,
} from './station.ts';

/**
 * EPIC-1 is open with an open child (KID-1), a starting one (KID-2) and a
 * closed one (KID-3). EPIC-2 is closed and its child ORPHAN-1 is open. SOLO-1
 * is an open space with no parent.
 */
function kitchen(): Stations {
	const links = [
		['KID-1', 'EPIC-1'],
		['KID-2', 'EPIC-1'],
		['KID-3', 'EPIC-1'],
		['ORPHAN-1', 'EPIC-2'],
	] as const;
	return {
		open: new Set(['EPIC-1', 'KID-1', 'ORPHAN-1', 'SOLO-1']),
		starting: new Set(['KID-2']),
		parents: new Map(
			links.map(([key, parent]) => [
				key,
				{key, parent, kind: 'space', baseBranch: parent},
			]),
		),
	};
}

const space = (key: string) => ({kind: 'space', key}) as const;

test('a space has its recorded parent only while that parent is open', () => {
	expect(parentOf(kitchen(), 'KID-1')).toBe('EPIC-1');
	expect(parentOf(kitchen(), 'ORPHAN-1')).toBe(null);
	expect(parentOf(kitchen(), 'SOLO-1')).toBe(null);
});

test('a space is supervised by its open parent, else by main', () => {
	expect(supervisorOf(kitchen(), 'KID-1')).toBe('EPIC-1');
	expect(supervisorOf(kitchen(), 'ORPHAN-1')).toBe('main');
	expect(supervisorOf(kitchen(), 'EPIC-1')).toBe('main');
});

test("main's station omits children and includes a child whose parent is closed", () => {
	expect(stationOf(kitchen(), 'main').sort()).toStrictEqual([
		'EPIC-1',
		'ORPHAN-1',
		'SOLO-1',
	]);
});

test("a parent's station is its open children", () => {
	expect(stationOf(kitchen(), 'EPIC-1')).toStrictEqual(['KID-1']);
	expect(stationOf(kitchen(), 'SOLO-1')).toStrictEqual([]);
});

test("a parent's children are the open and the starting ones", () => {
	expect(childrenOf(kitchen(), 'EPIC-1').sort()).toStrictEqual([
		'KID-1',
		'KID-2',
	]);
	expect(childrenOf(kitchen(), 'SOLO-1')).toStrictEqual([]);
});

test('main and a child cannot lead a station, whether or not the parent is open', () => {
	expect(mayLeadStation(kitchen(), 'SOLO-1')).toStrictEqual({kind: 'allowed'});
	expect(mayLeadStation(kitchen(), 'EPIC-1')).toStrictEqual({kind: 'allowed'});
	expect(mayLeadStation(kitchen(), 'main')).toStrictEqual({
		kind: 'refused',
		reason: 'main',
	});
	expect(mayLeadStation(kitchen(), 'KID-1')).toStrictEqual({
		kind: 'refused',
		reason: 'child',
	});
	expect(mayLeadStation(kitchen(), 'ORPHAN-1')).toStrictEqual({
		kind: 'refused',
		reason: 'child',
	});
});

/** EPIC-1 opening NEW-1, an issue that has no space yet. */
const admission = (rest: Partial<ChildAdmission> = {}): ChildAdmission => ({
	opener: space('EPIC-1'),
	parent: 'EPIC-1',
	parentKind: 'space',
	child: 'NEW-1',
	childHasSpace: false,
	...rest,
});

const refusal = (rest: Partial<ChildAdmission>) => {
	const admitted = admitChild(kitchen(), admission(rest));
	return admitted.kind === 'refused' ? admitted.reason : admitted;
};

test('a space may open an issue with no space yet as its child, left to the tracker', () => {
	expect(admitChild(kitchen(), admission())).toStrictEqual({kind: 'unlinked'});
});

test('a space that never had children may open its first', () => {
	expect(
		admitChild(
			kitchen(),
			admission({opener: space('SOLO-1'), parent: 'SOLO-1'}),
		),
	).toStrictEqual({kind: 'unlinked'});
});

test("a space's agent acts for its own space only; the chef, a timer and main act for any", () => {
	expect(actsFor(space('SOLO-1'), 'SOLO-1')).toBe(true);
	expect(actsFor(space('SOLO-1'), 'EPIC-1')).toBe(false);
	expect(actsFor(space('main'), 'EPIC-1')).toBe(true);
	expect(actsFor({kind: 'user'}, 'EPIC-1')).toBe(true);
	expect(actsFor({kind: 'timer', id: 'nightly'}, 'EPIC-1')).toBe(true);
});

test('a space may name only itself as the parent', () => {
	expect(refusal({opener: space('SOLO-1')})).toStrictEqual({
		kind: 'not-own-space',
	});
});

test('the chef and main may name any parent', () => {
	expect(
		admitChild(kitchen(), admission({opener: {kind: 'user'}})),
	).toStrictEqual({kind: 'unlinked'});
	expect(
		admitChild(kitchen(), admission({opener: space('main')})),
	).toStrictEqual({kind: 'unlinked'});
});

test('main is never a parent', () => {
	expect(refusal({opener: {kind: 'user'}, parent: 'main'})).toStrictEqual({
		kind: 'parent-is-main',
	});
});

test('a parent that is not open admits no child', () => {
	expect(refusal({opener: {kind: 'user'}, parent: 'EPIC-2'})).toStrictEqual({
		kind: 'parent-not-open',
	});
});

test('a child cannot open children', () => {
	expect(refusal({opener: space('KID-1'), parent: 'KID-1'})).toStrictEqual({
		kind: 'parent-is-child',
	});
});

test('a space with children of its own cannot become a child', () => {
	expect(
		refusal({
			opener: space('SOLO-1'),
			parent: 'SOLO-1',
			child: 'EPIC-2',
			childHasSpace: true,
		}),
	).toStrictEqual({kind: 'child-is-parent'});
});

test("another parent's child is not adopted", () => {
	expect(refusal({child: 'ORPHAN-1', childHasSpace: true})).toStrictEqual({
		kind: 'child-of-another',
		parent: 'EPIC-2',
	});
});

test('a space opened under no parent is not adopted', () => {
	expect(refusal({child: 'SOLO-1', childHasSpace: true})).toStrictEqual({
		kind: 'already-a-space',
	});
});

test("an unlinked issue takes a parent only as a tracker child of the parent's issue", () => {
	expect(mayLinkChild('EPIC-1', 'EPIC-1')).toStrictEqual({kind: 'allowed'});
	for (const trackerParent of ['EPIC-2', null])
		expect(mayLinkChild('EPIC-1', trackerParent)).toStrictEqual({
			kind: 'refused',
			reason: {kind: 'not-tracker-child'},
		});
});

// A retry after a failed open and a reopen both find the link already there.
// By then the space exists, and the tracker may be down or have moved the
// issue, so it is not asked.
test('a child already linked to the parent is admitted again on its link', () => {
	for (const child of ['KID-2', 'KID-3'])
		expect(
			admitChild(kitchen(), admission({child, childHasSpace: true})),
		).toStrictEqual({
			kind: 'linked',
			link: {key: child, parent: 'EPIC-1', kind: 'space', baseBranch: 'EPIC-1'},
		});
});

test('a link passes none of the other rules by', () => {
	expect(refusal({child: 'KID-2', opener: space('SOLO-1')})).toStrictEqual({
		kind: 'not-own-space',
	});
	expect(
		refusal({opener: {kind: 'user'}, parent: 'EPIC-2', child: 'ORPHAN-1'}),
	).toStrictEqual({kind: 'parent-not-open'});
});

test('the chef and a timer settle any prompt', () => {
	for (const caller of [{kind: 'user'}, {kind: 'timer', id: 't1'}] as const)
		expect(maySettle(caller, 'KID-1', kitchen(), null)).toStrictEqual({
			kind: 'allowed',
		});
});

test("a parent settles its children's prompts, and nobody else's", () => {
	expect(maySettle(space('EPIC-1'), 'KID-1', kitchen(), null)).toStrictEqual({
		kind: 'allowed',
	});
	expect(maySettle(space('EPIC-1'), 'SOLO-1', kitchen(), null)).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'not-supervisor', supervisor: 'main'},
	});
});

test("main, a sibling and the child itself cannot settle a child's prompt", () => {
	for (const caller of ['main', 'SOLO-1', 'KID-1'])
		expect(maySettle(space(caller), 'KID-1', kitchen(), null)).toStrictEqual({
			kind: 'refused',
			reason: {kind: 'not-supervisor', supervisor: 'EPIC-1'},
		});
});

test('main settles the prompts of a space with no open parent', () => {
	for (const target of ['SOLO-1', 'EPIC-1', 'ORPHAN-1'])
		expect(maySettle(space('main'), target, kitchen(), null)).toStrictEqual({
			kind: 'allowed',
		});
});

// Main relayed ORPHAN-1's question while its parent was closed, and the
// parent reopened before the chef answered.
test('the relayer of an open relay may still settle it', () => {
	const reopened = kitchen();
	const stations = {...reopened, open: new Set([...reopened.open, 'EPIC-2'])};
	expect(maySettle(space('main'), 'ORPHAN-1', stations, null)).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'not-supervisor', supervisor: 'EPIC-2'},
	});
	expect(
		maySettle(space('main'), 'ORPHAN-1', stations, {relayer: 'main'}),
	).toStrictEqual({kind: 'allowed'});
	expect(
		maySettle(space('SOLO-1'), 'ORPHAN-1', stations, {relayer: 'main'}).kind,
	).toBe('refused');
});

test("an open relay is its relayer's alone to relay again", () => {
	const reopened = kitchen();
	const stations = {...reopened, open: new Set([...reopened.open, 'EPIC-2'])};
	const held = {relayer: 'main', relayerIsPartner: false};
	expect(mayRelay(space('EPIC-2'), 'ORPHAN-1', stations, held)).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'relay-held', relayer: 'main'},
	});
	expect(mayRelay(space('main'), 'ORPHAN-1', stations, held)).toStrictEqual({
		kind: 'allowed',
	});
	expect(mayRelay(space('EPIC-2'), 'ORPHAN-1', stations, null)).toStrictEqual({
		kind: 'allowed',
	});
	// A relay the chef runs is main's, so it would replace the parent's too.
	expect(
		mayRelay({kind: 'user'}, 'KID-1', kitchen(), {
			relayer: 'EPIC-1',
			relayerIsPartner: false,
		}),
	).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'relay-held', relayer: 'EPIC-1'},
	});
});

test('a relay whose relayer closed no longer blocks another', () => {
	const relay = (
		relayer: string,
		stations = kitchen(),
		relayerIsPartner = false,
	) =>
		mayRelay(space('main'), 'ORPHAN-1', stations, {relayer, relayerIsPartner})
			.kind;
	expect(relay('EPIC-2')).toBe('allowed');
	expect(relay('EPIC-1')).toBe('refused');
	// A partner agent is never open. One whose last child moved away is known
	// by the config, and one taken out of it by its children.
	expect(relay('ops', kitchen(), true)).toBe('refused');
	expect(relay('ops', partnerKitchen())).toBe('refused');
});

test("a relay outside the caller's station is refused as an answer is", () => {
	expect(mayRelay(space('SOLO-1'), 'KID-1', kitchen(), null)).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'not-supervisor', supervisor: 'EPIC-1'},
	});
});

test('only the chef, a timer and main resolve holds', () => {
	for (const caller of [
		{kind: 'user'},
		{kind: 'timer', id: 't1'},
		space('main'),
	] as const)
		expect(mayResolveHold(caller)).toStrictEqual({kind: 'allowed'});
	for (const caller of ['EPIC-1', 'KID-1', 'SOLO-1'])
		expect(mayResolveHold(space(caller))).toStrictEqual({
			kind: 'refused',
			reason: {kind: 'holds-are-the-chefs'},
		});
});

/** The kitchen with TASK-1 open under the partner agent ops, which no registry lists. */
function partnerKitchen(): Stations {
	const stations = kitchen();
	return {
		...stations,
		open: new Set([...stations.open, 'TASK-1']),
		parents: new Map(stations.parents).set('TASK-1', {
			key: 'TASK-1',
			parent: 'ops',
			kind: 'partner',
		}),
	};
}

test("a partner agent supervises its children though it is never open, and they leave main's station", () => {
	const stations = partnerKitchen();
	expect(parentOf(stations, 'TASK-1')).toBe('ops');
	expect(supervisorOf(stations, 'TASK-1')).toBe('ops');
	expect(stationOf(stations, 'ops')).toStrictEqual(['TASK-1']);
	expect(stationOf(stations, 'main')).not.toContain('TASK-1');
	expect(childrenOf(stations, 'ops')).toStrictEqual(['TASK-1']);
	expect(maySettle(space('ops'), 'TASK-1', stations, null)).toStrictEqual({
		kind: 'allowed',
	});
	expect(maySettle(space('main'), 'TASK-1', stations, null)).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'not-supervisor', supervisor: 'ops'},
	});
});

test('a partner agent takes a child without being open, and only under itself', () => {
	const underOps = admission({
		opener: space('ops'),
		parent: 'ops',
		parentKind: 'partner',
	});
	expect(admitChild(kitchen(), underOps)).toStrictEqual({kind: 'unlinked'});
	expect(
		admitChild(kitchen(), {...underOps, parentKind: 'space'}),
	).toStrictEqual({kind: 'refused', reason: {kind: 'parent-not-open'}});
	expect(
		admitChild(kitchen(), {...underOps, opener: space('SOLO-1')}),
	).toStrictEqual({kind: 'refused', reason: {kind: 'not-own-space'}});
	expect(
		admitChild(partnerKitchen(), {
			...underOps,
			child: 'TASK-1',
			childHasSpace: true,
		}),
	).toStrictEqual({
		kind: 'linked',
		link: {key: 'TASK-1', parent: 'ops', kind: 'partner'},
	});
});

test("a partner agent's child opens no children of its own", () => {
	expect(mayLeadStation(partnerKitchen(), 'TASK-1')).toStrictEqual({
		kind: 'refused',
		reason: 'child',
	});
});

test('a space is a parent while any link names it, its children open or closed', () => {
	expect(isRecordedParent(kitchen(), 'EPIC-1')).toBe(true);
	expect(isRecordedParent(kitchen(), 'EPIC-2')).toBe(true);
	expect(isRecordedParent(kitchen(), 'SOLO-1')).toBe(false);
	expect(isRecordedParent(kitchen(), 'KID-1')).toBe(false);
});

const plain = {stationChef: false, partner: false};

test('the chef, main and any parent move spaces', () => {
	for (const caller of [
		{kind: 'user'},
		space('main'),
		space('EPIC-2'),
	] as const)
		expect(mayMoveSpaces(caller, plain, kitchen())).toStrictEqual({
			kind: 'allowed',
		});
	expect(
		mayMoveSpaces(space('SOLO-1'), {...plain, stationChef: true}, kitchen()),
	).toStrictEqual({kind: 'allowed'});
	expect(
		mayMoveSpaces(space('ops'), {...plain, partner: true}, kitchen()),
	).toStrictEqual({kind: 'allowed'});
});

test('a worker, a child and a timer move no space', () => {
	const refused = {kind: 'refused', reason: {kind: 'not-a-parent'}} as const;
	expect(mayMoveSpaces(space('SOLO-1'), plain, kitchen())).toStrictEqual(
		refused,
	);
	expect(mayMoveSpaces(space('KID-1'), plain, kitchen())).toStrictEqual(
		refused,
	);
	expect(
		mayMoveSpaces({kind: 'timer', id: 't1'}, plain, kitchen()),
	).toStrictEqual(refused);
});

const move = (rest: Partial<MoveRequest> = {}): MoveRequest => ({
	target: 'SOLO-1',
	to: {key: 'EPIC-1', kind: 'space'},
	targetHasSpace: true,
	targetIsPartner: false,
	...rest,
});

test('a child moves to another parent, a space or a partner', () => {
	expect(planMove(kitchen(), move({target: 'ORPHAN-1'}))).toStrictEqual({
		kind: 'move',
		from: {
			key: 'ORPHAN-1',
			parent: 'EPIC-2',
			kind: 'space',
			baseBranch: 'EPIC-2',
		},
	});
	expect(
		planMove(
			kitchen(),
			move({target: 'KID-3', to: {key: 'ops', kind: 'partner'}}),
		),
	).toStrictEqual({
		kind: 'move',
		from: {key: 'KID-3', parent: 'EPIC-1', kind: 'space', baseBranch: 'EPIC-1'},
	});
});

test('a space with no parent is adopted', () => {
	expect(planMove(kitchen(), move())).toStrictEqual({kind: 'move', from: null});
});

test('a child is detached, whether or not its space was ever made', () => {
	expect(planMove(kitchen(), move({target: 'KID-3', to: null}))).toStrictEqual({
		kind: 'move',
		from: {key: 'KID-3', parent: 'EPIC-1', kind: 'space', baseBranch: 'EPIC-1'},
	});
	expect(
		planMove(
			kitchen(),
			move({target: 'KID-3', to: null, targetHasSpace: false}),
		),
	).toMatchObject({kind: 'move'});
});

test('a space already where it is asked to go is unchanged', () => {
	expect(planMove(kitchen(), move({target: 'KID-1'}))).toStrictEqual({
		kind: 'unchanged',
	});
	expect(planMove(kitchen(), move({to: null}))).toStrictEqual({
		kind: 'unchanged',
	});
});

test('main, a partner and a space still being set up are never moved', () => {
	const refusal = (request: MoveRequest) => {
		const plan = planMove(kitchen(), request);
		return plan.kind === 'refused' ? plan.reason.kind : plan.kind;
	};

	expect(refusal(move({target: 'main'}))).toBe('target-is-main');
	expect(refusal(move({target: 'ops', targetIsPartner: true}))).toBe(
		'target-is-partner',
	);
	expect(refusal(move({target: 'KID-2', to: null}))).toBe('target-starting');
	expect(refusal(move({target: 'SOLO-9', targetHasSpace: false}))).toBe(
		'no-space',
	);
	expect(
		refusal(move({target: 'SOLO-9', to: null, targetHasSpace: false})),
	).toBe('no-space');
	expect(refusal(move({target: 'EPIC-1'}))).toBe('own-parent');
});

test('a move keeps stations one level deep', () => {
	expect(
		planMove(kitchen(), move({to: {key: 'main', kind: 'space'}})),
	).toStrictEqual({kind: 'refused', reason: {kind: 'parent-is-main'}});
	expect(
		planMove(kitchen(), move({to: {key: 'KID-1', kind: 'space'}})),
	).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'parent-is-child', grandparent: 'EPIC-1'},
	});
	expect(
		planMove(kitchen(), move({to: {key: 'EPIC-2', kind: 'space'}})),
	).toStrictEqual({kind: 'refused', reason: {kind: 'parent-not-open'}});
	expect(
		planMove(
			kitchen(),
			move({target: 'EPIC-1', to: {key: 'SOLO-1', kind: 'space'}}),
		),
	).toStrictEqual({
		kind: 'refused',
		reason: {
			kind: 'child-is-parent',
			children: [
				{key: 'KID-1', open: true},
				{key: 'KID-2', open: true},
				{key: 'KID-3', open: false},
			],
		},
	});
});

test('a partner takes a child whatever is open', () => {
	expect(
		planMove(kitchen(), move({to: {key: 'ops', kind: 'partner'}})),
	).toStrictEqual({kind: 'move', from: null});
});
