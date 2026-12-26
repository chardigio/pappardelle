import {Buffer} from 'node:buffer';
import {expect, test} from 'bun:test';
import {OutputEndMark} from './output-end-mark.ts';

/** What is passed on of `reads`, one after another. */
function passedOn(mark: OutputEndMark, reads: Buffer[]): string {
	return Buffer.concat(reads.map(read => mark.cut(read))).toString();
}

test('the mark is taken out of the output wherever a read ends in it, and what follows it is kept', () => {
	const {length} = new OutputEndMark().bytes;
	for (let split = 0; split <= length; split++) {
		const mark = new OutputEndMark();
		const output = passedOn(mark, [
			Buffer.concat([Buffer.from('last'), mark.bytes.subarray(0, split)]),
			Buffer.concat([mark.bytes.subarray(split), Buffer.from(' left over')]),
			Buffer.from(', and more'),
		]);
		expect(output).toBe('last left over, and more');
		expect(mark.read).toBe(true);
	}
});

test('the mark is found when it is read a byte at a time', () => {
	const mark = new OutputEndMark();
	const reads = [...Buffer.concat([Buffer.from('last'), mark.bytes])];
	expect(
		passedOn(
			mark,
			reads.map(byte => Buffer.of(byte)),
		),
	).toBe('last');
	expect(mark.read).toBe(true);
});

test('output that only starts like the mark is passed on, at the latest when asked for', () => {
	const mark = new OutputEndMark();
	expect(
		passedOn(mark, [
			Buffer.from('a\u001B'),
			Buffer.from(']0;title\u0007b\u001B'),
		]),
	).toBe('a\u001B]0;title\u0007b');
	expect(mark.takeHeldBack().toString()).toBe('\u001B');
	expect(mark.takeHeldBack()).toHaveLength(0);
	expect(mark.read).toBe(false);
});
