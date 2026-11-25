import {Buffer} from 'node:buffer';
import {test, expect} from 'bun:test';
import {FILE_RING, FileTransfers} from './pane-frame-file-transfer.ts';

const ESC = '\u001B';
const command = (control: string, payload?: string) =>
	`${ESC}_G${control}${payload === undefined ? '' : `;${payload}`}${ESC}\\`;
const b64 = (text: string) => Buffer.from(text).toString('base64');

function transfers() {
	const files: Array<{index: number; text: string}> = [];
	const rewriter = new FileTransfers((index, bytes) => {
		files.push({index, text: Buffer.from(bytes).toString()});
		return `/frames/${index}`;
	});
	return {rewriter, files};
}

test("a chunked inline upload goes out once, as a file holding all its chunks' pixels", () => {
	const {rewriter, files} = transfers();
	expect(
		rewriter.rewrite(command('a=T,i=7,f=100,U=1,m=1,q=2', b64('ab'))),
	).toStrictEqual([]);
	expect(rewriter.rewrite(command('m=1,q=2', b64('cd')))).toStrictEqual([]);
	expect(rewriter.rewrite(command('m=0,q=2', b64('ef')))).toStrictEqual([
		command('a=T,i=7,f=100,U=1,q=2,t=f,S=6', b64('/frames/0')),
	]);
	expect(files).toStrictEqual([{index: 0, text: 'abcdef'}]);
});

test('an upload in one command goes out as a file at once', () => {
	const {rewriter} = transfers();
	expect(
		rewriter.rewrite(command('i=3,f=32,s=1,v=1', b64('rgba'))),
	).toStrictEqual([command('i=3,f=32,s=1,v=1,t=f,S=4', b64('/frames/0'))]);
});

test('commands that carry no inline pixels pass through', () => {
	const {rewriter, files} = transfers();
	for (const unchanged of [
		command('a=T,t=f,i=1', b64('/some/file')),
		command('a=p,i=1,p=2'),
		command('a=d,d=I,i=1'),
		command('a=q,i=31341,s=1,v=1,t=d,f=24', 'AAAA'),
	])
		expect(rewriter.rewrite(unchanged)).toStrictEqual([unchanged]);
	expect(files).toHaveLength(0);
});

test('files are written again only after a full ring of newer uploads', () => {
	const {rewriter, files} = transfers();
	for (let upload = 0; upload <= FILE_RING; upload++)
		rewriter.rewrite(command('a=T,i=1', b64('x')));
	expect(files.map(({index}) => index)).toStrictEqual([
		...Array.from({length: FILE_RING}, (_, index) => index),
		0,
	]);
});
