import {expect, test} from 'bun:test';
import {
	describeChildRefusal,
	describeMoveOutcome,
	describeMoveRefusal,
	describeOrdinaryOpen,
	describePromotion,
	describePromotionRefusal,
} from './supervise-format.ts';

// The rail at its default width cuts its header at about 40 columns, so the
// header leads with the key and the rest goes to the error list.
test('an open that could not tell an epic says so in a header the rail has room for, and in full', () => {
	const notice = describeOrdinaryOpen('epic-unknown', 'STA-123');
	expect(notice?.header.startsWith('STA-123')).toBe(true);
	expect(notice!.header.length).toBeLessThanOrEqual(40);
	expect(notice?.detail).toBe(
		"Pappardelle couldn't tell whether STA-123 is an epic, so it opened as an ordinary space. `pappardelle station-chef STA-123` makes it a station chef",
	);
	expect(describeOrdinaryOpen('plain', 'STA-123')).toBe(null);
});

test("a refused child open points at space_reparent for a space that is another's or has none", () => {
	const names = {parent: 'STA-5', child: 'STA-2'};
	expect(
		describeChildRefusal({kind: 'child-of-another', parent: 'STA-1'}, names),
	).toBe('STA-2 is a child space of STA-1; space_reparent moves it');
	expect(describeChildRefusal({kind: 'already-a-space'}, names)).toBe(
		'STA-2 already has a space of its own, opened under no parent; space_reparent adopts it under STA-5',
	);
});

test('a refused move names what keeps stations one level deep', () => {
	expect(
		describeMoveRefusal(
			{
				kind: 'child-is-parent',
				children: [
					{key: 'STA-2', open: true},
					{key: 'STA-3', open: false},
				],
			},
			{key: 'STA-1', to: 'STA-5'},
		),
	).toBe(
		"STA-1 has child spaces of its own (STA-2, STA-3 (closed)), so it can't become one; move or detach them first",
	);
	expect(
		describeMoveRefusal(
			{kind: 'parent-is-child', grandparent: 'STA-1'},
			{key: 'STA-3', to: 'STA-2'},
		),
	).toBe(
		"STA-2 is a child space of STA-1, and a child space can't have children",
	);
	expect(
		describeMoveRefusal({kind: 'not-a-parent'}, {key: null, to: 'STA-5'}),
	).toBe(
		'Only the chef, the sous-chef or a space that runs a station (a station chef, a partner agent, a space with child spaces) moves spaces',
	);
	expect(
		describeMoveRefusal({kind: 'no-space'}, {key: 'STA-3', to: 'STA-5'}),
	).toBe('No space STA-3; open it under STA-5 with space_open');
	expect(
		describeMoveRefusal({kind: 'no-space'}, {key: 'STA-3', to: null}),
	).toBe('No space STA-3, and no parent recorded for it to detach from');
	expect(
		describeMoveRefusal(
			{kind: 'git-failed', failure: 'git exited 128'},
			{key: 'STA-3', to: 'STA-5'},
		),
	).toBe("git could not read STA-5's worktree (git exited 128)");
});

test('a move says where each space went, what the tracker now has, and what its branch carries', () => {
	const from = {
		key: 'STA-2',
		parent: 'STA-1',
		kind: 'space',
		baseBranch: 'sd-a',
	} as const;
	const to = {
		key: 'STA-2',
		parent: 'STA-5',
		kind: 'space',
		baseBranch: 'sd-b',
	} as const;
	expect(
		describeMoveOutcome(
			{
				kind: 'moved',
				key: 'STA-2',
				from,
				to,
				trackerParent: {kind: 'set', was: 'STA-1'},
				stationChefCleared: true,
				carried: {count: 1, oldBase: 'sd-a', newBase: 'sd-b'},
			},
			'STA-5',
		),
	).toBe(
		"STA-2 moved under STA-5 (was under STA-1); its tracker parent is now STA-5; it is no longer a station chef. STA-2's branch carries 1 commit from sd-a that sd-b lacks; rebase it onto sd-b.",
	);
	expect(
		describeMoveOutcome(
			{
				kind: 'moved',
				key: 'STA-2',
				from,
				to: null,
				trackerParent: {kind: 'untouched'},
				stationChefCleared: false,
				carried: null,
			},
			null,
		),
	).toBe('STA-2 detached from STA-1');
	expect(
		describeMoveOutcome(
			{
				kind: 'failed',
				key: 'STA-2',
				reason: {
					kind: 'changed-meanwhile',
					trackerParent: {kind: 'set', was: null},
				},
			},
			'STA-5',
		),
	).toBe(
		'STA-2 was not moved: its station changed while it was being moved, so run this again to see why. Its tracker parent is already STA-5 (it had none)',
	);
	expect(
		describeMoveOutcome(
			{
				kind: 'failed',
				key: 'STA-2',
				reason: {
					kind: 'changed-meanwhile',
					trackerParent: {kind: 'set', was: 'STA-1'},
				},
			},
			'STA-5',
		),
	).toBe(
		'STA-2 was not moved: its station changed while it was being moved, so run this again to see why. Its tracker parent is already STA-5 (it was STA-1)',
	);
	expect(
		describeMoveOutcome(
			{
				kind: 'failed',
				key: 'STA-2',
				reason: {kind: 'tracker-failed', detail: 'locked'},
			},
			'STA-5',
		),
	).toBe(
		"The tracker did not take STA-5 as STA-2's parent (locked), so STA-2 was not moved",
	);
	expect(describeMoveOutcome({kind: 'unchanged', key: 'STA-2'}, 'STA-5')).toBe(
		'STA-2 is already under STA-5',
	);
	expect(describeMoveOutcome({kind: 'unchanged', key: 'STA-2'}, null)).toBe(
		'STA-2 has no parent already',
	);
});

test('a promote says what the tracker and the mark became, and how to promote a child', () => {
	expect(
		describePromotion(
			{
				kind: 'promoted',
				epic: {
					kind: 'no-type',
					how: "Linear has no epic type, so STA-3's issue is unchanged",
				},
				stationChef: 'already',
			},
			'STA-3',
		),
	).toBe(
		"Linear has no epic type, so STA-3's issue is unchanged; STA-3 was already a station chef",
	);
	expect(
		describePromotionRefusal({kind: 'mark', reason: 'child'}, 'STA-2'),
	).toBe(
		"STA-2 is a child space, and a child space can't be a station chef; detach it first with space_reparent",
	);
});
