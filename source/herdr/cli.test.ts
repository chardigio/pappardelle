import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {runJsonCli, type CliBinary} from './cli.ts';
import {isAbsent} from './failure.ts';

/** A stand-in for `binary` that prints `stdout` and `stderr` and exits `code`. */
function fakeCli(stdout: string, stderr: string, code: number): string {
	const dir = tempDir('fakecli-');
	fs.writeFileSync(path.join(dir, 'out'), stdout);
	fs.writeFileSync(path.join(dir, 'err'), stderr);
	const script = path.join(dir, 'cli');
	fs.writeFileSync(
		script,
		`#!/bin/sh\ncat '${dir}/out'\ncat '${dir}/err' >&2\nexit ${code}\n`,
		{mode: 0o755},
	);
	return script;
}

async function run(
	binary: CliBinary,
	output: {stdout?: string; stderr?: string; code?: number},
) {
	return runJsonCli(binary, ['pane', 'close', 'w1:p3'], {
		executable: fakeCli(
			output.stdout ?? '',
			output.stderr ?? '',
			output.code ?? 0,
		),
	});
}

test('herdr reporting pane_not_found on stderr is absent', async () => {
	const result = await run('herdr', {
		stderr:
			'{"error":{"code":"pane_not_found","message":"pane w1:p3 not found"}}\n',
		code: 1,
	});

	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.failure.kind).toBe('pane_not_found');
	expect(isAbsent(result.failure)).toBe(true);
});

test('herdr with no server running is not absent', async () => {
	const result = await run('herdr', {
		stderr:
			'{"error":{"code":"server_not_running","message":"no herdr server is running at /x"}}\n',
		code: 1,
	});

	expect(result.ok ? null : result.failure.kind).toBe('server_not_running');
	expect(result.ok || isAbsent(result.failure)).toBe(false);
});

test('a command that prints nothing and exits 0 is done', async () => {
	expect(await run('herdr', {})).toEqual({ok: true, value: {kind: 'done'}});
});

test('a JSON answer is its result', async () => {
	const result = await run('herdr', {
		stdout: '{"id":"1","result":{"pane":{"pane_id":"w1:p2"}}}\n',
	});
	expect(result).toEqual({
		ok: true,
		value: {kind: 'json', value: {pane: {pane_id: 'w1:p2'}}},
	});
});

test('plain output is text', async () => {
	const result = await run('herdr', {stdout: '$ ls\nfile\n'});
	expect(result).toEqual({
		ok: true,
		value: {kind: 'text', text: '$ ls\nfile\n'},
	});
});

test('herdr-app exiting 2 with a plain line means no window', async () => {
	const result = await run('herdr-app', {
		stderr: 'herdr-app: no Herdr window at /h/herdr-app.sock: refused\n',
		code: 2,
	});
	expect(result.ok ? null : result.failure.kind).toBe('no_window');
});

test('herdr-app do reporting an error is a failure, not an answer', async () => {
	const result = await run('herdr-app', {
		stdout: '{"error":"no node \\"bogus-id\\""}\n',
		code: 1,
	});
	expect(result.ok ? null : result.failure).toMatchObject({
		kind: 'other',
		source: 'herdr-app',
		message: 'no node "bogus-id"',
	});
});

test('hc reporting not_found on stderr keeps its kind and hint', async () => {
	const result = await run('hc', {
		stderr:
			'{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal t9"}}\n',
		code: 3,
	});
	expect(result.ok ? null : result.failure).toMatchObject({
		kind: 'not_found',
		source: 'core',
		hint: 'see `hc ls --all`',
	});
});
