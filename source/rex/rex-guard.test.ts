import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {rexHostEnv} from '../../test/helpers/env.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	TEST_REAL_REX,
	TEST_REX_REFUSALS,
} from '../../test/helpers/test-run-env.ts';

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
