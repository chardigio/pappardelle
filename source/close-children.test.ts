import {expect, test} from 'bun:test';
import {ROW_PADDING_CELLS} from './components/SpaceListItem.tsx';
import {
	closeRefusalNotice,
	closeWithChildren,
	type CloseRefusal,
} from './close-children.ts';
import {MAX_LIST_WIDTH} from './layout-sizing.ts';
import {PANE_FRAME_SIZE} from './pane-frame-options.ts';
import type {Stations} from './station.ts';

/**
 * EPIC-1 is open with children KID-1 to KID-3, each in the phase given, or
 * closed when left out. EPIC-2 is open with one open child.
 */
function kitchen(phases: {open?: string[]; starting?: string[]}): Stations {
	const links = [
		['KID-1', 'EPIC-1'],
		['KID-2', 'EPIC-1'],
		['KID-3', 'EPIC-1'],
		['OTHER-1', 'EPIC-2'],
	] as const;
	return {
		open: new Set(['EPIC-1', 'EPIC-2', 'OTHER-1', ...(phases.open ?? [])]),
		starting: new Set(phases.starting),
		parents: new Map(
			links.map(([key, parent]) => [
				key,
				{key, parent, kind: 'space', baseBranch: parent},
			]),
		),
	};
}

test('a space closes with its open children when the dialog listed exactly them', () => {
	expect(
		closeWithChildren(kitchen({open: ['KID-1', 'KID-2']}), 'EPIC-1', [
			'KID-2',
			'KID-1',
		]),
	).toStrictEqual({kind: 'allowed'});
	expect(closeWithChildren(kitchen({}), 'EPIC-1', [])).toStrictEqual({
		kind: 'allowed',
	});
});

test('a child still starting refuses the close, whatever the dialog listed', () => {
	expect(
		closeWithChildren(
			kitchen({open: ['KID-1'], starting: ['KID-2']}),
			'EPIC-1',
			['KID-1'],
		),
	).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'starting', children: ['KID-2']},
	});
});

test('a child that opened after the dialog listed the children refuses the close', () => {
	expect(
		closeWithChildren(kitchen({open: ['KID-1', 'KID-2']}), 'EPIC-1', ['KID-1']),
	).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'changed', children: ['KID-1', 'KID-2']},
	});
});

test('a listed child that closed since refuses the close', () => {
	expect(
		closeWithChildren(kitchen({open: ['KID-1']}), 'EPIC-1', ['KID-1', 'KID-2']),
	).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'changed', children: ['KID-1']},
	});
});

const STATUS_ROW_CELLS =
	MAX_LIST_WIDTH - PANE_FRAME_SIZE - 2 * ROW_PADDING_CELLS;
const refusals: CloseRefusal[] = [
	{kind: 'starting', children: ['pappardelle-jijn.4']},
	{kind: 'changed', children: ['pappardelle-jijn.1', 'pappardelle-jijn.2']},
	{kind: 'open', children: ['pappardelle-jijn.1', 'pappardelle-jijn.2']},
];

test.each(refusals)(
	'the header of a $kind refusal names the space and the reason within the default rail',
	refusal => {
		const {header} = closeRefusalNotice('pappardelle-jijn', refusal);
		const [lead] = header.split(' — ');
		expect(lead!.startsWith('pappardelle-jijn: ')).toBe(true);
		expect(lead!.length).toBeLessThanOrEqual(STATUS_ROW_CELLS);
	},
);

test.each(refusals)(
	'the logged detail of a $kind refusal names every child',
	refusal => {
		const {detail} = closeRefusalNotice('pappardelle-jijn', refusal);
		expect(detail).toContain('pappardelle-jijn');
		for (const child of refusal.children) expect(detail).toContain(child);
	},
);
