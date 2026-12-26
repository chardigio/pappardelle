import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {testRunEnv} from '../test/helpers/env.ts';
import {run, type Run} from '../test/helpers/run-command.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';

test("a test run gets none of the developer's sockets, sessions or credentials", () => {
	const kept = {LANG: 'C.UTF-8', PAPPARDELLE_TEST_REAL_CODEX: '/opt/codex'};
	const env = testRunEnv('/tmp/home', {
		...kept,
		PATH: '/usr/bin',
		XDG_RUNTIME_DIR: '/run/user/1000',
		DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
		SSH_AUTH_SOCK: '/run/user/1000/ssh',
		CLAUDE_CODE_MESSAGING_SOCKET: '/run/user/1000/cc.sock',
		CLAUDE_CODE_OAUTH_TOKEN: 'secret',
		ANTHROPIC_API_KEY: 'secret',
		GH_TOKEN: 'secret',
		AWS_SECRET_ACCESS_KEY: 'secret',
	});
	expect(env).toMatchObject(kept);
	expect(Object.values(env).join('\n')).not.toMatch(/secret|\/run\/user/);
});

/** Runs `bun test` on a test file with `body`, under the run's own preloads. */
async function runTestFile(
	body: string,
	env: Record<string, string> = {},
): Promise<Run> {
	const file = path.join(tempDir('test-run-'), 'fixture.test.ts');
	fs.writeFileSync(file, `import {expect, test} from 'bun:test';\n${body}`);
	return run([process.execPath, 'test', file], {env});
}

test('a test that adds too many listeners to an emitter fails, under the name of its file', async () => {
	const ran = await runTestFile(`
		import {EventEmitter} from 'node:events';
		test('leaks', () => {
			const emitter = new EventEmitter();
			for (let i = 0; i < 11; i++) emitter.on('x', () => {});
			expect(emitter.listenerCount('x')).toBe(11);
		});`);
	expect(ran.code, ran.stderr).toBe(1);
	expect(ran.stderr).toContain('fixture.test.ts:');
	expect(ran.stderr).toMatch(/\(fail\) leaks/);
	expect(ran.stderr).toContain('MaxListenersExceededWarning');
});

// Bun gives its workers FORCE_COLOR=1 when the run is in a terminal.
test('a program a test starts prints no colour when the test run does', async () => {
	const ran = await runTestFile(
		`
		import {spawnSync} from 'node:child_process';
		test('plain', () => {
			const child = spawnSync(process.execPath, ['-e', 'console.error("x")'], {encoding: 'utf8'});
			expect(child.stderr).toBe('x\\n');
		});`,
		{FORCE_COLOR: '1'},
	);
	expect(ran.code, ran.stderr).toBe(0);
});
