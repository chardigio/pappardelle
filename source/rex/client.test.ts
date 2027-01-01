import {expect, test} from 'bun:test';
import {chmodSync, existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {until} from '../../test/helpers/wait.ts';
import {createDetachedBlock, readBlockSize} from './blocks.ts';
import {classifyRexCliError, rexArray, rexCliClient} from './client.ts';

const output = {stdout: '', stderr: ''};

test('a rex that is not on PATH is rex_missing', () => {
	expect(
		classifyRexCliError('send-key', ['send-key'], {kind: 'not-found'}).kind,
	).toBe('rex_missing');
});

test('a rex run that timed out failed in transport', () => {
	const failure = classifyRexCliError('send-key', ['send-key'], {
		kind: 'timed-out',
		timeoutMs: 5000,
		...output,
	});
	expect([failure.kind, failure.transport]).toEqual(['transport', 'timeout']);
});

test('a rex run that wrote too much reached the server', () => {
	const failure = classifyRexCliError('send-key', ['send-key'], {
		kind: 'output-too-large',
		stream: 'stdout',
		...output,
	});
	expect([failure.kind, failure.transport, failure.message]).toEqual([
		'other',
		null,
		'stdout maxBuffer length exceeded',
	]);
});

test("a rex run's stderr decides what failed", () => {
	const failure = classifyRexCliError('send-key', ['send-key'], {
		kind: 'exited',
		code: 1,
		stdout: '',
		stderr: 'block "x" (status=404 code=not_found)\n',
	});
	expect(failure.kind).toBe('not_found');
});

const noRex = () =>
	rexCliClient({
		stateDb: '/unused/state.db',
		server: null,
		env: {...process.env, PATH: '/nonexistent'},
	});

test('a call with no rex installed fails as rex_missing', async () => {
	const result = await noRex().call('session.list');
	expect(result.ok ? undefined : result.failure.kind).toBe('rex_missing');
});

test('an event stream with no rex installed ends once, saying why', async () => {
	const reasons: string[] = [];
	noRex().streamEvents(
		{all: true},
		{
			onEvent() {},
			onEnd(reason) {
				reasons.push(reason);
			},
		},
	);
	await Bun.sleep(10);
	expect(reasons).toEqual(['Executable not found in $PATH: "rex"']);
});

test('a call the gone worker cannot take failed as a closed connection', async () => {
	const bin = tempDir('pappardelle-rex-gone-');
	const rex = path.join(bin, 'rex');
	writeFileSync(rex, '#!/bin/sh\nread -r _\nexec 0<&-\nsleep 3\n');
	chmodSync(rex, 0o755);
	const client = rexCliClient({
		stateDb: '/unused/state.db',
		server: null,
		env: {...process.env, PATH: `${bin}:/usr/bin:/bin`},
	});
	void client.call('session.list', undefined, {timeoutMs: 5000});
	await Bun.sleep(300);
	const result = await client.call('session.list', undefined, {
		timeoutMs: 5000,
	});
	expect(result.ok ? undefined : result.failure.transport).toBe('closed');
});

test('a worker that closed its stdin fails what it was sent and what it cannot take, before it exits', async () => {
	const bin = tempDir('pappardelle-rex-closed-');
	const marker = path.join(bin, 'closed');
	const rex = path.join(bin, 'rex');
	writeFileSync(
		rex,
		`#!/bin/sh\nread -r _\nexec 0<&-\n: > '${marker}'\nexec sleep 30\n`,
	);
	chmodSync(rex, 0o755);
	const client = rexCliClient({
		stateDb: '/unused/state.db',
		server: null,
		env: {...process.env, PATH: `${bin}:/usr/bin:/bin`},
	});
	const sent = client.call('session.list', undefined, {timeoutMs: 5000});
	await until(() => existsSync(marker), {what: 'the worker to close stdin'});
	// More than a pipe holds, so the pipe refuses it after the call returns.
	const refused = client.call(
		'session.list',
		{text: 'x'.repeat(1_048_576)},
		{timeoutMs: 5000},
	);
	const results = await Promise.all([sent, refused]);
	expect(
		results.map(result => (result.ok ? undefined : result.failure.transport)),
	).toEqual(['closed', 'closed']);
});

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: a client reaches a session made after its worker started, without joining it or owning the block it opens there',
	async () => {
		const {client, server, env, dir} = await startIsolatedRex();
		const other = rexCliClient({stateDb: '/unused/state.db', server, env});
		const created = await other.call<{session_id: string}>('session.create', {
			label: 'later',
		});
		if (!created.ok) throw new Error(created.failure.message);
		const sessionId = created.value.session_id;

		const block = await createDetachedBlock(
			sessionId,
			{
				label: 'agent',
				launch: {command: 'sleep 60', reportExit: false, cwd: dir, env: {}},
			},
			client,
		);
		if (!block.ok) throw new Error(block.failure.message);
		// Rex would hold back the app's size for a block the worker owned.
		expect(await readBlockSize(sessionId, block.value, client)).toMatchObject({
			ok: true,
			value: {owner: null},
		});
		const joined = await client.call<{clients?: unknown}>(
			'session.list_clients',
			undefined,
			{sessionId},
		);
		expect(joined.ok && rexArray(joined.value.clients)).toEqual([]);
	},
);
test('a lost connection inside ordered calls fails the calls behind them at once', async () => {
	const bin = tempDir('pappardelle-rex-lost-');
	const rex = path.join(bin, 'rex');
	const reply = JSON.stringify({
		id: 1,
		ok: true,
		result: [{ok: false, error: 'dial unix: connection refused'}],
	});
	writeFileSync(rex, `#!/bin/sh\nsleep 0.3\necho '${reply}'\nexec sleep 30\n`);
	chmodSync(rex, 0o755);
	const client = rexCliClient({
		stateDb: '/unused/state.db',
		server: null,
		env: {...process.env, PATH: `${bin}:/usr/bin:/bin`},
	});
	const started = performance.now();
	const [ordered, behind] = await Promise.all([
		client.callInOrder([{method: 'session.detach_block'}]),
		client.call('session.list'),
	]);
	expect(
		[...ordered, behind].map(result =>
			result.ok ? undefined : result.failure.transport,
		),
	).toEqual(['connect', 'connect']);
	expect(performance.now() - started).toBeLessThan(5000);
});

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: calls in order stop at the first that fails',
	async () => {
		const {client} = await startIsolatedRex();
		const created = await client.call<{session_id: string}>('session.create', {
			label: 'before',
		});
		if (!created.ok) throw new Error(created.failure.message);
		const options = {sessionId: created.value.session_id};

		const results = await client.callInOrder(
			[
				{method: 'session.set_label', args: {label: 'first'}},
				{
					method: 'session.detach_block',
					args: {
						block_id: 'block:00000000-0000-7000-8000-000000000000',
					},
				},
				{method: 'session.set_label', args: {label: 'never'}},
			],
			options,
		);
		expect(
			results.map(result => (result.ok ? 'ok' : result.failure.kind)),
		).toEqual(['ok', 'not_found']);

		const view = await client.call<{label: string}>(
			'session.view',
			undefined,
			options,
		);
		expect(view.ok && view.value.label).toBe('first');
	},
);
