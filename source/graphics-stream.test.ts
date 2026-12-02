import {Buffer} from 'node:buffer';
import {test, expect} from 'bun:test';
import {FileTransfers} from './pane-frame-file-transfer.ts';
import {GraphicsStream} from './graphics-stream.ts';

const ESC = '\u001B';
const b64 = (text: string) => Buffer.from(text).toString('base64');
const command = (control: string, payload: string) =>
	`${ESC}_G${control};${payload}${ESC}\\`;
const wrap = (sequence: string) =>
	`${ESC}Ptmux;${sequence.replaceAll(ESC, `${ESC}${ESC}`)}${ESC}\\`;

function stream() {
	const files: string[] = [];
	const graphics = new GraphicsStream(
		new FileTransfers((index, bytes) => {
			files.push(Buffer.from(bytes).toString());
			return `/frames/${index}`;
		}),
	);
	return {graphics, files};
}

const fileUpload = (control: string) =>
	command(`${control},t=f,S=4`, b64('/frames/0'));

test('a bare inline upload becomes a file upload, and the text around it stays', () => {
	const {graphics, files} = stream();
	expect(
		graphics.rewrite(`before${command('a=T,i=1,f=100', b64('abcd'))}after`),
	).toBe(`before${fileUpload('a=T,i=1,f=100')}after`);
	expect(files).toStrictEqual(['abcd']);
});

test('an upload wrapped for tmux in chunks comes out as one wrapped file upload', () => {
	const {graphics, files} = stream();
	const out =
		graphics.rewrite(wrap(command('a=T,i=1,m=1', b64('ab')))) +
		graphics.rewrite(wrap(command('m=0', b64('cd'))));
	expect(out).toBe(wrap(fileUpload('a=T,i=1')));
	expect(files).toStrictEqual(['abcd']);
});

test('a sequence split across reads anywhere is held until it ends', () => {
	const whole = `x${wrap(command('a=T,i=1', b64('abcd')))}y`;
	for (let cut = 1; cut < whole.length; cut++) {
		const {graphics} = stream();
		expect(
			graphics.rewrite(whole.slice(0, cut)) +
				graphics.rewrite(whole.slice(cut)),
		).toBe(`x${wrap(fileUpload('a=T,i=1'))}y`);
	}
});

test('other output, and other passthrough sequences, go through as they came', () => {
	const {graphics, files} = stream();
	const other = `${ESC}[31mred${ESC}[0m${wrap(`${ESC}]52;c;aGk=\u0007`)}${ESC}_Ga=p,i=1${ESC}\\`;
	expect(graphics.rewrite(other)).toBe(other);
	expect(files).toHaveLength(0);
});
