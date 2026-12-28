import {test, expect} from 'bun:test';
import React from 'react';
import {TextAttributes} from '@opentui/core';
import {render} from '../../test/helpers/render.ts';
import SpaceListItem from './SpaceListItem.tsx';
import type {SpaceData} from '../types.ts';
import type {ListLayout, ListPrimary} from '../config.ts';
import type {StationPlace} from '../rail-groups.ts';

const WIDTH = 60;
const KEY = 'pappardelle-akv';
const space: SpaceData = {
	name: KEY,
	worktreePath: null,
	profileEmoji: '🍝',
	programStatus: {status: 'idle'},
	linearIssue: {
		identifier: KEY,
		title: 'Workspace sidebar rows render no title',
		state: {name: 'Open', type: 'unstarted', color: '#00ff00'},
	},
	railStatus: {
		pipeline: 'passing',
		unresolvedCommentCount: 3,
		hasConflict: false,
	},
};

async function rowSpans(options: {
	row?: SpaceData;
	layout?: ListLayout;
	primary?: ListPrimary;
	isSelected?: boolean;
	place?: StationPlace;
}) {
	const {row = space, layout = 'two_line', isSelected = false} = options;
	const view = await render(
		React.createElement(
			'box',
			{flexDirection: 'column', width: WIDTH},
			React.createElement(SpaceListItem, {
				space: row,
				isSelected,
				width: WIDTH,
				layout,
				primary: options.primary,
				place: options.place,
			}),
		),
		{width: WIDTH, height: 2},
	);
	const lines = view
		.captureSpans()
		.lines.slice(0, layout === 'two_line' ? 2 : 1)
		.map(line => line.spans);
	await view.unmount();
	return lines;
}

type Spans = Awaited<ReturnType<typeof rowSpans>>[number];
const text = (spans: Spans) => spans.map(span => span.text).join('');
const spanWith = (spans: Spans, part: string) =>
	spans.find(span => span.text.includes(part))!;
const has = (spans: Spans, part: string, attribute: number) =>
	(spanWith(spans, part).attributes & attribute) !== 0;

test('with the title first, the title takes the key line in the status colour and the key goes dim under it', async () => {
	const [keyFirst] = await rowSpans({primary: 'key'});
	const statusColour = spanWith(keyFirst!, KEY).fg;

	const [titleLine, keyLine] = await rowSpans({primary: 'title'});
	expect(text(titleLine!).startsWith(' 🍝 ● Workspace sidebar rows')).toBe(
		true,
	);
	expect(text(titleLine!).endsWith(' (3) ✓ ')).toBe(true);
	expect(text(titleLine!)).not.toContain(KEY);
	expect(spanWith(titleLine!, 'Workspace').fg.equals(statusColour)).toBe(true);
	expect(has(titleLine!, 'Workspace', TextAttributes.BOLD)).toBe(true);

	expect(text(keyLine!).trimEnd()).toBe(`      ${KEY}`);
	expect(has(keyLine!, KEY, TextAttributes.DIM)).toBe(true);
	expect(has(keyLine!, KEY, TextAttributes.BOLD)).toBe(false);
});

test('a title-first row fills its width on both lines, selected or not', async () => {
	for (const isSelected of [false, true]) {
		for (const spans of await rowSpans({primary: 'title', isSelected})) {
			expect(Bun.stringWidth(text(spans))).toBe(WIDTH);
			const inverse = spans
				.filter(span => (span.attributes & TextAttributes.INVERSE) !== 0)
				.reduce((sum, span) => sum + span.width, 0);
			expect(inverse).toBe(isSelected ? WIDTH : 0);
		}
	}
});

test("a title-first parent keeps its child count with its key, on the tree's line", async () => {
	const [, keyLine] = await rowSpans({
		primary: 'title',
		place: {kind: 'parent', children: 3},
	});
	expect(text(keyLine!).trimEnd()).toBe(` │    ${KEY} +3`);
});

test("a title-first child's one line keeps its order, with the key dim and the title in the status colour", async () => {
	const child = {...space, name: `${KEY}.2`};
	const place = {kind: 'child', keyLabel: '.2', isLast: true} as const;
	const [keyFirst] = await rowSpans({
		row: child,
		layout: 'single_line',
		primary: 'key',
		place,
	});
	const statusColour = spanWith(keyFirst!, '.2').fg;
	expect(has(keyFirst!, 'Workspace', TextAttributes.DIM)).toBe(true);

	const [titleFirst] = await rowSpans({
		row: child,
		layout: 'single_line',
		primary: 'title',
		place,
	});
	expect(text(titleFirst!)).toBe(text(keyFirst!));
	expect(has(titleFirst!, '.2', TextAttributes.DIM)).toBe(true);
	expect(spanWith(titleFirst!, 'Workspace').fg.equals(statusColour)).toBe(true);
	expect(has(titleFirst!, 'Workspace', TextAttributes.DIM)).toBe(false);
	expect(has(titleFirst!, 'Workspace', TextAttributes.BOLD)).toBe(false);
});

test('a space with no title yet keeps its key first', async () => {
	const untitled: SpaceData = {...space, linearIssue: undefined};
	const [keyLine] = await rowSpans({row: untitled, primary: 'title'});
	expect(text(keyLine!).startsWith(` 🍝 ● ${KEY}`)).toBe(true);
	expect(has(keyLine!, KEY, TextAttributes.BOLD)).toBe(true);
});
