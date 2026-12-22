import {test, expect} from 'bun:test';
import {
	buildHelpLines,
	buildHelpRows,
	headingText,
} from '../components/help-rows.ts';
import {closeSpaceContent} from '../close-state-choice.ts';
import {wrappedLineCount, POPUP_WIDTH_METHOD} from '../text-measure.ts';
import {pickingTracker, plainTracker} from '../../test/helpers/trackers.ts';
import {closeSpaceLayout, popupSize} from './size.ts';

const client = {cols: 200, rows: 50};

test('a confirm is as tall as its wrapped content plus chrome', () => {
	const size = popupSize(
		{
			kind: 'confirm',
			props: {
				title: 'Close Space',
				message: 'Close space bd-a1b2?',
				detail: 'The worktree and git branch will remain on disk.',
				isDestructive: true,
			},
		},
		client,
	);

	// Border and padding 4, title 1 + margin 1, message 1 + margin 1,
	// detail 1 + margin 1, hint 1.
	expect(size).toStrictEqual({width: 72, height: 11});
});

test('a confirm on a narrow client wraps into more rows', () => {
	const size = popupSize(
		{
			kind: 'confirm',
			props: {
				title: 'Close Space',
				message: 'Close space bd-a1b2?',
				isDestructive: true,
			},
		},
		{cols: 34, rows: 50},
	);

	expect(size.width).toBe(30);
	// The 47-column hint wraps onto three 24-column lines.
	expect(size.height).toBe(4 + 2 + 2 + 3);
});

test('a confirm taller than the client stays two rows short of it', () => {
	const size = popupSize(
		{
			kind: 'confirm',
			props: {
				title: 'Rewrite config',
				message: 'word '.repeat(200),
				isDestructive: false,
			},
		},
		{cols: 80, rows: 20},
	);

	expect(size.height).toBe(18);
});

test('help height is capped two rows short of the client', () => {
	const size = popupSize(
		{
			kind: 'help',
			props: {customKeybindings: [], commitSha: 'abc1234'},
		},
		{cols: 200, rows: 20},
	);

	expect(size.height).toBe(18);
});

test('help grows a section for custom commands', () => {
	const base = popupSize(
		{kind: 'help', props: {customKeybindings: [], commitSha: 'abc1234'}},
		client,
	);
	const withCustom = popupSize(
		{
			kind: 'help',
			props: {
				customKeybindings: [{key: 'z', name: 'Zap', run: 'true'}],
				commitSha: 'abc1234',
			},
		},
		client,
	);

	expect(withCustom.height).toBe(base.height + 4);
});

test('help is wide enough for every heading, the status legend included', () => {
	const size = popupSize(
		{kind: 'help', props: {customKeybindings: [], commitSha: 'abc1234'}},
		client,
	);
	const headings = buildHelpLines(buildHelpRows([])).flatMap(line =>
		line.kind === 'heading' ? [headingText(line.segments)] : [],
	);

	const borderAndPadding = 6;
	for (const heading of headings) {
		expect(
			Bun.stringWidth(heading) <= size.width - borderAndPadding,
			`fits: ${heading}`,
		).toBe(true);
	}
});

test('scrolling views take 80% of the client', () => {
	expect(
		popupSize({kind: 'issue', props: {argv: ['bd'], title: 'bd-1'}}, client),
	).toStrictEqual({width: 160, height: 40});
});

test('a close-space popup leaves room for the state row', () => {
	const size = popupSize(
		{
			kind: 'close-space',
			props: {
				spaceName: 'bd-a1b2',
				currentIssue: null,
				childSpaces: [],
				tracker: pickingTracker,
			},
		},
		client,
	);

	// The confirm above, plus the state row and its margin.
	expect(size).toStrictEqual({width: 72, height: 13});
});

test('a close-space popup has no room for a state row a tracker cannot fill', () => {
	const size = popupSize(
		{
			kind: 'close-space',
			props: {
				spaceName: 'STA-12',
				currentIssue: null,
				childSpaces: [],
				tracker: plainTracker,
			},
		},
		client,
	);

	expect(size).toStrictEqual({width: 72, height: 11});
});

// A child's row never wraps, so a title longer than the popup adds no row.
test('a close-space popup grows a row for each child, whatever its title, and one margin for them all', () => {
	const size = popupSize(
		{
			kind: 'close-space',
			props: {
				spaceName: 'bd-a1b2',
				currentIssue: null,
				tracker: pickingTracker,
				childSpaces: [
					{key: 'bd-c3d4', title: 'Export invoices '.repeat(12)},
					{key: 'bd-e5f6', title: null},
				],
			},
		},
		client,
	);

	expect(size).toStrictEqual({width: 72, height: 16});
});

test("a parent's disk note fits on one row wherever a lone space's does", () => {
	const lone = closeSpaceContent('bd-a1b2', []).detail;
	const parent = closeSpaceContent('bd-a1b2', [
		{key: 'bd-c3d4', title: null},
	]).detail;
	const narrowest = Bun.stringWidth(lone);
	expect(wrappedLineCount(lone, narrowest, POPUP_WIDTH_METHOD)).toBe(1);
	expect(wrappedLineCount(parent, narrowest, POPUP_WIDTH_METHOD)).toBe(1);
});

const twelveChildren = closeSpaceContent(
	'qa-big',
	Array.from({length: 12}, (_, i) => ({key: `qa-m${i + 1}`, title: null})),
);

// Measured in QA: the popup at 100x25 and 100x27, and the rail's inline
// dialog at 100x28 and 100x30, are 23, 25, 22 and 24 rows. Each keeps every
// blank row and lists fewer children.
test('a Close Space dialog too short for every child keeps its blank rows and lists fewer children', () => {
	const layout = (height: number) =>
		closeSpaceLayout(twelveChildren, 12, {width: 72, height}, true);
	expect([22, 23, 24, 25].map(height => layout(height))).toStrictEqual(
		[7, 8, 9, 10].map(shown => ({
			children: {kind: 'some', shown, more: 12 - shown},
			gaps: true,
		})),
	);
	const full = popupSize(
		{
			kind: 'close-space',
			props: {
				spaceName: 'qa-big',
				currentIssue: null,
				tracker: pickingTracker,
				childSpaces: Array.from({length: 12}, (_, i) => ({
					key: `qa-m${i + 1}`,
					title: null,
				})),
			},
		},
		client,
	);
	expect(layout(full.height)).toStrictEqual({
		children: {kind: 'all'},
		gaps: true,
	});
});

test('a Close Space dialog with no room for a child row besides its blank rows gives them all up, but the one under the list, and one with no list is spaced as without children', () => {
	expect(
		closeSpaceLayout(twelveChildren, 12, {width: 72, height: 14}, true),
	).toStrictEqual({children: {kind: 'some', shown: 3, more: 9}, gaps: false});
	expect(
		closeSpaceLayout(twelveChildren, 12, {width: 72, height: 10}, true),
	).toStrictEqual({children: {kind: 'none'}, gaps: true});
	const lone = closeSpaceContent('qa-big', []);
	expect(
		closeSpaceLayout(lone, 0, {width: 72, height: 13}, true),
	).toStrictEqual({
		children: {kind: 'all'},
		gaps: true,
	});
	expect(
		closeSpaceLayout(lone, 0, {width: 72, height: 12}, true),
	).toStrictEqual({
		children: {kind: 'all'},
		gaps: true,
	});
});

// Measured in QA: on a 100x14 window, a parent with one child had no room
// for its blank rows, and a popup sized for them left one row over.
test('a Close Space popup too short for its blank rows is as tall as the rows it draws without them', () => {
	const size = popupSize(
		{
			kind: 'close-space',
			props: {
				spaceName: 'qa-solo',
				currentIssue: null,
				tracker: pickingTracker,
				childSpaces: [{key: 'qa-s1', title: 'Child one'}],
			},
		},
		{cols: 100, rows: 14},
	);
	// Border and padding 4, title, question, the child and the blank row
	// under it, issue state, note, hint.
	expect(size).toStrictEqual({width: 72, height: 11});
});

const agentProfiles = (count: number) => ({
	kind: 'agent-profile' as const,
	props: {
		options: Array.from({length: count}, (_, i) => ({
			name: `agent-${i}`,
			source: '.pappardelle.yml',
		})),
		selected: 'agent-0',
		profileDefault: 'agent-0',
	},
});

test('an agent profile popup stays two rows short of the client', () => {
	// tmux rejects a popup as tall as an 80x20 client with a status line.
	expect(popupSize(agentProfiles(32), {cols: 80, rows: 20}).height).toBe(18);
});

test('an agent profile popup is never narrower than its hint', () => {
	// 60% of 80 columns would wrap the hint onto a row the height doesn't budget.
	expect(popupSize(agentProfiles(5), {cols: 80, rows: 40}).width).toBe(53);
	expect(popupSize(agentProfiles(5), {cols: 200, rows: 40}).width).toBe(120);
});
