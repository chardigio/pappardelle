import {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {
	FILE_RING,
	FileTransfers,
	frameFileWriter,
	removeAbandonedFrameFiles,
} from './pane-frame-file-transfer.ts';

const ESC = '\u001B';
const command = (control: string, payload?: string) =>
	`${ESC}_G${control}${payload === undefined ? '' : `;${payload}`}${ESC}\\`;
const b64 = (text: string) => Buffer.from(text).toString('base64');

function transfers() {
	const files: Array<{index: number; text: string}> = [];
	const rewriter = new FileTransfers(async (index, bytes) => {
		files.push({index, text: Buffer.from(bytes).toString()});
		return `/frames/${index}`;
	});
	return {rewriter, files};
}

test("a chunked inline upload goes out once, as a file holding all its chunks' pixels", async () => {
	const {rewriter, files} = transfers();
	expect(
		(await rewriter.rewrite(command('a=T,i=7,f=100,U=1,m=1,q=2', b64('ab')))),
	).toStrictEqual([]);
	expect((await rewriter.rewrite(command('m=1,q=2', b64('cd'))))).toStrictEqual([]);
	expect((await rewriter.rewrite(command('m=0,q=2', b64('ef'))))).toStrictEqual([
		command('a=T,i=7,f=100,U=1,q=2,t=f,S=6', b64('/frames/0')),
	]);
	expect(files).toStrictEqual([{index: 0, text: 'abcdef'}]);
});

test('an upload in one command goes out as a file at once', async () => {
	const {rewriter} = transfers();
	expect(
		(await rewriter.rewrite(command('i=3,f=32,s=1,v=1', b64('rgba')))),
	).toStrictEqual([command('i=3,f=32,s=1,v=1,t=f,S=4', b64('/frames/0'))]);
});

test('commands that carry no inline pixels pass through', async () => {
	const {rewriter, files} = transfers();
	for (const unchanged of [
		command('a=T,t=f,i=1', b64('/some/file')),
		command('a=p,i=1,p=2'),
		command('a=d,d=I,i=1'),
		command('a=q,i=31341,s=1,v=1,t=d,f=24', 'AAAA'),
	])
		expect((await rewriter.rewrite(unchanged))).toStrictEqual([unchanged]);
	expect(files).toHaveLength(0);
});

test('files are written again only after a full ring of newer uploads', async () => {
	const {rewriter, files} = transfers();
	for (let upload = 0; upload <= FILE_RING; upload++)
		(await rewriter.rewrite(command('a=T,i=1', b64('x'))));
	expect(files.map(({index}) => index)).toStrictEqual([
		...Array.from({length: FILE_RING}, (_, index) => index),
		0,
	]);
});

test('file rings of processes that are gone are removed, and live ones kept', async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rings-'));
	try {
		const gone = spawnSync('/bin/sh', ['-c', 'exit 0']).pid!;
		mkdirSync(path.join(dir, `pappardelle-frames-${gone}-abc`));
		mkdirSync(path.join(dir, `pappardelle-frames-${process.pid}-def`));
		mkdirSync(path.join(dir, 'unrelated'));
		await removeAbandonedFrameFiles(dir);
		expect(readdirSync(dir).sort()).toStrictEqual(
			[`pappardelle-frames-${process.pid}-def`, 'unrelated'].sort(),
		);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('an upload whose file cannot be written goes out inline, as it came', async () => {
	const rewriter = new FileTransfers(async () => {
		throw new Error('ENOSPC');
	});
	const chunks = [
		command('a=T,i=7,f=100,m=1', b64('ab')),
		command('m=0', b64('cd')),
	];
	expect((await rewriter.rewrite(chunks[0]!))).toStrictEqual([]);
	expect((await rewriter.rewrite(chunks[1]!))).toStrictEqual(chunks);
});

test('a file written again leaves a terminal still reading its last upload that one, whole', async () => {
	const writer = await frameFileWriter();
	try {
		const file = await writer.write(0, Buffer.from('first'));
		const pending = openSync(file, 'r');
		try {
			expect(await writer.write(0, Buffer.from('second, longer'))).toBe(file);
			expect(readFileSync(pending, 'utf8')).toBe('first');
		} finally {
			closeSync(pending);
		}

		expect(readFileSync(file, 'utf8')).toBe('second, longer');
		expect(readdirSync(path.dirname(file))).toStrictEqual(['0']);
	} finally {
		writer.dispose();
	}
});

test('a file holds the later of two uploads written to it at once, whatever their sizes', async () => {
	const writer = await frameFileWriter();
	try {
		const big = Buffer.alloc(16 * 1024 * 1024, 'a');
		const [file] = await Promise.all([
			writer.write(0, big),
			writer.write(0, Buffer.from('later')),
		]);
		expect(readFileSync(file, 'utf8')).toBe('later');
	} finally {
		writer.dispose();
	}
});

test('a write that fails leaves later writes going', async () => {
	const writer = await frameFileWriter();
	try {
		const file = await writer.write(0, Buffer.from('x'));
		rmSync(file);
		mkdirSync(file);
		const failed = writer.write(0, Buffer.from('y')).then(
			() => 'written',
			() => 'failed',
		);
		const next = writer.write(1, Buffer.from('z'));
		expect(readFileSync(await next, 'utf8')).toBe('z');
		expect(await failed).toBe('failed');
	} finally {
		writer.dispose();
	}
});
