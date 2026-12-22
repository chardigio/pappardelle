import {expect, test} from 'bun:test';
import {chmodSync, existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {until} from '../../test/helpers/wait.ts';
import {classifyRexCliError, rexCliClient} from './client.ts';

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
