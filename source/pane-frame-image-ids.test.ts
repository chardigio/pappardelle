/* eslint-disable no-bitwise */
import {test, expect, describe} from 'bun:test';
import {ImageIds} from './pane-frame-image-ids.ts';

const ESC = '\u001B';
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const idOf = (command: string) => Number(/i=(\d+)/.exec(command)![1]);
const cells = (red: number, green: number, blue: number) =>
	bytes(`${ESC}[38;2;${red};${green};${blue}m\u{10EEEE}\u{10EEEE}${ESC}[39m`);

// Program image 0x7b_00_01_02, whose cells carry 1;2 in green and blue.
const programId = 0x7b_00_01_02;
const upload = `${ESC}_Ga=T,i=${programId},f=100,m=1,U=1,c=4,r=2;AAAA${ESC}\\`;

test('an upload shown by the cells after it goes to a fresh ID with the same high byte', () => {
	const ids = new ImageIds(0x10);
	const [command] = ids.translate(upload, [cells(0, 1, 2)]);
	const id = idOf(command!);
	expect(id).not.toBe(programId);
	expect(id >>> 24).toBe(0x7b);
	expect(command).toBe(upload.replace(`i=${programId}`, `i=${id}`));
	expect(text(ids.rewriteCells(cells(0, 1, 2)))).toBe(
		text(cells((id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff)),
	);
});

test('an image re-uploaded with its cells cycles through four IDs', () => {
	const ids = new ImageIds(0x10);
	const used = Array.from({length: 6}, () =>
		idOf(ids.translate(upload, [cells(0, 1, 2)])[0]!),
	);
	expect(new Set(used.slice(0, 4)).size).toBe(4);
	expect(used.slice(4)).toStrictEqual(used.slice(0, 2));
});

test('an upload with no cells after it replaces the image its cells already show', () => {
	const ids = new ImageIds(0x10);
	const shown = idOf(ids.translate(upload, [cells(0, 1, 2)])[0]!);
	expect(idOf(ids.translate(upload, [])[0]!)).toBe(shown);
	expect(idOf(ids.translate(upload, [bytes('other text')])[0]!)).toBe(shown);
});

test('commands about an image name the ID it was last given', () => {
	const ids = new ImageIds(0x10);
	const shown = idOf(ids.translate(upload, [cells(0, 1, 2)])[0]!);
	const frameEdit = `${ESC}_Ga=f,r=1,i=${programId},x=0,y=0,s=1,v=1;AAAA${ESC}\\`;
	expect(idOf(ids.translate(frameEdit, [])[0]!)).toBe(shown);
	expect(ids.programId(shown)).toBe(programId);
});

test('deleting an image deletes every ID it was given', () => {
	const ids = new ImageIds(0x10);
	const given = [0, 1].map(() =>
		idOf(ids.translate(upload, [cells(0, 1, 2)])[0]!),
	);
	const deletes = ids.translate(
		`${ESC}_Ga=d,d=I,i=${programId},q=2${ESC}\\`,
		[],
	);
	expect(deletes.map(command => idOf(command))).toStrictEqual(given);
	expect(text(ids.rewriteCells(cells(0, 1, 2)))).toBe(text(cells(0, 1, 2)));
});

test('images a program never shows with cells keep their IDs', () => {
	const ids = new ImageIds(0x10);
	const query = `${ESC}_Ga=q,i=65537,s=1,v=1,f=24;AAAA${ESC}\\`;
	expect(ids.translate(query, [])).toStrictEqual([query]);
	const chunk = `${ESC}_Gm=0;AAAA${ESC}\\`;
	expect(ids.translate(chunk, [cells(0, 1, 2)])).toStrictEqual([chunk]);
});

test('a color split across writes, or among other attributes, is still rewritten', () => {
	const ids = new ImageIds(0x10);
	const id = idOf(ids.translate(upload, [cells(0, 1, 2)])[0]!);
	const color = `${(id >> 16) & 0xff};${(id >> 8) & 0xff};${id & 0xff}`;
	const first = ids.rewriteCells(bytes(`a${ESC}[1;38;2;0;`));
	const second = ids.rewriteCells(bytes(`1;2;48;2;0;1;2mb`));
	expect(text(first) + text(second)).toBe(
		`a${ESC}[1;38;2;${color};48;2;0;1;2mb`,
	);
	expect(text(ids.rewriteCells(bytes(`${ESC}[38:2::0:1:2m`)))).toBe(
		`${ESC}[38:2::${color.replaceAll(';', ':')}m`,
	);
});

describe('when uploads reach the terminal whole', () => {
	// timg animates one placement by alternating two IDs.
	const first = 0x7b_00_01_02;
	const second = 0x7b_00_01_03;
	const uploadOf = (id: number, size = 'c=4,r=2') =>
		`${ESC}_Ga=T,i=${id},f=100,U=1,${size};AAAA${ESC}\\`;
	const cellsOf = (id: number) => cells(0, (id >> 8) & 0xff, id & 0xff);

	// The last command each translate returns is the upload.
	const uploadId = (commands: string[]) => idOf(commands.at(-1)!);

	test('two IDs that take turns at one placement come to share one ID, so its cells keep their color', () => {
		const ids = new ImageIds(0x10, true);
		const own = uploadId(ids.translate(uploadOf(first), [cellsOf(first)]));
		ids.nextFrame();
		ids.translate(uploadOf(second), [cellsOf(second)]);
		ids.nextFrame();
		const back = ids.translate(uploadOf(first), [cellsOf(first)]);
		const shared = uploadId(back);
		// The ID it gives up is deleted, not left in the terminal.
		expect(back.slice(0, -1)).toStrictEqual([
			`${ESC}_Ga=d,d=I,i=${own},q=2${ESC}\\`,
		]);
		ids.nextFrame();
		expect(uploadId(ids.translate(uploadOf(second), [cellsOf(second)]))).toBe(
			shared,
		);
		ids.nextFrame();
		expect(uploadId(ids.translate(uploadOf(first), [cellsOf(first)]))).toBe(
			shared,
		);
		expect(text(ids.rewriteCells(cellsOf(second)))).toBe(
			text(ids.rewriteCells(cellsOf(first))),
		);
	});

	// timg showing two files: the second is drawn below the first, and only
	// its own cells come after its upload.
	test('a second image drawn after the first, the same size, keeps an ID of its own', () => {
		const ids = new ImageIds(0x10, true);
		const shown = uploadId(ids.translate(uploadOf(first), [cellsOf(first)]));
		ids.nextFrame();
		expect(
			uploadId(ids.translate(uploadOf(second), [cellsOf(second)])),
		).not.toBe(shown);
	});

	test('an ID shared by two images still goes when the program that kept it exits', () => {
		const ids = new ImageIds(0x10, true);
		ids.translate(uploadOf(first), [cellsOf(first)]);
		ids.nextFrame();
		ids.translate(uploadOf(second), [cellsOf(second)]);
		ids.nextFrame();
		const shared = uploadId(ids.translate(uploadOf(first), [cellsOf(first)]));
		ids.translate(`${ESC}_Ga=d,d=I,i=${first}${ESC}\\`, []);
		expect(ids.deleteAll().map(command => idOf(command))).toContain(shared);
		expect(ids.programId(shared)).toBe(second);
	});

	test('images shown together, or of another size, keep IDs of their own', () => {
		const ids = new ImageIds(0x10, true);
		const shown = idOf(ids.translate(uploadOf(first), [cellsOf(first)])[0]!);
		expect(
			idOf(
				ids.translate(uploadOf(second), [cellsOf(first), cellsOf(second)])[0]!,
			),
		).not.toBe(shown);
		ids.nextFrame();
		const third = 0x7b_00_01_04;
		expect(
			idOf(ids.translate(uploadOf(third, 'c=8,r=2'), [cellsOf(third)])[0]!),
		).not.toBe(shown);
	});

	test('deleting one of two IDs that share an image keeps it for the other', () => {
		const ids = new ImageIds(0x10, true);
		ids.translate(uploadOf(first), [cellsOf(first)]);
		ids.nextFrame();
		ids.translate(uploadOf(second), [cellsOf(second)]);
		ids.nextFrame();
		ids.translate(uploadOf(first), [cellsOf(first)]);
		expect(
			ids.translate(`${ESC}_Ga=d,d=I,i=${first}${ESC}\\`, []),
		).toStrictEqual([]);
	});
});
