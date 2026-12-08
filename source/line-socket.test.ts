import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {leaveStaleSocket} from '../test/helpers/stale-socket.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {
	LineReader,
	connectLineSocket,
	listenLineSockets,
	type LineEvents,
	type LineSocket,
} from './line-socket.ts';

const MEBIBYTE = 1024 * 1024;

function testSocketPath(): string {
	return path.join(tempDir('papp-ls-'), 'l.sock');
}

/** The listening side's end of each connection, with what it has heard. */
type End = {socket: LineSocket; heard: string[]};

function serve(
	socketPath: string,
	onLine: (end: End, line: string) => void = () => {},
): End[] {
	const ends: End[] = [];
	const listener = listenLineSockets(socketPath, socket => {
		const end: End = {socket, heard: []};
		ends.push(end);
		return {
			line(line) {
				end.heard.push(line);
				onLine(end, line);
			},
			closed() {
				end.heard.push('<closed>');
			},
		};
	});
	teardown(() => {
		for (const end of ends) end.socket.close();
		listener.close();
	});
	return ends;
}

async function served(ends: End[]): Promise<End> {
	await until(() => ends.length === 1, {what: 'the connection to be accepted'});
	return ends[0]!;
}

async function connected(
	socketPath: string,
	events: Partial<LineEvents> = {},
): Promise<LineSocket> {
	const dialed = await connectLineSocket(socketPath, () => ({
		line() {},
		closed() {},
		...events,
	}));
	if (dialed.kind !== 'connected') throw new Error(dialed.message);
	teardown(() => {
		dialed.socket.close();
	});
	return dialed.socket;
}

/**
 * A peer that shares nothing with the wrapper, as a hook or an older build
 * is. It reads nothing until it is resumed.
 */
async function stoppedPeer(socketPath: string): Promise<net.Socket> {
	const peer = net.connect(socketPath);
	peer.on('error', () => {});
	teardown(() => {
		peer.destroy();
	});
	await new Promise((resolve, reject) => {
		peer.once('connect', resolve);
		peer.once('error', reject);
	});
	peer.pause();
	return peer;
}

test('a line is handed over once its end has arrived, whatever the chunks', () => {
	const reader = new LineReader();
	expect(reader.feed('{"a"')).toStrictEqual([]);
	expect(reader.feed(':1}\n{"b":2}\n{"c"')).toStrictEqual([
		'{"a":1}',
		'{"b":2}',
	]);
	expect(reader.feed(':3}')).toStrictEqual([]);
	expect(reader.feed('\n')).toStrictEqual(['{"c":3}']);
});

test('what the kernel does not take is kept, and arrives whole and in order once the peer reads', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath);
	const peer = await stoppedPeer(socketPath);
	const {socket} = await served(ends);

	const lines = Array.from(
		{length: 16},
		(_, index) => `${index}:${'x'.repeat(MEBIBYTE / 4)}`,
	);
	for (const line of lines) socket.write(`${line}\n`);
	expect(socket.pendingBytes).toBeGreaterThan(0);

	const reader = new LineReader();
	const received: string[] = [];
	peer.setEncoding('utf8');
	peer.on('data', (text: string) => {
		received.push(...reader.feed(text));
	});
	peer.resume();
	await until(() => received.length === lines.length, {
		what: 'every line to arrive',
		timeoutMs: 20_000,
	});

	expect(received.map(line => line.slice(0, 3))).toStrictEqual(
		lines.map(line => line.slice(0, 3)),
	);
	expect(received.join('\n') === lines.join('\n')).toBe(true);
	expect(socket.pendingBytes).toBe(0);
});

test('pendingBytes is what the kernel has not taken', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath);
	const peer = await stoppedPeer(socketPath);
	const {socket} = await served(ends);
	const total = 4 * MEBIBYTE;

	socket.write('x'.repeat(total));
	const pending = socket.pendingBytes;
	// What the kernel took still reaches the peer after the close.
	socket.close();
	let received = 0;
	peer.on('data', (bytes: Uint8Array) => {
		received += bytes.length;
	});
	const hungUp = new Promise(resolve => {
		peer.once('close', resolve);
	});
	peer.resume();
	await hungUp;

	expect(pending).toBeGreaterThan(0);
	expect(received).toBe(total - pending);
});

test('written() is true at once with nothing kept, and otherwise once the peer has read it', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath);
	const peer = await stoppedPeer(socketPath);
	const {socket} = await served(ends);

	socket.write('small\n');
	expect(await socket.written()).toBe(true);

	socket.write('x'.repeat(4 * MEBIBYTE));
	let written: boolean | undefined;
	const settled = socket.written().then(value => {
		written = value;
	});
	await Bun.sleep(20);
	expect(written).toBe(undefined);

	peer.resume();
	await settled;
	expect(written).toBe(true);
});

test('written() is false when the connection ended before the kernel took everything', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath);
	const peer = await stoppedPeer(socketPath);
	const {socket} = await served(ends);

	socket.write('x'.repeat(4 * MEBIBYTE));
	const written = socket.written();
	peer.destroy();

	expect(await written).toBe(false);
	expect(await socket.written()).toBe(false);
	expect(socket.pendingBytes).toBe(0);
});

test('a character split across two chunks arrives whole', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath);
	const peer = await stoppedPeer(socketPath);
	const end = await served(ends);
	const encoder = new TextEncoder();
	const split = encoder.encode('é🍝\n');

	// The first line arriving shows the chunk that ends inside 🍝 was read.
	peer.write(encoder.encode('first\n'));
	peer.write(split.subarray(0, 4));
	await until(() => end.heard.length === 1, {what: 'the first chunk'});
	peer.write(split.subarray(4));
	await until(() => end.heard.length === 2, {what: 'the rest of the line'});

	expect(end.heard).toStrictEqual(['first', 'é🍝']);
});

test('a write that finds the peer gone ends the connection at once, and closed is told once, after the write', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath);
	const peer = await connected(socketPath);
	const end = await served(ends);

	// In one turn of the loop, so the write meets a peer whose close Bun has
	// not reported yet.
	peer.close();
	end.socket.write('late\n');

	expect(end.heard).toStrictEqual([]);
	expect(end.socket.pendingBytes).toBe(0);
	expect(await end.socket.written()).toBe(false);
	end.socket.write('later\n');
	await Bun.sleep(20);
	expect(end.heard).toStrictEqual(['<closed>']);
});

test('closed comes after the lines that had arrived, when answering one of them finds the peer gone', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath, (end, line) => {
		end.socket.write(`answer to ${line}\n`);
	});
	const peer = await connected(socketPath);

	peer.write('one\ntwo\n');
	peer.close();
	const end = await served(ends);
	await until(() => end.heard.includes('<closed>'), {what: 'the close'});

	expect(end.heard).toStrictEqual(['one', 'two', '<closed>']);
});

test('close() returns before closed is told, so a cleanup that closes is not entered again', async () => {
	const socketPath = testSocketPath();
	serve(socketPath);
	let cleaning = false;
	const told: string[] = [];
	const socket = await connected(socketPath, {
		closed() {
			told.push(cleaning ? 'inside the cleanup' : 'after the cleanup');
		},
	});

	cleaning = true;
	socket.close();
	socket.close();
	cleaning = false;
	await Bun.sleep(20);

	expect(told).toStrictEqual(['after the cleanup']);
});

test('a line handler that closes still gets the rest of its chunk, then closed', async () => {
	const socketPath = testSocketPath();
	const ends = serve(socketPath, end => {
		end.socket.close();
	});
	const peer = await stoppedPeer(socketPath);
	const end = await served(ends);

	peer.write('one\ntwo\n');
	await until(() => end.heard.includes('<closed>'), {what: 'the close'});

	expect(end.heard).toStrictEqual(['one', 'two', '<closed>']);
});

test('connecting where nothing listens is nobody-listening: no socket file, or one a killed process left', async () => {
	const missing = testSocketPath();
	const stale = testSocketPath();
	await leaveStaleSocket(stale);
	const events = () => ({line() {}, closed() {}});

	expect(await connectLineSocket(missing, events)).toStrictEqual({
		kind: 'nobody-listening',
		message: `connect ENOENT ${missing}`,
	});
	expect(await connectLineSocket(stale, events)).toStrictEqual({
		kind: 'nobody-listening',
		message: `connect ECONNREFUSED ${stale}`,
	});
});

test('a connect that fails any other way is failed, with what failed', async () => {
	const locked = path.join(tempDir('papp-ls-'), 'locked');
	fs.mkdirSync(locked);
	const socketPath = path.join(locked, 'l.sock');
	serve(socketPath);
	fs.chmodSync(locked, 0o000);
	teardown(() => {
		fs.chmodSync(locked, 0o700);
	});

	expect(
		await connectLineSocket(socketPath, () => ({line() {}, closed() {}})),
	).toStrictEqual({kind: 'failed', message: `connect EACCES ${socketPath}`});
});

test('listening on a path that is taken throws', () => {
	const socketPath = testSocketPath();
	serve(socketPath);

	expect(() =>
		listenLineSockets(socketPath, () => ({line() {}, closed() {}})),
	).toThrow();
});
