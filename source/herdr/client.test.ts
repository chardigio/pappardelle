import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {startFakeCore} from '../../test/helpers/fake-hc.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	CoreConnection,
	coreSocketFrom,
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
		start: coreStarter(socket, path.join(tempDir('nohc-'), 'hc')),
	});

	const result = await client.call('terminal.list');
	expect(result.ok ? null : result.failure.kind).toBe('hc_missing');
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

test('a herdr command that does not answer in time is a transport timeout', async () => {
	const dir = tempDir('slowherdr-');
	const herdr = path.join(dir, 'herdr');
	fs.writeFileSync(herdr, '#!/bin/sh\nexec sleep 5\n', {mode: 0o755});

	const result = await runJsonCli('herdr', ['pane', 'list'], {
		executable: herdr,
		timeoutMs: 50,
	});
	expect(result.ok ? null : result.failure).toMatchObject({
		kind: 'transport',
		transport: 'timeout',
		source: 'herdr',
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

test('the socket follows HC_SOCKET, else the session under the state dir', () => {
	expect(coreSocketFrom({HC_SOCKET: '/tmp/x.sock', HC_SESSION: 'p'})).toBe(
		'/tmp/x.sock',
	);
	expect(
		coreSocketFrom({HC_SESSION: 'probe', XDG_STATE_HOME: '/s', HOME: '/h'}),
	).toBe('/s/herdr-core/probe/probe.sock');
	expect(coreSocketFrom({HOME: '/h'})).toBe(
		'/h/.local/state/herdr-core/default/default.sock',
	);
});
