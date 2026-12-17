import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {herdrHostEnv} from '../../test/helpers/env.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {
	TEST_HC_REFUSALS,
	TEST_REAL_HC,
} from '../../test/helpers/test-run-env.ts';

test('a test sees none of the variables that lead to a herdr core, session or window', () => {
	expect(herdrHostEnv.filter(name => process.env[name] !== undefined)).toEqual(
		[],
	);
});

/** Runs `argv` from PATH with a refusal log of its own, so the run's stays clean. */
function guarded(
	argv: string[],
	env: Record<string, string>,
): {exitCode: number | null; refusals: string} {
	const log = path.join(tempDir('hcguard-'), 'refusals.log');
	const ran = Bun.spawnSync(argv, {
		env: {...process.env, ...env, [TEST_HC_REFUSALS]: log},
		stdout: 'ignore',
		stderr: 'ignore',
	});
	return {
		exitCode: ran.exitCode,
		refusals: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '',
	};
}

test('the hc guard refuses hc with no isolated socket', () => {
	const ran = guarded(['hc', 'ls', '--json'], {});
	expect(ran.exitCode).toBe(1);
	expect(ran.refusals).toContain('hc ls --json');
});

test('the hc guard refuses a core socket outside the run tmpdir', () => {
	const ran = guarded(['hc', 'ls', '--json'], {
		HC_SOCKET: '/tmp/not-the-run.sock',
	});
	expect(ran.exitCode).toBe(1);
	expect(ran.refusals).toContain('HC_SOCKET is /tmp/not-the-run.sock');
});

test('the hc guard refuses herdr-app aimed at a window outside the run tmpdir', () => {
	const ran = guarded(['herdr-app', 'ls'], {
		HC_SOCKET: path.join(tempDir('hcsock-'), 'core.sock'),
		HERDR_APP_HOME: '/tmp',
	});
	expect(ran.exitCode).toBe(1);
	expect(ran.refusals).toContain('HERDR_APP_HOME is /tmp');
});

test('the hc guard runs the real hc against a socket under the run tmpdir', () => {
	const ran = guarded(['hc', '--version'], {
		HC_SOCKET: path.join(tempDir('hcsock-'), 'core.sock'),
	});
	expect(ran.refusals).toBe('');
	expect(ran.exitCode).toBe(process.env[TEST_REAL_HC] ? 0 : 127);
});
