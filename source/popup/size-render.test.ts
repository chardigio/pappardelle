import {test, expect} from 'bun:test';
import {teardown} from '../../test/helpers/teardown.ts';
import React from 'react';
import {render} from '../../test/helpers/render.ts';
import {pickingTracker, plainTracker} from '../../test/helpers/trackers.ts';
import {until} from '../../test/helpers/wait.ts';
import CloseSpaceDialog from '../components/CloseSpaceDialog.tsx';
import HelpOverlay from '../components/HelpOverlay.tsx';
import ConfirmDialog from '../components/ConfirmDialog.tsx';
import type {ConfirmPopupProps} from './spec.ts';
import {popupSize} from './size.ts';

const noop = () => {};

// tmux can't resize an open popup, so its height must be exactly the rows
// OpenTUI lays the dialog out in: fewer clips the hint, more leaves blank rows.
const cases: Array<{cols: number; props: ConfirmPopupProps}> = [
	{
		cols: 30,
		props: {
			title: 'Close Space',
			message: '/home/user/.worktrees/project/very-long-branch-name-here',
			isDestructive: true,
		},
	},
	{
		cols: 50,
		props: {
			title: 'Close Space',
			message: 'Close space sta-1234-fix-the-very-long-hyphenated-thing?',
			detail: 'The worktree and git branch will remain on disk.',
			isDestructive: true,
		},
	},
	{
		cols: 50,
		props: {
			title: 'Remove Worktree',
			message:
				'Remove worktree /home/u/.worktrees/pappardelle/sta-1234-fix-thing?',
			isDestructive: true,
		},
	},
];

for (const {cols, props} of cases) {
	test(`a ${cols}-column confirm popup is as tall as OpenTUI draws "${props.message}"`, async () => {
		const size = popupSize({kind: 'confirm', props}, {cols, rows: 80});
		const view = await render(
			React.createElement(ConfirmDialog, {
				...props,
				onConfirm: noop,
				onCancel: noop,
			}),
			{width: size.width, height: 80},
		);
		teardown(async () => {
			await view.unmount();
		});

		expect(size.height).toBe(view.lastFrame().split('\n').length);
	});
}

const closePopups = [30, 80].flatMap(cols =>
	[[], ['bd-2'], ['bd-2', 'bd-3', 'bd-4']].map(keys => ({
		cols,
		childSpaces: keys.map(key => ({
			key,
			title: `Rework the importer for ${key} so a retried batch is not billed twice`,
		})),
	})),
);
for (const {cols, childSpaces} of closePopups) {
	test(`a ${cols}-column Close Space popup with ${childSpaces.length} child spaces fits its rows and shows the whole state choice`, async () => {
		const spec = {
			kind: 'close-space',
			props: {
				spaceName: 'bd-1',
				currentIssue: null,
				childSpaces,
				tracker: pickingTracker,
			},
		} as const;
		const size = popupSize(spec, {cols, rows: 80});
		const view = await render(
			React.createElement(CloseSpaceDialog, {
				...spec.props,
				area: size,
				isFullHeight: true,
				onConfirm: noop,
				onCancel: noop,
			}),
			{width: size.width, height: size.height},
		);
		teardown(async () => {
			await view.unmount();
		});

		await until(() => view.lastFrame().includes('‹ Closed ›'), {
			frame: () => view.lastFrame(),
		});
		const rows = view.lastFrame().split('\n');
		expect(rows.length).toBe(size.height);
		for (const child of childSpaces)
			expect(
				rows.filter(row => row.includes(child.key)).length,
				`${child.key} has one row`,
			).toBe(1);
		expect(rows.at(-3)!.includes('cancel'), 'the hint is the last row').toBe(
			true,
		);
	});
}

test('a Close Space popup for a parent with one child on a 100x14 window has no blank row over', async () => {
	const childSpaces = [{key: 'qa-s1', title: 'Child one'}];
	const spec = {
		kind: 'close-space',
		props: {
			spaceName: 'qa-solo',
			currentIssue: null,
			childSpaces,
			tracker: pickingTracker,
		},
	} as const;
	const size = popupSize(spec, {cols: 100, rows: 14});
	const view = await render(
		React.createElement(CloseSpaceDialog, {
			...spec.props,
			area: size,
			isFullHeight: true,
			onConfirm: noop,
			onCancel: noop,
		}),
		{width: size.width, height: size.height},
	);
	teardown(async () => {
		await view.unmount();
	});

	await until(() => view.lastFrame().includes('‹ Closed ›'), {
		frame: () => view.lastFrame(),
	});
	const rows = view
		.lastFrame()
		.split('\n')
		.map(row => row.replaceAll(/[║ ]/g, ''));
	expect(rows.slice(1, -1)).toStrictEqual([
		'',
		'CloseSpace',
		'Closespaceqa-soloandits1childspace?',
		'qa-s1Childone',
		'',
		'Issuestate:‹Closed›',
		'Theworktreesandbrancheswillremainondisk.',
		'←/→changestate·y/Enterconfirm·n/Esccancel',
		'',
	]);
});

test('a Close Space popup a short client cuts down keeps its controls and counts the child spaces it has no row for', async () => {
	const childSpaces = Array.from({length: 9}, (_, i) => ({
		key: `bd-${i + 2}`,
		title: `Step ${i + 2}`,
	}));
	const spec = {
		kind: 'close-space',
		props: {
			spaceName: 'bd-1',
			currentIssue: null,
			childSpaces,
			tracker: pickingTracker,
		},
	} as const;
	const size = popupSize(spec, {cols: 120, rows: 16});
	const view = await render(
		React.createElement(CloseSpaceDialog, {
			...spec.props,
			area: size,
			isFullHeight: true,
			onConfirm: noop,
			onCancel: noop,
		}),
		{width: size.width, height: size.height},
	);
	teardown(async () => {
		await view.unmount();
	});

	await until(() => view.lastFrame().includes('‹ Closed ›'), {
		frame: () => view.lastFrame(),
	});
	const rows = view
		.lastFrame()
		.split('\n')
		.map(row => row.replaceAll(/[║ ]/g, ''));
	expect(rows.length).toBe(14);
	expect(rows.slice(2, 12)).toStrictEqual([
		'CloseSpace',
		'Closespacebd-1andits9childspaces?',
		'bd-2Step2',
		'bd-3Step3',
		'bd-4Step4',
		'+6more',
		'',
		'Issuestate:‹Closed›',
		'Theworktreesandbrancheswillremainondisk.',
		'←/→changestate·y/Enterconfirm·n/Esccancel',
	]);
});

// The heights are what a rail 12 to 24 rows high leaves an inline dialog, and
// what a 44x12 client leaves a popup.
test('a Close Space dialog with too few rows gives up its padding, title and note before its question, issue state or keys', async () => {
	const three = ['c1', 'c2', 'c3'].map(key => ({key, title: null}));
	const draw = async (
		childSpaces: Array<{key: string; title: null}>,
		area: {width: number; height: number},
	) => {
		const rows = await closeRows(childSpaces, area);
		expect(rows.length).toBeLessThanOrEqual(area.height);
		return rows.slice(1, -1);
	};

	const keys = '←/→changestate·y/Enterconfirm·n/Esccancel';
	const state = 'Issuestate:‹Closed›';
	const note = 'Theworktreeandgitbranchwillremainondisk.';
	const question = 'Closespaceqa-o1?';
	expect(await draw([], {width: 58, height: 7})).toStrictEqual([
		'CloseSpace',
		question,
		state,
		note,
		keys,
	]);
	expect(await draw([], {width: 58, height: 6})).toStrictEqual([
		question,
		state,
		note,
		keys,
	]);
	expect(await draw(three, {width: 40, height: 10})).toStrictEqual([
		'Closespaceqa-o1andits3child',
		'spaces?',
		'Issuestate:',
		'‹Closed›',
		'Theworktreesandbrancheswill',
		'remainondisk.',
		'←/→changestate·y/Enterconfirm',
		'·n/Esccancel',
	]);
	expect(await draw([], {width: 26, height: 8})).toStrictEqual([
		question,
		'Issuestate:',
		'‹Closed›',
		'←/→changestate·',
		'y/Enterconfirm·n/',
		'Esccancel',
	]);
	// No room even for those: the keys stay whole.
	const cramped = await draw(three, {width: 26, height: 7});
	expect(cramped.slice(-3)).toStrictEqual([
		'←/→changestate·',
		'y/Enterconfirm·n/',
		'Esccancel',
	]);
});

/** The rows a Close Space popup of `area` draws, its border and spaces taken out. */
async function closeRows(
	childSpaces: Array<{key: string; title: string | null}>,
	area: {width: number; height: number},
): Promise<string[]> {
	const view = await render(
		React.createElement(CloseSpaceDialog, {
			spaceName: 'qa-o1',
			currentIssue: null,
			childSpaces,
			tracker: pickingTracker,
			area,
			isFullHeight: true,
			onConfirm: noop,
			onCancel: noop,
		}),
		area,
	);
	teardown(async () => {
		await view.unmount();
	});
	await until(() => view.lastFrame().includes('cancel'), {
		frame: () => view.lastFrame(),
	});
	return view
		.lastFrame()
		.split('\n')
		.map(row => row.replaceAll(/[║ ]/g, ''));
}

// What 48599b22, before child spaces, drew in a 100x12 window's popup: the
// blank rows give way one by one, the one under the question last.
test('a Close Space popup with no children, or none it has room to list, is spaced as before child spaces', async () => {
	const area = {width: 72, height: 10};
	const spaced = (question: string, note: string) => [
		'',
		'CloseSpace',
		question,
		'',
		'Issuestate:‹Closed›',
		note,
		'←/→changestate·y/Enterconfirm·n/Esccancel',
		'',
	];
	const lone = await closeRows([], area);
	expect(lone.slice(1, 9)).toStrictEqual(
		spaced('Closespaceqa-o1?', 'Theworktreeandgitbranchwillremainondisk.'),
	);
	const children = Array.from({length: 12}, (_, i) => ({
		key: `qa-m${i + 1}`,
		title: null,
	}));
	const parent = await closeRows(children, area);
	expect(parent.slice(1, 9)).toStrictEqual(
		spaced(
			'Closespaceqa-o1andits12childspaces?',
			'Theworktreesandbrancheswillremainondisk.',
		),
	);
});

test('a Close Space popup too short for every child keeps a blank row between each of its sections', async () => {
	const childSpaces = Array.from({length: 12}, (_, i) => ({
		key: `bd-${i + 2}`,
		title: null,
	}));
	const area = {width: 72, height: 21};
	const view = await render(
		React.createElement(CloseSpaceDialog, {
			spaceName: 'bd-1',
			currentIssue: null,
			childSpaces,
			tracker: pickingTracker,
			area,
			isFullHeight: true,
			onConfirm: noop,
			onCancel: noop,
		}),
		area,
	);
	teardown(async () => {
		await view.unmount();
	});

	await until(() => view.lastFrame().includes('‹ Closed ›'), {
		frame: () => view.lastFrame(),
	});
	const rows = view
		.lastFrame()
		.split('\n')
		.map(row => row.replaceAll(/[║ ]/g, ''));
	expect(rows.slice(2, 19)).toStrictEqual([
		'CloseSpace',
		'',
		'Closespacebd-1andits12childspaces?',
		'',
		...childSpaces.slice(0, 6).map(child => child.key),
		'+6more',
		'',
		'Issuestate:‹Closed›',
		'',
		'Theworktreesandbrancheswillremainondisk.',
		'',
		'←/→changestate·y/Enterconfirm·n/Esccancel',
	]);
});

test("a Close Space popup writes each child's key and title on one row, a long title cut at the popup's width", async () => {
	const childSpaces = [
		{key: 'bd-2', title: 'Export invoices'},
		{
			key: 'bd-3',
			title:
				'Rework the importer so a retried batch is not billed twice by the ledger',
		},
		{key: 'bd-4', title: null},
	];
	const spec = {
		kind: 'close-space',
		props: {
			spaceName: 'bd-1',
			currentIssue: null,
			childSpaces,
			tracker: pickingTracker,
		},
	} as const;
	const size = popupSize(spec, {cols: 120, rows: 80});
	const view = await render(
		React.createElement(CloseSpaceDialog, {
			...spec.props,
			area: size,
			isFullHeight: true,
			onConfirm: noop,
			onCancel: noop,
		}),
		{width: size.width, height: size.height},
	);
	teardown(async () => {
		await view.unmount();
	});

	await until(() => view.lastFrame().includes('‹ Closed ›'), {
		frame: () => view.lastFrame(),
	});
	const rows = view
		.lastFrame()
		.split('\n')
		.map(row => row.replaceAll('║', '').trim());
	expect(rows.length).toBe(size.height);
	const first = rows.indexOf('bd-2 Export invoices');
	expect(rows.slice(first, first + 4)).toStrictEqual([
		'bd-2 Export invoices',
		'bd-3 Rework the importer so a retried batch is not billed twice b…',
		'bd-4',
		'',
	]);
});

const blankRow = /^║ +║$/;

for (const [ability, tracker, hint] of [
	['picks an issue state', pickingTracker, 'n/Esc cancel'],
	['has no issue state to pick', plainTracker, 'n or Esc to cancel'],
] as const) {
	test(`a Close Space popup that ${ability} is as tall as its rows, and it lists no child only where none fits`, async () => {
		for (const children of [0, 2, 9]) {
			const childSpaces = Array.from({length: children}, (_, i) => ({
				key: `kid-${i + 1}`,
				title: null,
			}));
			const props = {
				spaceName: 'bd-1',
				currentIssue: null,
				childSpaces,
				tracker,
			};
			for (let clientRows = 14; clientRows <= 28; clientRows++) {
				const at = `${children} children, ${clientRows} rows`;
				const size = popupSize(
					{kind: 'close-space', props},
					{cols: 200, rows: clientRows},
				);
				const view = await render(
					React.createElement(CloseSpaceDialog, {
						...props,
						area: size,
						isFullHeight: true,
						onConfirm: noop,
						onCancel: noop,
					}),
					{width: size.width, height: size.height},
				);
				const rows = view.lastFrame().split('\n');
				await view.unmount();
				// The border, then the dialog's padding, then the hint.
				expect(rows.at(-3), at).toContain(hint);
				const listed = rows.filter(row => row.includes('kid-')).length;
				const inside = rows.slice(2, -2);
				// A child, its "+N more" and the list's margin take three rows.
				if (children > 0 && listed === 0)
					expect(
						inside.filter(row => blankRow.test(row)).length,
						`${at} lists no child`,
					).toBeLessThan(3);
				expect(
					rows.some(row => row.includes('more')),
					at,
				).toBe(listed > 0 && listed < children);
			}
		}
	});
}

test('the help popup is wide enough for a custom command with soft hyphens, which OpenTUI draws a cell each', async () => {
	const customKeybindings = [
		{key: 'z', name: `Deploy­${'x'.repeat(60)}­­­end`, run: 'true'},
	];
	const size = popupSize(
		{kind: 'help', props: {customKeybindings, commitSha: 'abc1234'}},
		{cols: 200, rows: 80},
	);
	const view = await render(
		React.createElement(HelpOverlay, {
			commitSha: 'abc1234',
			customKeybindings,
			onClose: noop,
		}),
		{width: size.width, height: 80},
	);
	teardown(async () => {
		await view.unmount();
	});

	await until(() => view.lastFrame().includes('Deploy'));
	const row = view
		.lastFrame()
		.split('\n')
		.find(line => line.includes('Deploy'))!;
	expect(row.includes('end'), 'the custom command row is not clipped').toBe(
		true,
	);
});
