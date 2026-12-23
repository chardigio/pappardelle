// idow and every pappardelle command take the same settings from a repo's
// .envrc, so a space is recorded in the database the commands read.
import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {setup} from '../test/helpers/idow-fixture.ts';
import {cli, run} from '../test/helpers/run-command.ts';

type Fixture = ReturnType<typeof setup>;

/** What the setup command below wrote: the variables idow handed on. */
function handedOn(fixture: Fixture): Record<string, string> {
	const file = path.join(fixture.workspace, 'env');
	return Object.fromEntries(
		fs
			.readFileSync(file, 'utf8')
			.trimEnd()
			.split('\n')
			.map(line => line.split(/=(.*)/s).slice(0, 2) as [string, string]),
	);
}

function repoWithEnvrc(envrc: string): Fixture {
	const fixture = setup();
	fs.writeFileSync(path.join(fixture.main, '.envrc'), envrc);
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		`post_workspace_init:
  - name: Env
    run: env | grep -E '^(PAPPARDELLE_STATE_DB|PAPPARDELLE_BACKEND|TRACKER_KEY|FROM_FILE|AFTER_FAILURE|PATH)=' > "\${WORKTREE_PATH}/env"
`,
	);
	return fixture;
}

/** The profile `pappardelle space get` reads for the space idow recorded. */
async function recordedProfile(
	fixture: Fixture,
	env: Record<string, string> = {},
) {
	const result = await run(
		cli('space', 'get', '--field', 'profile', 'test-abc'),
		{
			cwd: fixture.main,
			env: {HOME: fixture.home, PATH: process.env['PATH']!, ...env},
		},
	);
	expect(result.code, result.stderr).toBe(0);
	return result.stdout.trim();
}

test("a database named with $HOME in the main checkout's .envrc holds a space opened from a worktree", async () => {
	const fixture = repoWithEnvrc(
		'export PAPPARDELLE_STATE_DB="$HOME/moved/state.db"\n',
	);
	fs.mkdirSync(path.join(fixture.home, 'moved'));
	await fixture.run({projectRoot: false});
	expect(handedOn(fixture)['PAPPARDELLE_STATE_DB']).toBe(
		path.join(fixture.home, 'moved', 'state.db'),
	);
	expect(await recordedProfile(fixture)).toBe('dev');
	expect(
		fs.existsSync(path.join(fixture.home, '.pappardelle', 'state.db')),
	).toBe(false);
});

test('what the environment sets wins over the .envrc', async () => {
	const fixture = repoWithEnvrc(
		'export PAPPARDELLE_STATE_DB="$HOME/file.db"\nexport PAPPARDELLE_BACKEND=rex\nexport TRACKER_KEY=file\n',
	);
	const env = {
		PAPPARDELLE_STATE_DB: path.join(fixture.home, 'env.db'),
		PAPPARDELLE_BACKEND: 'tmux',
		TRACKER_KEY: 'env',
	};
	await fixture.run({
		projectRoot: false,
		cwd: fixture.main,
		extraEnv: env,
	});
	expect(handedOn(fixture)).toMatchObject(env);
	expect(await recordedProfile(fixture, env)).toBe('dev');
	expect(fs.existsSync(path.join(fixture.home, 'file.db'))).toBe(false);
});

test("a worktree's .envrc comes before the main checkout's, and neither moves the checkouts", async () => {
	const fixture = repoWithEnvrc(
		[
			'export TRACKER_KEY=main',
			'export FROM_FILE=main',
			'export UID=1',
			'export REPO_ROOT="$PWD"',
			'export PATH="$PWD/bin:$PATH"',
			'',
		].join('\n'),
	);
	fs.writeFileSync(
		path.join(fixture.linked, '.envrc'),
		'export TRACKER_KEY=$(echo linked)\nexport PATH="$PWD/bin:$PATH"\n',
	);
	await fixture.run({open: true});
	const env = handedOn(fixture);
	expect(env).toMatchObject({TRACKER_KEY: 'linked', FROM_FILE: 'main'});
	expect(env['PATH']).toStartWith(`${fixture.linked}/bin:`);
	expect(env['PATH']).not.toContain(`${fixture.main}/bin:`);
	expect(fs.readFileSync(path.join(fixture.workspace, 'roots'), 'utf8')).toBe(
		`${fixture.main}\n${fixture.linked}\n`,
	);
});

test('idow says so when an .envrc ends its shell', async () => {
	const fixture = repoWithEnvrc(
		'export PAPPARDELLE_STATE_DB=~/file.db\nexport TRACKER_KEY=x\nexit 1\n',
	);
	const output = await fixture.run();
	expect(output).toContain('.envrc: ended the shell that read it');
	const env = handedOn(fixture);
	expect(env).not.toHaveProperty('TRACKER_KEY');
	expect(env['PAPPARDELLE_STATE_DB']).toBe(path.join(fixture.home, 'file.db'));
});

test('idow runs what the .envrc needs a shell for, except for the settings every command reads', async () => {
	const fixture = repoWithEnvrc(
		[
			'set -e',
			'export PAPPARDELLE_STATE_DB=$(echo "$HOME/command.db")',
			'export TRACKER_KEY=$(echo "a = b=")',
			'source ./more.env',
			'export PATH="$PWD/bin:$PATH"',
			'false',
			'export AFTER_FAILURE=yes',
			'',
		].join('\n'),
	);
	fs.writeFileSync(
		path.join(fixture.main, 'more.env'),
		'export FROM_FILE=yes\n',
	);
	const output = await fixture.run();
	expect(output).toContain(
		`${path.join(fixture.main, '.envrc')}: ignored PAPPARDELLE_STATE_DB`,
	);
	const env = handedOn(fixture);
	expect(env).not.toHaveProperty('PAPPARDELLE_STATE_DB');
	expect(env).toMatchObject({
		TRACKER_KEY: 'a = b=',
		FROM_FILE: 'yes',
		AFTER_FAILURE: 'yes',
	});
	expect(env['PATH']).toStartWith(`${fixture.main}/bin:`);
	expect(await recordedProfile(fixture)).toBe('dev');
	expect(fs.existsSync(path.join(fixture.home, 'command.db'))).toBe(false);
});
