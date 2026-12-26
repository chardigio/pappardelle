// The tmux runners each give a call a deadline. A fake `tmux` that never
// answers drives them to it on deadlines short enough for a unit test.
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {runProcess} from './subprocess.ts';
import {spawnTmuxRunner} from './tmux.ts';
import {tmuxFailure, type TmuxResult} from './tmux-result.ts';

/**
 * A `tmux` that runs `controlClient` when started as one, else `command`,
 * for a server that is safe to connect one to.
 */
function fakeTmux(dir: string, command: string, controlClient = command): void {
	fs.writeFileSync(
		path.join(dir, 'tmux'),
		[
			'#!/bin/sh',
			'for arg do [ "$arg" = "#{version}" ] && echo 3.8 && exit; done',
			'for arg do [ "$arg" = -C ] && break; done',
			`[ "$arg" = -C ] && ${controlClient}`,
			command,
		].join('\n'),
		{mode: 0o755},
	);
}

/**
 * Runs `body` in a process of its own, so its control clients are its own,
 * with the fake tmux first on its PATH, and reads what it printed.
 */
async function runWithFakeTmux(dir: string, body: string): Promise<unknown> {
	const script = path.join(dir, 'run.ts');
	const source = (file: string) =>
		JSON.stringify(path.join(import.meta.dir, file));
	fs.writeFileSync(
		script,
		[
			`import {enableTmuxControlClients, tmuxProcessRunner, tmuxRunner} from ${source('tmux.ts')};`,
			`import {tmuxFailure} from ${source('tmux-result.ts')};`,
			body,
			'process.exit(0);',
		].join('\n'),
	);
	const ran = await runProcess(process.execPath, [script], {
		env: {...process.env, PATH: `${dir}:${process.env['PATH']}`},
		timeoutMs: 10_000,
	});
	expect(ran).toMatchObject({kind: 'exited', code: 0});
	return ran.kind === 'exited' ? JSON.parse(ran.stdout) : undefined;
}

const timedOut = (timeoutMs: number): TmuxResult => ({
	status: null,
	noStatus: {kind: 'timed-out', timeoutMs, stdout: '', stderr: ''},
});

test('a tmux process that does not answer in time reads as tmux timed out', async () => {
	const dir = tempDir('papp-tmux-timeout-');
	fakeTmux(dir, 'exec sleep 30');

	expect(
		await runWithFakeTmux(
			dir,
			[
				"const result = await tmuxProcessRunner(() => 200)(['list-sessions']);",
				'console.log(JSON.stringify([result, tmuxFailure(result)]));',
			].join('\n'),
		),
	).toStrictEqual([timedOut(200), 'tmux timed out after 0.2 s']);
});

test('a blocking tmux call that does not answer in time reads as tmux timed out', () => {
	const dir = tempDir('papp-tmux-timeout-');
	fakeTmux(dir, 'exec sleep 30');
	const run = spawnTmuxRunner(
		args => [...args],
		() => ({...process.env, PATH: `${dir}:${process.env['PATH']}`}),
		200,
	);

	const result = run(['list-sessions']);

	expect(result).toStrictEqual(timedOut(200));
	expect(tmuxFailure(result)).toBe('tmux timed out after 0.2 s');
});

// The command may be waiting in the client's queue for a server that is
// slow to come up, so running it again as a process could run it twice.
test('a control client that times out while it starts answers timed-out without running the command again', async () => {
	const dir = tempDir('papp-tmux-timeout-');
	const ran = path.join(dir, 'ran');
	fakeTmux(dir, `: > '${ran}'`, 'exec cat >/dev/null');

	expect(
		await runWithFakeTmux(
			dir,
			[
				'enableTmuxControlClients();',
				"const result = await tmuxRunner(() => 300)(['-L', 'fake', 'kill-session', '-t', 'x']);",
				'console.log(JSON.stringify([result, tmuxFailure(result)]));',
			].join('\n'),
		),
	).toStrictEqual([timedOut(300), 'tmux timed out after 0.3 s']);
	expect(fs.existsSync(ran)).toBe(false);
});

// The server may be older than the `tmux` on PATH, too old for a client.
test('a server that does not say its version in time gets no control client', async () => {
	const dir = tempDir('papp-tmux-timeout-');
	const connected = path.join(dir, 'connected');
	fs.writeFileSync(
		path.join(dir, 'tmux'),
		[
			'#!/bin/sh',
			'case "$*" in',
			"*'#{version}'*) exec sleep 30 ;;",
			"-V) echo 'tmux 3.8' ;;",
			`*' -C '*) : > '${connected}' ;;`,
			'*) echo ran ;;',
			'esac',
		].join('\n'),
		{mode: 0o755},
	);

	expect(
		await runWithFakeTmux(
			dir,
			[
				'enableTmuxControlClients();',
				"const result = await tmuxRunner()(['-L', 'fake', 'list-sessions']);",
				'console.log(JSON.stringify(result));',
			].join('\n'),
		),
	).toStrictEqual({status: 0, stdout: 'ran\n', stderr: ''});
	expect(fs.existsSync(connected)).toBe(false);
});

test('a command queued on a control client that never starts runs as a process', async () => {
	const dir = tempDir('papp-tmux-timeout-');
	fakeTmux(dir, 'echo ran', 'exit 1');

	expect(
		await runWithFakeTmux(
			dir,
			[
				'enableTmuxControlClients();',
				"const result = await tmuxRunner(() => 2000)(['-L', 'fake', 'kill-session', '-t', 'x']);",
				'console.log(JSON.stringify(result));',
			].join('\n'),
		),
	).toStrictEqual({status: 0, stdout: 'ran\n', stderr: ''});
});
