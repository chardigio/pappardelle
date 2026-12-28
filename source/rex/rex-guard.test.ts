import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {rexHostEnv} from '../../test/helpers/env.ts';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	TEST_AGENT_STANDINS,
	TEST_REAL_REX,
	TEST_REX_GUARD,
	TEST_REX_REFUSALS,
	TEST_TMUX_GUARD,
} from '../../test/helpers/test-run-env.ts';
import {until} from '../../test/helpers/wait.ts';
import {REX_TERMINAL_FLAVOR} from './blocks.ts';

test('a test sees none of the variables that lead to a Rex server, session or block', () => {
	expect(rexHostEnv.filter(name => process.env[name] !== undefined)).toEqual(
		[],
	);
});

/** Runs `argv` from PATH with a refusal log of its own, so the run's stays clean. */
function guarded(
	argv: string[],
	env: Record<string, string>,
): {exitCode: number | null; refusals: string} {
	const log = path.join(tempDir('rexguard-'), 'refusals.log');
	const ran = Bun.spawnSync(argv, {
		env: {...process.env, ...env, [TEST_REX_REFUSALS]: log},
		stdout: 'ignore',
		stderr: 'ignore',
	});
	return {
		exitCode: ran.exitCode,
		refusals: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
	};
}

test('the rex guard refuses rex with no isolated server socket', () => {
	const ran = guarded(['rex', 'ls', '--json'], {});
	expect(ran.exitCode).toBe(1);
	expect(ran.refusals).toContain('rex ls --json');
});

test('the rex guard refuses a Rex socket outside the run tmpdir', () => {
	const ran = guarded(['rex', '-S', 'unix:///tmp/not-the-run.sock', 'ls'], {});
	expect(ran.exitCode).toBe(1);
	expect(ran.refusals).toContain('unix:///tmp/not-the-run.sock');
});

test('the rex guard refuses rex server run without --listen under the run tmpdir', () => {
	const ran = guarded(['rex', 'server', 'run'], {});
	expect(ran.exitCode).toBe(1);
	expect(ran.refusals).toContain('missing --listen');
});

test('the rex guard runs the real rex against a unix:// socket under the run tmpdir', () => {
	const sock = path.join(tempDir('rexsock-'), 'rex.sock');
	const ran = guarded(['rex', '-S', `unix://${sock}`, 'version'], {});
	expect(ran.refusals).toBe('');
	expect(ran.exitCode).toBe(process.env[TEST_REAL_REX] ? 0 : 127);
});

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'a program in a block finds the rex and tmux guards and the agent stand-ins',
	async () => {
		const rex = await startIsolatedRex();
		const created = await rex.client.call<{session_id: string}>(
			'session.create',
			{label: 'guards'},
		);
		if (!created.ok) throw new Error('session.create failed');
		const found = path.join(rex.dir, 'found');
		const script = `
			{
				for name in rex tmux claude codex; do command -v "$name"; done
				claude --version || echo "claude exited $?"
			} >"$1.part" 2>/dev/null
			mv "$1.part" "$1"`;
		const block = await rex.client.call(
			'session.new_block',
			{
				flavor: REX_TERMINAL_FLAVOR,
				label: 'probe',
				options: {
					shell: 'none',
					login: false,
					cwd: rex.dir,
					command: ['/bin/sh', '-c', script, 'sh', found],
				},
			},
			{sessionId: created.value.session_id},
		);
		expect(block.ok).toBe(true);
		await until(() => fs.existsSync(found), {what: 'the block to report'});
		const bin = (dir: string, name: string) =>
			path.join(process.env[dir] ?? '', 'bin', name);
		expect(fs.readFileSync(found, 'utf8').trim().split('\n')).toEqual([
			bin(TEST_REX_GUARD, 'rex'),
			...(Bun.which('tmux') ? [bin(TEST_TMUX_GUARD, 'tmux')] : []),
			bin(TEST_AGENT_STANDINS, 'claude'),
			bin(TEST_AGENT_STANDINS, 'codex'),
			'claude exited 1',
		]);
	},
	30_000,
);
