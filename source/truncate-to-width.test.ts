/**
 * STA-1565 follow-up: the ticket-rail title must be truncated by *display width*,
 * not by UTF-16 code units. The old `title.slice(0, n)` counted a ✨ (U+2728) as
 * one code unit while the renderer lays it out at two cells, so a kept ✨
 * pushed the title one column past its budget and shoved the right-aligned rail
 * icons out of alignment. These tests pin that the truncated title never
 * exceeds its cell budget, for plain text and for the emoji classes that
 * tripped the old slice.
 */
import {test, expect} from 'bun:test';
import {TextBuffer, type WidthMethod} from '@opentui/core';
import {displayWidth} from './text-measure.ts';
import {
	alignRunsRight,
	truncateRunsToWidth,
	truncateToWidth,
} from './truncate-to-width.ts';

test('short text is returned unchanged', () => {
	expect(truncateToWidth('Migrate the VPC', 40, 'unicode')).toBe(
		'Migrate the VPC',
	);
});

test('plain text longer than the budget is sliced and ellipsised to fit', () => {
	const out = truncateToWidth('Migrate the VPC and RDS now', 12, 'unicode');
	expect(out).toBe('Migrate the…');
	expect(Bun.stringWidth(out)).toBe(12);
});

test('a ✨ in the title no longer overflows the budget (the regression)', () => {
	const budget = 12;
	const out = truncateToWidth(
		'✨ Migrate the VPC and RDS now',
		budget,
		'unicode',
	);
	// The old `title.slice(0, budget - 1) + '…'` produced "✨ Migrate t…",
	// whose layout width is 13 — one cell over the 12-cell budget.
	expect(
		Bun.stringWidth(out) <= budget,
		`"${out}" is ${Bun.stringWidth(out)} cells, must be <= ${budget}`,
	).toBe(true);
});

test('every kept ✨ counts as two cells, never overflowing', () => {
	for (const budget of [4, 7, 10, 15, 20]) {
		for (const title of [
			'✨ sparkle at the front',
			'make it ✨ sparkle ✨ now',
			'✨✨✨✨ all sparkles ✨✨✨✨',
		]) {
			const out = truncateToWidth(title, budget, 'unicode');
			expect(
				Bun.stringWidth(out) <= budget,
				`budget ${budget}, title "${title}" -> "${out}" (${Bun.stringWidth(
					out,
				)} cells)`,
			).toBe(true);
		}
	}
});

test('astral and VS16 emoji are measured/cut as whole graphemes', () => {
	// 🍝 is a surrogate pair (2 code units); ⚙️ is base + VS16 (2 code points).
	// Both must be counted as their full cell width and never split.
	for (const title of ['🍝 pasta night out', '⚙️ settings and config']) {
		const out = truncateToWidth(title, 8, 'unicode');
		expect(
			Bun.stringWidth(out) <= 8,
			`"${out}" is ${Bun.stringWidth(out)} cells`,
		).toBe(true);
		// No lone surrogate / dangling combining mark left at the cut.
		expect(out.replace(/…$/, ''), 'no split surrogate').not.toMatch(
			/[\uD800-\uDBFF]$/,
		);
	}
});

test('a non-positive budget yields an empty string', () => {
	expect(truncateToWidth('anything', 0, 'unicode')).toBe('');
	expect(truncateToWidth('anything', -5, 'unicode')).toBe('');
});

test('exact-fit text is not truncated', () => {
	expect(truncateToWidth('123456', 6, 'unicode')).toBe('123456');
});

const runsText = (runs: Array<{text: string}>) =>
	runs.map(run => run.text).join('');

test('styled runs that fit are kept whole', () => {
	const runs = [
		{text: 'g   ', fg: 'yellow'},
		{text: 'Open PR', fg: undefined},
	];
	expect(truncateRunsToWidth(runs, 11, 'unicode')).toStrictEqual(runs);
});

test('the run crossing the budget is cut, carries the ellipsis, and later runs are dropped', () => {
	const runs = [
		{text: 'g   ', fg: 'yellow'},
		{text: 'Open PR / MR in browser', fg: 'white'},
		{text: ' (custom)', fg: 'magenta'},
	];
	const out = truncateRunsToWidth(runs, 12, 'unicode');
	expect(runsText(out)).toBe('g   Open PR…');
	expect(Bun.stringWidth(runsText(out))).toBe(12);
	expect(out.map(run => run.fg)).toStrictEqual(['yellow', 'white']);
});

// OpenTUI's own widths, which no width table matches in every case: a soft
// hyphen takes a cell under tmux's unicode method, a Devanagari spacing mark
// does not, and the wcwidth method used outside tmux on terminals without mode
// 2027 counts every emoji code point.
test('a soft-hyphenated title stays within the cells OpenTUI draws', () => {
	const out = truncateToWidth(
		'Re­write the con­fig mi­gra­tion',
		16,
		'unicode',
	);
	expect(displayWidth(out, 'unicode') <= 16, `"${out}" overflows`).toBe(true);
});

test('Devanagari that fits as OpenTUI draws it is not cut', () => {
	expect(truncateToWidth('किताब', 3, 'unicode')).toBe('किताब');
});

test('emoji are measured as wcwidth draws them outside tmux', () => {
	const out = truncateToWidth('👍🏽👨‍👩‍👧 ship it', 8, 'wcwidth');
	expect(displayWidth(out, 'wcwidth') <= 8, `"${out}" overflows`).toBe(true);
});

test('styled runs stay within the cells OpenTUI draws', () => {
	const out = truncateRunsToWidth(
		[{text: 'g '}, {text: '👍🏽 ship it'}, {text: ' (custom)'}],
		10,
		'wcwidth',
	);
	expect(
		displayWidth(runsText(out), 'wcwidth') <= 10,
		`"${runsText(out)}" overflows`,
	).toBe(true);
});

test('a run that ends exactly at the budget still shows that more was cut', () => {
	const out = truncateRunsToWidth(
		[{text: 'abcd'}, {text: 'efgh'}],
		4,
		'unicode',
	);
	expect(runsText(out)).toBe('abc…');
});

const pinnedCuts: Array<[WidthMethod, string, number, string]> = [
	['unicode', '👨‍👩‍👧 family dinner', 8, '👨‍👩‍👧 fami…'],
	['wcwidth', '👨‍👩‍👧 family dinner', 8, '👨‍👩‍👧 …'],
	['unicode', '👍🏽 ship it now', 6, '👍🏽 sh…'],
	['wcwidth', '👍🏽 ship it now', 6, '👍🏽 …'],
	['unicode', '👍🏽👨‍👩‍👧 ship it', 8, '👍🏽👨‍👩‍👧 sh…'],
	['wcwidth', '👍🏽👨‍👩‍👧 ship it', 8, '👍🏽…'],
	['unicode', 'x​y zero width', 6, 'x​y ze…'],
	['unicode', 'ab\ncdefgh', 4, 'ab\nc…'],
	['wcwidth', 'abc\r\ndefgh', 4, 'abc\r\n…'],
];

for (const [widthMethod, title, budget, expected] of pinnedCuts) {
	test(`${widthMethod} cuts ${JSON.stringify(title)} at ${budget} cells`, () => {
		expect(truncateToWidth(title, budget, widthMethod)).toBe(expected);
	});
}

function countSetText(run: () => void): number {
	const original = TextBuffer.prototype.setText;
	let calls = 0;
	TextBuffer.prototype.setText = function (this: TextBuffer, text: string) {
		calls++;
		original.call(this, text);
	};

	try {
		run();
	} finally {
		TextBuffer.prototype.setText = original;
	}

	return calls;
}

test('native layouts per cut title do not grow with the title', () => {
	const short = countSetText(() =>
		truncateToWidth('✨ Migrate the VPC now', 6, 'unicode'),
	);
	const long = countSetText(() =>
		truncateToWidth(
			'✨ Migrate the VPC and RDS clusters to the new account today',
			40,
			'unicode',
		),
	);
	expect(short > 0).toBe(true);
	expect(long).toBe(short);
});

const line = (runs: Array<{text: string}>) =>
	runs.map(run => run.text).join('');
const badge: Array<{text: string; fg?: string}> = [
	{text: '2 errors (e)', fg: 'red'},
];

test('a trailing group that fits is pushed against the right edge', () => {
	const out = alignRunsRight([{text: 'stardust-labs'}], badge, 40, 'unicode');
	expect(line(out)).toBe('stardust-labs' + ' '.repeat(15) + '2 errors (e)');
	expect(out.at(-1)).toEqual(badge[0]!);
});

test('the lead gives up its cells first and keeps a gap before the trailing group', () => {
	const out = alignRunsRight([{text: 'stardust-labs'}], badge, 22, 'unicode');
	expect(line(out)).toBe('stardust… 2 errors (e)');
	expect(Bun.stringWidth(line(out))).toBe(22);
});

test('a trailing group wider than the line is cut, and the lead is dropped', () => {
	expect(
		line(alignRunsRight([{text: 'stardust-labs'}], badge, 8, 'unicode')),
	).toBe('2 error…');
});

test('with no trailing group the lead is only truncated', () => {
	expect(
		line(alignRunsRight([{text: 'stardust-labs'}], [], 8, 'unicode')),
	).toBe('stardus…');
});
