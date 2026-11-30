import {expect, test} from 'bun:test';
import {terminalColor, textAttributes} from '../../source/tui-style.ts';
import {
	cells,
	diffFrames,
	fromAnsi,
	isBlankLine,
	renderFrame,
} from './frame.ts';

const sample = (
	<box flexDirection="column">
		<text wrapMode="none">
			<span fg={terminalColor('red')}>ab</span>
			<span fg={terminalColor()}>c</span>
			<span fg={terminalColor('#de7356')}>d</span>
		</text>
		<text
			wrapMode="none"
			fg={terminalColor('blue')}
			attributes={textAttributes({inverse: true, dim: true})}
		>
			🎨x
		</text>
	</box>
);

test('palette slots, the default color and RGB keep their identity', async () => {
	const frame = await renderFrame(sample, 6, 2);
	expect(frame.lines[0]!.slice(0, 3)).toEqual([
		['ab', 1, 'd', 0, 2],
		['c', 'd', 'd', 0, 1],
		['d', '#de7356', 'd', 0, 1],
	]);
});

test('attributes survive capture and wide graphemes get their own span', async () => {
	const frame = await renderFrame(sample, 6, 2);
	const inverseDim = textAttributes({inverse: true, dim: true});
	expect(frame.lines[1]!.slice(0, 2)).toEqual([
		['🎨', 4, 4, inverseDim, 2],
		['x', 4, 4, inverseDim, 1],
	]);
});

test('a tmux capture of the same cells parses to the same frame', async () => {
	const offscreen = await renderFrame(sample, 6, 2);
	// tmux only writes SGR on style changes, so line two inherits nothing here
	// but must still reset correctly, and RGB uses the colon form.
	const captured =
		'\u001B[38;5;1mab\u001B[39mc\u001B[38:2::222:115:86md\u001B[0m\n' +
		'\u001B[2;7m\u001B[38;5;4m\u001B[48;5;4m🎨x\u001B[0m';
	expect(diffFrames(offscreen, fromAnsi(captured, 6, 2))).toEqual([]);
});

test('style carries across lines when tmux omits a repeated SGR', () => {
	const frame = fromAnsi('\u001B[38;5;1m║ \n║', 2, 2);
	expect(frame.lines[1]![0]).toEqual(['║', 1, 'd', 0, 1]);
});

/** [fg, bg, attributes] of the last cell of a one-row capture. */
function lastStyle(ansi: string) {
	const cell = cells(fromAnsi(ansi, 8, 1))[0]!.at(-1)!;
	return [cell.fg, cell.bg, cell.attrs];
}

test('SGR 0 resets colors and every attribute', () => {
	expect(lastStyle('\u001B[1;2;3;4;7;9;31;42ma\u001B[0mb')).toEqual([
		'd',
		'd',
		0,
	]);
});

test('each SGR off code clears only its own attributes', () => {
	const style = textAttributes;
	expect(lastStyle('\u001B[1;2;3ma\u001B[22mb')).toEqual([
		'd',
		'd',
		style({italic: true}),
	]);
	expect(lastStyle('\u001B[7;1ma\u001B[27mb')).toEqual([
		'd',
		'd',
		style({bold: true}),
	]);
	expect(lastStyle('\u001B[4;9ma\u001B[24mb')).toEqual([
		'd',
		'd',
		style({strikethrough: true}),
	]);
});

test('bright colors are palette slots 8 to 15', () => {
	expect(lastStyle('\u001B[91;102mx')).toEqual([9, 10, 0]);
	expect(lastStyle('\u001B[97;100mx')).toEqual([15, 8, 0]);
});

test('colon sub-parameters keep their meaning', () => {
	const underline = textAttributes({underline: true});
	expect(lastStyle('\u001B[4:3mx')).toEqual(['d', 'd', underline]);
	expect(lastStyle('\u001B[4m\u001B[4:0mx')).toEqual(['d', 'd', 0]);
	expect(lastStyle('\u001B[38:2:1:10:20:30mx')).toEqual(['#0a141e', 'd', 0]);
	expect(lastStyle('\u001B[38:2:10:20:30mx')).toEqual(['#0a141e', 'd', 0]);
	expect(lastStyle('\u001B[48:5:9mx')).toEqual(['d', 9, 0]);
});

test('underline color is skipped with its parameters', () => {
	expect(lastStyle('\u001B[58;2;1;2;3mx')).toEqual(['d', 'd', 0]);
	expect(lastStyle('\u001B[58;5;9;31mx')).toEqual([1, 'd', 0]);
	expect(lastStyle('\u001B[58:2::1:2:3;31mx')).toEqual([1, 'd', 0]);
	expect(lastStyle('\u001B[1;59mx')).toEqual([
		'd',
		'd',
		textAttributes({bold: true}),
	]);
});

test('text past the frame width is cropped', () => {
	expect(fromAnsi('abcdef', 3, 1).lines[0]).toEqual([['abc', 'd', 'd', 0, 3]]);
});

test('a wide grapheme that does not fit ends the row', () => {
	expect(fromAnsi('abcd🎨ef', 5, 1).lines[0]).toEqual([
		['abcd', 'd', 'd', 0, 4],
	]);
});

test('styles past the crop edge still carry to the next row', () => {
	const frame = fromAnsi('abc\u001B[31mdef\nx', 2, 2);
	expect(frame.lines[1]).toEqual([['x', 1, 'd', 0, 1]]);
});

test('a tab advances to the next multiple of 8 columns', () => {
	const row = cells(fromAnsi('ab\tc\td', 12, 1))[0]!;
	expect(row.map(cell => cell.char).join('')).toBe('ab      c   ');
});

test('OSC hyperlinks are not text', () => {
	const link = (end: string) =>
		`\u001B]8;;https://example.com${end}link\u001B]8;;${end}!`;
	expect(fromAnsi(link('\u001B\\'), 8, 1).lines[0]).toEqual([
		['link!', 'd', 'd', 0, 5],
	]);
	expect(fromAnsi(link('\u0007'), 8, 1).lines[0]).toEqual([
		['link!', 'd', 'd', 0, 5],
	]);
});

test('a space counts as blank only when it draws nothing', () => {
	const empty = fromAnsi('', 2, 1);
	for (const sgr of ['4', '9', '7', '41'])
		expect(diffFrames(fromAnsi(`\u001B[${sgr}m `, 2, 1), empty).length).toBe(1);
	expect(diffFrames(fromAnsi('\u001B[1;3m ', 2, 1), empty)).toEqual([]);
	expect(isBlankLine(fromAnsi('\u001B[4m ', 2, 1).lines[0]!)).toBe(false);
	expect(isBlankLine(fromAnsi('\u001B[1m ', 2, 1).lines[0]!)).toBe(true);
});
