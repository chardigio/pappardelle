import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {startFakeCore} from '../../test/helpers/fake-hc.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	CoreConnection,
	coreStarter,
	type CoreConnectionOptions,
} from './client.ts';
import {runJsonCli} from './cli.ts';
import {succeeded, type HerdrResult} from './failure.ts';

const terminals = {terminals: [], hidden_finished: 0, machines: []};

function socketPath(): string {
	return path.join(tempDir('hcc-'), 'core.sock');
}

function connection(
	options: Partial<CoreConnectionOptions> & {socket: string},
): CoreConnection {
	const client = new CoreConnection({
		start: async () => succeeded(undefined),
		...options,
	});
	teardown(() => {
		client.close();
	});
	return client;
}

test('a call after the core dropped the connection reconnects', async () => {
	const socket = socketPath();
	const core = await startFakeCore(socket, () => ({result: terminals}));
	const client = connection({socket});
	const before = await client.call('terminal.list');
	expect(before.ok).toBe(true);

	core.dropClients();
	// The close reaches the client asynchronously.
	await Bun.sleep(20);

	expect(await client.call('terminal.list')).toEqual(succeeded(terminals));
});

test('a failed first connect is not remembered', async () => {
	const socket = socketPath();
	// This start leaves no core behind; one is up by the second call.
	const client = connection({socket, start: async () => succeeded(undefined)});

	const first = await client.call('terminal.list');
	expect(first.ok ? null : first.failure.kind).toBe('server_not_running');

	await startFakeCore(socket, () => ({result: terminals}));
	expect(await client.call('terminal.list')).toEqual(succeeded(terminals));
});

test('with no socket the client starts the core once and retries', async () => {
	const socket = socketPath();
	let starts = 0;
	const client = connection({
		socket,
		async start(): Promise<HerdrResult<void>> {
			starts++;
			await startFakeCore(socket, () => ({result: terminals}));
			return succeeded(undefined);
		},
	});

	expect(await client.call('terminal.list')).toEqual(succeeded(terminals));
	expect(await client.call('terminal.list')).toEqual(succeeded(terminals));
	expect(starts).toBe(1);
});

test('with no hc installed the failure is hc_missing', async () => {
	const socket = socketPath();
	const client = connection({
		socket,
		start: coreStarter(socket, {
			executable: path.join(tempDir('nohc-'), 'hc'),
			env: {PATH: process.env['PATH']},
		}),
	});

	const result = await client.call('terminal.list');
	expect(result.ok ? null : result.failure.kind).toBe('hc_missing');
});

test("a core it starts inherits nothing that names the starter's space or tmux pane", async () => {
	const dir = tempDir('hcenv-');
	const socket = path.join(dir, 'core.sock');
	const hc = path.join(dir, 'hc');
	fs.writeFileSync(
		hc,
		`#!/bin/sh\nenv > '${path.join(dir, 'env')}'\necho '{"started":true}'\n`,
		{mode: 0o755},
	);
	const start = coreStarter(socket, {
		executable: hc,
		env: {
			PATH: process.env['PATH'],
			PAPPARDELLE_SPACE: 'STA-1',
			PAPPARDELLE_REPO: 'repo',
			TMUX: '/tmp/tmux-1/default,1,0',
			TMUX_PANE: '%3',
			EDITOR: 'vi',
		},
	});

	const started = await start();
	expect(started.ok).toBe(true);
	const env = fs.readFileSync(path.join(dir, 'env'), 'utf8').split('\n');
	expect(env).toContain('EDITOR=vi');
	expect(env).toContain(`HC_SOCKET=${socket}`);
	expect(env.filter(line => /^(PAPPARDELLE_|TMUX)/.test(line))).toEqual([]);
});

test('a send may outlast the call timeout and still finishes within the send timeout', async () => {
	const socket = socketPath();
	await startFakeCore(socket, async method => {
		if (method === 'terminal.send') await Bun.sleep(60);
		return {result: {started: true, status: 'working', turn: 1}};
	});
	const client = connection({socket, callTimeoutMs: 20, sendTimeoutMs: 1000});

	const sent = await client.call('terminal.send', {terminal: 't1', text: 'hi'});
	expect(sent.ok).toBe(true);
});

test('a core that does not answer in time is a transport timeout', async () => {
	const socket = socketPath();
	await startFakeCore(socket, () => ({silent: true}));
	const client = connection({socket, callTimeoutMs: 20});

	const result = await client.call('terminal.list');
	expect(result.ok ? null : result.failure).toMatchObject({
		kind: 'transport',
		transport: 'timeout',
		source: 'core',
		call: 'terminal.list',
	});
});

test('a herdr-app command that does not answer in time is a transport timeout', async () => {
	const dir = tempDir('slowapp-');
	const app = path.join(dir, 'herdr-app');
	fs.writeFileSync(app, '#!/bin/sh\nexec sleep 5\n', {mode: 0o755});

	const result = await runJsonCli('herdr-app', ['ls'], {
		executable: app,
		timeoutMs: 50,
	});
	expect(result.ok ? null : result.failure).toMatchObject({
		kind: 'transport',
		transport: 'timeout',
		source: 'herdr-app',
	});
});

test('the core reports its own error kinds, and unhandled ones as other', async () => {
	const socket = socketPath();
	await startFakeCore(socket, method =>
		method === 'terminal.rm'
			? {error: {kind: 'live', message: 't3 is live', hint: 'kill it first'}}
			: {error: {kind: 'name_taken', message: 'a1 is taken'}},
	);
	const client = connection({socket});

	const removed = await client.call('terminal.rm', {terminal: 't3'});
	expect(removed.ok ? null : removed.failure.kind).toBe('live');
	const ran = await client.call('terminal.run', {name: 'a1'});
	expect(ran.ok ? null : ran.failure).toMatchObject({
		kind: 'other',
		call: 'terminal.run',
		message: 'name_taken: a1 is taken',
	});
});
