import {test, expect} from 'bun:test';
import React from 'react';
import {TextAttributes} from '@opentui/core';
import {render} from '../../test/helpers/render.ts';
import SpaceListItem from './SpaceListItem.tsx';
import type {RailStatus, SpaceData} from '../types.ts';
import type {ListLayout} from '../config.ts';
import type {StationPlace} from '../rail-groups.ts';

const ISSUE_KEY = 'pappardelle-akv';
const TITLE = 'Workspace sidebar rows render no title';
const space: SpaceData = {
	name: ISSUE_KEY,
	worktreePath: null,
	profileEmoji: '🍝',
	programStatus: {status: 'idle'},
	linearIssue: {
		identifier: ISSUE_KEY,
		title: TITLE,
		state: {name: 'Open', type: 'unstarted', color: '#00ff00'},
	},
	railStatus: {
		pipeline: 'passing',
		unresolvedCommentCount: 3,
		hasConflict: false,
	},
};

async function renderRow({
	laidOutWidth,
	renderWidth,
	layout = 'single_line',
	isSelected = false,
}: {
	laidOutWidth: number;
	renderWidth: number;
	layout?: ListLayout;
	isSelected?: boolean;
}): Promise<string> {
	const view = await render(
		React.createElement(
			'box',
			{flexDirection: 'row', width: renderWidth},
			React.createElement(SpaceListItem, {
				space,
				isSelected,
				width: laidOutWidth,
				layout,
			}),
		),
	);
	const frame = view.lastFrame() ?? '';
	await view.unmount();
	return frame;
}

test('the identity and title survive stale pane widths, including selection', async () => {
	for (const isSelected of [false, true]) {
		for (let laidOutWidth = 40; laidOutWidth <= 120; laidOutWidth += 10) {
			const row = await renderRow({laidOutWidth, renderWidth: 40, isSelected});
			expect(row.includes(`🍝 ● ${ISSUE_KEY} `), `Rendered row: ${row}`).toBe(
				true,
			);
			expect(row.includes('Workspace'), `Rendered row: ${row}`).toBe(true);
			expect(row.split('\n').length, `Rendered row: ${row}`).toBe(1);
		}
	}
});

test('rows stay within the pane and retain their layout height', async () => {
	for (const layout of ['single_line', 'two_line'] as const) {
		for (const renderWidth of [16, 20, 24, 30, 40]) {
			for (const laidOutWidth of [renderWidth, 60, 90, 120]) {
				const row = await renderRow({laidOutWidth, renderWidth, layout});
				const lines = row.split('\n');
				expect(lines.length, `Rendered row: ${row}`).toBe(
					layout === 'two_line' ? 2 : 1,
				);
				for (const line of lines) {
					expect(
						Bun.stringWidth(line) <= renderWidth,
						`Rendered row: ${row}`,
					).toBe(true);
				}
			}
		}
	}
});

const inverseCells = (spans: Array<{attributes: number; width: number}>) =>
	spans
		.filter(span => (span.attributes & TextAttributes.INVERSE) !== 0)
		.reduce((sum, span) => sum + span.width, 0);

async function rowSpans({
	row,
	width,
	boxWidth = width,
	layout = 'single_line',
	isSelected = false,
	place,
}: {
	row: SpaceData;
	width: number;
	boxWidth?: number;
	layout?: ListLayout;
	isSelected?: boolean;
	place?: StationPlace;
}) {
	const view = await render(
		React.createElement(
			'box',
			{flexDirection: 'column', width: boxWidth},
			React.createElement(SpaceListItem, {
				space: row,
				isSelected,
				width,
				layout,
				place,
			}),
		),
		{width: boxWidth, height: 2},
	);
	const lines = view
		.captureSpans()
		.lines.slice(0, layout === 'two_line' ? 2 : 1)
		.map(line => line.spans);
	await view.unmount();
	return lines;
}

const titles = {
	cjk: '修复工作区侧边栏标题显示问题和宽字符',
	emoji: 'Ship ✨ ⭐ and 👨‍🍳 fixes',
	ascii: TITLE,
};
const iconSets: Array<{railStatus: RailStatus; icons: string}> = [
	{
		railStatus: {
			pipeline: 'passing',
			unresolvedCommentCount: 3,
			hasConflict: false,
		},
		icons: ' (3) ✓',
	},
	{
		railStatus: {
			pipeline: 'progressing_dirty',
			unresolvedCommentCount: 12,
			hasConflict: true,
		},
		icons: ' (12) ↯ ◐◑',
	},
	{
		railStatus: {
			pipeline: 'progressing_clean',
			unresolvedCommentCount: 140,
			hasConflict: false,
		},
		icons: ' (140) ◔',
	},
	// Without an open PR the comment count and conflict mean nothing.
	{
		railStatus: {pipeline: null, unresolvedCommentCount: 5, hasConflict: true},
		icons: '',
	},
];

test('a row fills its width exactly and ends in its rail icons', async () => {
	const layouts = [24, 30, 40, 60].flatMap(width =>
		(['single_line', 'two_line'] as const).flatMap(layout =>
			[false, true].map(isSelected => ({width, layout, isSelected})),
		),
	);
	const cases = Object.values(titles).flatMap(title =>
		iconSets.flatMap(iconSet =>
			layouts.map(layout => ({title, ...iconSet, ...layout})),
		),
	);
	for (const {title, railStatus, icons, width, layout, isSelected} of cases) {
		const lines = await rowSpans({
			row: {...space, linearIssue: {...space.linearIssue!, title}, railStatus},
			width,
			layout,
			isSelected,
		});
		const label = `${title} ${icons} ${width} ${layout} selected=${isSelected}`;
		for (const spans of lines) {
			expect(
				spans.reduce((sum, span) => sum + span.width, 0),
				label,
			).toBe(width);
		}

		const keyLine = lines[0]!.map(span => span.text).join('');
		expect(keyLine.endsWith(`${icons} `), `${label}: ${keyLine}`).toBe(true);
	}
});

const text = (spans: Array<{text: string}>) =>
	spans.map(span => span.text).join('');

test("a child's row hangs off the tree, fills its width and ends in its rail icons", async () => {
	const cases = [24, 40, 60].flatMap(width =>
		[false, true].flatMap(isSelected =>
			[false, true].map(isLast => ({width, isSelected, isLast})),
		),
	);
	for (const {width, isSelected, isLast} of cases) {
		const [spans] = await rowSpans({
			row: space,
			width,
			isSelected,
			place: {kind: 'child', keyLabel: space.name, isLast},
		});
		const line = text(spans!);
		const label = `${width} selected=${isSelected} last=${isLast}: ${line}`;
		expect(Bun.stringWidth(line), label).toBe(width);
		expect(line.startsWith(isLast ? ' └─🍝 ● ' : ' ├─🍝 ● '), label).toBe(true);
		expect(line.endsWith(' (3) ✓ '), label).toBe(true);
		expect(inverseCells(spans!), label).toBe(isSelected ? width : 0);
	}
});

test("a child's row shows the key label of its place, and no child key is bold", async () => {
	const isBold = (
		spans: Array<{text: string; attributes: number}>,
		key: string,
	) =>
		(spans.find(span => span.text.includes(key))!.attributes &
			TextAttributes.BOLD) !==
		0;
	const child = {...space, name: `${ISSUE_KEY}.2`};

	const [extending] = await rowSpans({
		row: child,
		width: 60,
		place: {kind: 'child', keyLabel: '.2', isLast: false},
	});
	expect(text(extending!)).toContain(' ├─🍝 ● .2 Workspace');
	expect(isBold(extending!, '.2')).toBe(false);

	const [whole] = await rowSpans({
		row: child,
		width: 60,
		place: {kind: 'child', keyLabel: child.name, isLast: false},
	});
	expect(text(whole!)).toContain(` ├─🍝 ● ${ISSUE_KEY}.2 Workspace`);
	expect(isBold(whole!, ISSUE_KEY)).toBe(false);

	const [alone] = await rowSpans({row: child, width: 60});
	expect(isBold(alone!, ISSUE_KEY)).toBe(true);
});

test('a parent shows its child count after its key, and the tree starts on its title line', async () => {
	const place = {kind: 'parent', children: 3} as const;
	const [single] = await rowSpans({row: space, width: 60, place});
	expect(text(single!)).toContain(` 🍝 ● ${ISSUE_KEY} +3 Workspace`);
	expect(Bun.stringWidth(text(single!))).toBe(60);

	for (const isSelected of [false, true]) {
		const [keyLine, titleLine] = await rowSpans({
			row: space,
			width: 60,
			layout: 'two_line',
			isSelected,
			place,
		});
		expect(text(keyLine!).startsWith(` 🍝 ● ${ISSUE_KEY} +3 `)).toBe(true);
		expect(text(titleLine!).startsWith(' │    Workspace')).toBe(true);
		for (const spans of [keyLine!, titleLine!]) {
			expect(Bun.stringWidth(text(spans))).toBe(60);
			expect(inverseCells(spans)).toBe(isSelected ? 60 : 0);
		}
	}
});

test('a held partner shows a dim removed mark after its name and child count', async () => {
	const partner: SpaceData = {
		name: 'trotbot',
		worktreePath: '/repo',
		isPartnerAgent: true,
		removedPartner: true,
		profileEmoji: '🍝',
		programStatus: {status: 'idle'},
	};
	const [row] = await rowSpans({
		row: partner,
		width: 40,
		place: {kind: 'parent', children: 1},
	});
	expect(text(row!)).toContain('🍝 ● trotbot +1 removed');
	const mark = row!.find(span => span.text.includes('removed'))!;
	expect(mark.attributes & TextAttributes.DIM).not.toBe(0);

	// A narrow rail clips the name before the mark.
	const long = {...partner, name: 'removed-partner-with-a-long-name'};
	for (const width of [24, 30, 40]) {
		const [line] = await rowSpans({
			row: long,
			width,
			place: {kind: 'parent', children: 1},
		});
		expect(text(line!)).toContain('+1 removed');
		expect(Bun.stringWidth(text(line!))).toBe(width);
	}

	// Narrower still, the count gives way, then the emoji, and the mark stays.
	for (let width = 12; width <= 20; width++) {
		const [line] = await rowSpans({
			row: long,
			width,
			place: {kind: 'parent', children: 3},
		});
		expect(text(line!), `width ${width}`).toContain(' removed');
		expect(Bun.stringWidth(text(line!))).toBe(width);
	}
});

// Edge pads (2), 🍝 and its space (3), the icon and its space (2) and the
// icons (6) leave the key 17 cells of a 30-cell row: the 15-cell key fits, the
// count's 3 more do not.
test('a rail too narrow for the child count keeps the whole key', async () => {
	const place = {kind: 'parent', children: 3} as const;
	const [tight] = await rowSpans({row: space, width: 30, place});
	expect(text(tight!)).toContain(`● ${ISSUE_KEY} `);
	expect(text(tight!)).not.toContain('+3');
	expect(Bun.stringWidth(text(tight!))).toBe(30);

	const [roomy] = await rowSpans({row: space, width: 31, place});
	expect(text(roomy!)).toContain(`● ${ISSUE_KEY} +3`);
	expect(Bun.stringWidth(text(roomy!))).toBe(31);
});

// The fixed left part (edge pad, 🍝, icon and the 15-cell key: 22 cells) and
// the icons (" (3) ✓" and the edge pad: 7 cells) need 29 cells, more than
// these boxes give a row laid out for a wider rail.
test('a row narrower than its laid-out width keeps its icons at the right edge', async () => {
	for (const renderWidth of [16, 20, 24, 28]) {
		for (const laidOutWidth of [60, 120]) {
			const row = await renderRow({laidOutWidth, renderWidth});
			expect(row.endsWith(' (3) ✓'), `Rendered row: ${row}`).toBe(true);
			expect(row.startsWith(' 🍝 ● pap'), `Rendered row: ${row}`).toBe(true);
		}
	}
});

test('a box wider than the laid-out width is one highlight bar to its edge', async () => {
	for (const layout of ['single_line', 'two_line'] as const) {
		const lines = await rowSpans({
			row: space,
			width: 40,
			boxWidth: 60,
			layout,
			isSelected: true,
		});
		for (const spans of lines)
			expect(inverseCells(spans), `layout ${layout}`).toBe(60);
	}
});

test('a wide title clipped mid-glyph stays inside the row and the bar', async () => {
	for (const boxWidth of [27, 28, 29, 30, 31]) {
		const [spans] = await rowSpans({
			row: {
				...space,
				linearIssue: {...space.linearIssue!, title: titles.cjk},
			},
			width: 60,
			boxWidth,
			isSelected: true,
		});
		const line = spans!.map(span => span.text).join('');
		expect(Bun.stringWidth(line) <= boxWidth, `Rendered row: ${line}`).toBe(
			true,
		);
		expect(inverseCells(spans!), `Rendered row: ${line}`).toBe(boxWidth);
	}
});

// A rail dragged to 16 or 20 columns gives each row 14 or 18. The status icon
// is the row's call for attention, so it outlasts the emoji and the key.
test('a row too narrow for its emoji keeps its status icon and rail icons', async () => {
	const blockedRows: Array<{
		kind: 'permission' | 'question';
		icon: string;
		emoji: string;
		railStatus: RailStatus;
		icons: string;
	}> = [
		{
			kind: 'permission',
			icon: '!',
			emoji: '❤️',
			railStatus: {
				pipeline: 'failing',
				unresolvedCommentCount: 12,
				hasConflict: true,
			},
			icons: ' (12) ↯ ✗',
		},
		{
			kind: 'question',
			icon: '?',
			emoji: '👩‍💻',
			railStatus: {
				pipeline: 'progressing_dirty',
				unresolvedCommentCount: 140,
				hasConflict: true,
			},
			icons: ' (140) ↯ ◐◑',
		},
	];
	for (const {kind, icon, emoji, railStatus, icons} of blockedRows) {
		for (const width of [14, 18]) {
			for (const isSelected of [false, true]) {
				const [spans] = await rowSpans({
					row: {
						...space,
						profileEmoji: emoji,
						programStatus: {status: 'blocked', kind},
						railStatus,
					},
					width,
					isSelected,
				});
				const line = spans!.map(span => span.text).join('');
				const label = `${kind} ${width} selected=${isSelected}: ${line}`;
				expect(Bun.stringWidth(line), label).toBe(width);
				expect(line.includes(icon), label).toBe(true);
				expect(line.endsWith(`${icons} `), label).toBe(true);
			}
		}
	}
});

test('a two-line row too narrow for its emoji starts its title under the key', async () => {
	const [keySpans, titleSpans] = await rowSpans({
		row: {
			...space,
			profileEmoji: '❤️',
			programStatus: {status: 'blocked', kind: 'permission'},
			railStatus: {
				pipeline: 'failing',
				unresolvedCommentCount: 12,
				hasConflict: true,
			},
		},
		width: 14,
		layout: 'two_line',
	});
	const keyLine = keySpans!.map(span => span.text).join('');
	const titleLine = titleSpans!.map(span => span.text).join('');
	const label = `${keyLine} / ${titleLine}`;
	const keyStart = Bun.stringWidth(keyLine.slice(0, keyLine.indexOf('!'))) + 2;
	const title = titleLine.trimStart();
	expect(Bun.stringWidth(titleLine) - Bun.stringWidth(title), label).toBe(
		keyStart,
	);
	expect(Bun.stringWidth(title.trimEnd()), label).toBe(14 - 1 - keyStart);
});
