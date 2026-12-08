import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {postToSession, sessionInboxFromEnv} from './session-inbox.ts';

async function inbox(): Promise<{socket: string; received: Promise<string>}> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'));
	const socket = path.join(dir, 'in.sock');
	let settle!: (text: string) => void;
	const received = new Promise<string>(resolve => {
		settle = resolve;
	});
	const server = net.createServer(connection => {
		let text = '';
		connection.on('data', chunk => {
			text += chunk.toString();
		});
		connection.on('end', () => {
			settle(text);
			server.close();
			fs.rmSync(dir, {recursive: true, force: true});
		});
	});
	await new Promise<void>(resolve => {
		server.listen(socket, resolve);
	});
	return {socket, received};
}

test('a post proves the session with its token, then sends the text as a user message', async () => {
	const {socket, received} = await inbox();
	expect(await postToSession({socket, token: 'tok'}, 'hello')).toBe(true);
	const text = await received;
	const lines = text.split('\n').filter(Boolean);
	expect(lines.map(line => JSON.parse(line) as unknown)).toEqual([
		{type: 'auth', token: 'tok'},
		{type: 'user', message: {role: 'user', content: 'hello'}},
	]);
});

test('a post to a socket no session listens on reports it was not taken', async () => {
	expect(
		await postToSession(
			{socket: path.join(os.tmpdir(), 'no-such-inbox.sock'), token: undefined},
			'hello',
		),
	).toBe(false);
});

test('only a Claude Code session has an inbox', () => {
	expect(sessionInboxFromEnv({})).toBeNull();
	expect(
		sessionInboxFromEnv({
			CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/cc-socks/1.sock',
			CLAUDE_CODE_MESSAGING_TOKEN: 't',
		}),
	).toEqual({socket: '/tmp/cc-socks/1.sock', token: 't'});
});
