import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {stopPids} from '../test/helpers/processes.ts';
import {testState} from '../test/helpers/state.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import type {HighlightRequest} from './highlight.ts';
import {isPidAlive} from './file-lock.ts';

const helper = path.join(import.meta.dir, '../scripts/state-cli.sh');
const stateCli = path.join(import.meta.dir, 'state-cli.ts');

function pappardelleState(
	args: string[],
	home: string,
	env: Record<string, string> = {},
) {
	return spawnSync(
		'bash',
		['-c', 'source "$0"; pappardelle_state "$@"', helper, ...args],
		{
			encoding: 'utf8',
			// No PAPPARDELLE_EXECUTABLE: the helper has to find the binary itself,
			// as it does when idow is run by hand.
			env: {
				PATH: process.env['PATH'],
				TMUX_TMPDIR: process.env['TMUX_TMPDIR'],
				HOME: home,
				...env,
			},
		},
	);
}

test('a script can ask the binary to create the database', () => {
	const home = tempDir('papp-state-cli-');
	const dbPath = path.join(home, 'state.db');
	const result = pappardelleState(['migrate', dbPath], home);
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	const db = new Database(dbPath, {readonly: true});
	expect(
		db.query("SELECT name FROM sqlite_master WHERE name = 'json_import'").get(),
	).toBeTruthy();
	db.close();
});

// install.sh passes no path, so it sets up whichever database the app opens.
test('migrate without a path creates the database PAPPARDELLE_STATE_DB names', () => {
	const home = tempDir('papp-state-cli-');
	const dbPath = path.join(home, 'moved', 'state.db');
	const result = pappardelleState(['migrate'], home, {
		PAPPARDELLE_STATE_DB: dbPath,
	});
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(fs.existsSync(dbPath)).toBe(true);
	expect(fs.existsSync(path.join(home, '.pappardelle', 'state.db'))).toBe(
		false,
	);
});

// install.sh's own message does not name the database it could not set up.
test('a migrate that fails names the database', () => {
	const home = tempDir('papp-state-cli-');
	const notADir = path.join(home, 'file');
	fs.writeFileSync(notADir, '');
	const dbPath = path.join(notADir, 'state.db');
	const result = pappardelleState(['migrate'], home, {
		PAPPARDELLE_STATE_DB: dbPath,
	});
	expect(result.status).toBe(3);
	expect(result.stderr).toContain(dbPath);
});

test('an unknown verb fails without starting anything else', () => {
	const home = tempDir('papp-state-cli-');
	const result = pappardelleState(['open-a-space', 'KEY-1'], home);
	expect(result.status).toBe(2);
	expect(result.stderr).toMatch(/unknown verb open-a-space/);
	expect(fs.readdirSync(home)).toStrictEqual([]);
});

// idow reads 1 from `space get` as "no such space" and goes on with defaults.
test('a verb that fails exits 3, never the not-found 1', () => {
	const home = tempDir('papp-state-cli-');
	const notADir = path.join(home, 'file');
	fs.writeFileSync(notADir, '');
	const result = pappardelleState(
		['migrate', path.join(notADir, 'state.db')],
		home,
	);
	expect(result.status, `stderr: ${result.stderr}`).toBe(3);
});

// idow reads 3 as a verb that ran and failed; a mistyped flag never ran it.
test('a bad flag on a verb is a usage error naming the verb and the flag', () => {
	const home = tempDir('papp-state-cli-');
	const cases: Array<[string[], RegExp]> = [
		[
			['check-config', '--project-root', home, '--main-root', home, '--bogus'],
			/check-config: Unknown option '--bogus'/,
		],
		[
			['prepare-space', '--bogus', 'STA-1'],
			/prepare-space: Unknown option '--bogus'/,
		],
		[
			['prepare-space', 'STA-1', '--repo'],
			/prepare-space: Option '--repo <value>' argument missing/,
		],
	];
	for (const [args, stderr] of cases) {
		const result = pappardelleState(args, home);
		expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(2);
		expect(result.stderr).toMatch(stderr);
	}
});

test('check-agent-profile reads the layers idow reads, from the roots it is given', () => {
	const home = tempDir('papp-state-cli-');
	const project = path.join(home, 'linked');
	const main = path.join(home, 'main');
	fs.mkdirSync(project);
	fs.mkdirSync(main);
	fs.writeFileSync(
		path.join(project, '.pappardelle.yml'),
		'version: 1\nissue_tracker:\n  provider: beads\nprofiles:\n  dev:\n    display_name: Dev\n',
	);
	// Only the main checkout has the untracked local config.
	fs.writeFileSync(
		path.join(main, '.pappardelle.local.yml'),
		'agent_profiles:\n  codex:\n    command: codex\n',
	);
	const check = (name: string) =>
		pappardelleState(
			[
				'check-agent-profile',
				'--project-root',
				project,
				'--main-root',
				main,
				name,
			],
			home,
		);

	const known = check('codex');
	expect(known.status, `stderr: ${known.stderr}`).toBe(0);
	expect(check('claude').status).toBe(0);
	const unknown = check('codx');
	expect(unknown.status).toBe(1);
	expect(unknown.stderr.trim()).toBe(
		'Unknown agent profile "codx". Agent profiles: claude, codex',
	);
});

test('prepare-space stores an issue title that starts with a dash', async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const result = spawnSync(
		process.execPath,
		[
			stateCli,
			'prepare-space',
			'--repo',
			'repo',
			'--worktree',
			path.join(home, '.worktrees', 'repo', 'STA-1'),
			'--main-root',
			path.join(home, 'repo'),
			'--title=-x',
			'STA-1',
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
			},
		},
	);
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	const {
		daos: {spaceState},
	} = await testState({stateDir});
	expect(spaceState.read('STA-1')?.issueTitle).toBe('-x');
});

test('prepare-space --open lists the space as open, with the worktree it was given', async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const worktree = path.join(home, 'elsewhere');
	const result = spawnSync(
		process.execPath,
		[
			stateCli,
			'prepare-space',
			'--repo',
			'repo',
			'--worktree',
			worktree,
			'--main-root',
			path.join(home, 'repo'),
			'--open',
			'STA-1',
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
			},
		},
	);
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	const {
		daos: {registry, spaceIdentities},
	} = await testState({stateDir});
	expect(registry.openSpaces()).toStrictEqual(['STA-1']);
	expect(spaceIdentities.get('STA-1')).toMatchObject({
		identity: {worktreePath: worktree},
	});
});

/** `prepare-space` for STA-1 of repo `repo`, with the state under `home`. */
function prepareSta1(home: string, ...flags: string[]) {
	return spawnSync(
		process.execPath,
		[
			stateCli,
			'prepare-space',
			'--repo',
			'repo',
			'--worktree',
			path.join(home, '.worktrees', 'repo', 'STA-1'),
			'--main-root',
			path.join(home, 'repo'),
			...flags,
			'STA-1',
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_STATE_DB: path.join(home, '.pappardelle', 'state.db'),
			},
		},
	);
}

test("prepare-space --partner-parent records the space as the partner agent's child, before it is listed", async () => {
	const home = tempDir('papp-state-cli-');
	const {
		daos: {registry, spaceParents},
	} = await testState({stateDir: path.join(home, '.pappardelle')});
	const prepared = prepareSta1(home, '--partner-parent', 'ops', '--open');
	expect(prepared.status, `stderr: ${prepared.stderr}`).toBe(0);
	expect(spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [{key: 'STA-1', parent: 'ops', kind: 'partner'}],
	});
	expect(registry.openSpaces()).toStrictEqual(['STA-1']);
});

test('prepare-space --station-chef marks the space a station chef, and a later run without it leaves the mark', async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const prepare = (...flags: string[]) => prepareSta1(home, ...flags);
	const {
		daos: {spaceState},
	} = await testState({stateDir});
	const unmarked = prepare('--title=Epic');
	expect(unmarked.status, `stderr: ${unmarked.stderr}`).toBe(0);
	expect(spaceState.read('STA-1')?.stationChef).toBeUndefined();
	const marked = prepare('--station-chef');
	expect(marked.status, `stderr: ${marked.stderr}`).toBe(0);
	expect(spaceState.read('STA-1')?.stationChef).toBe(true);
	expect(prepare('--title=Epic').status).toBe(0);
	expect(spaceState.read('STA-1')?.stationChef).toBe(true);
});

test("launch-agent records the agent profile a space's agent session starts with", async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const launch = (...args: string[]) =>
		spawnSync(
			process.execPath,
			[stateCli, 'launch-agent', '--repo', 'repo', ...args, 'STA-1'],
			{
				encoding: 'utf8',
				env: {
					...process.env,
					HOME: home,
					PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
				},
			},
		);
	const {
		daos: {spaceState},
	} = await testState({stateDir});
	expect(launch('--agent-profile', 'opus', '--claude').status).toBe(0);
	expect(spaceState.read('STA-1')?.agentProfile).toStrictEqual({
		name: 'opus',
		isClaude: true,
	});
	expect(launch('--agent-profile', 'codex').status).toBe(0);
	expect(spaceState.read('STA-1')?.agentProfile).toStrictEqual({
		name: 'codex',
		isClaude: false,
	});
	expect(launch().status).toBe(2);
});

test('check-config passes a config in any one layer and fails a missing or invalid one, saying why', () => {
	const home = tempDir('papp-state-cli-');
	const project = path.join(home, 'project');
	fs.mkdirSync(project);
	const check = () =>
		pappardelleState(
			['check-config', '--project-root', project, '--main-root', project],
			home,
		);

	const missing = check();
	expect(missing.status).toBe(1);
	expect(missing.stderr).toContain('No .pappardelle.yml found for this repo');

	const homeLayer = path.join(home, '.pappardelle', '.pappardelle.yml');
	const localLayer = path.join(project, '.pappardelle.local.yml');
	for (const layer of [homeLayer, localLayer]) {
		fs.mkdirSync(path.dirname(layer), {recursive: true});
		fs.writeFileSync(layer, 'version: 1\nprofiles: {}\n');
		const alone = check();
		expect(alone.status, `stderr: ${alone.stderr}`).toBe(0);
		fs.rmSync(layer);
	}

	fs.writeFileSync(
		path.join(project, '.pappardelle.yml'),
		'version: 1\nprofiles: {}\n',
	);
	const valid = check();
	expect(valid.status, `stderr: ${valid.stderr}`).toBe(0);

	// Broken in an agent profile no space uses: the TUI still rejects it.
	fs.writeFileSync(
		path.join(project, '.pappardelle.yml'),
		'version: 1\nprofiles: {}\nagent_profiles:\n  opus:\n    command: claude\n    model: 7\n',
	);
	const invalid = check();
	expect(invalid.status).toBe(1);
	expect(invalid.stderr).toMatch(
		/agent_profiles\.opus\.model: must be a string/,
	);
});

// idow and the sessions it starts run on the backend the TUI would pick, even
// when the repo's own config is broken.
test('backend names the configured backend, the environment winning, and exits 2 on one that names none', () => {
	const home = tempDir('papp-state-cli-');
	const project = path.join(home, 'project');
	fs.mkdirSync(path.join(home, '.pappardelle'), {recursive: true});
	fs.mkdirSync(project);
	fs.writeFileSync(
		path.join(home, '.pappardelle', '.pappardelle.yml'),
		'backend: herdr-app\n',
	);
	fs.writeFileSync(path.join(project, '.pappardelle.yml'), 'version: [1\n');
	const backend = (env: Record<string, string> = {}) =>
		pappardelleState(
			['backend', '--project-root', project, '--main-root', project],
			home,
			env,
		);

	const configured = backend();
	expect(configured.status, `stderr: ${configured.stderr}`).toBe(0);
	expect(configured.stdout).toBe('herdr-app\n');
	expect(backend({PAPPARDELLE_BACKEND: 'herdr'}).stdout).toBe('herdr\n');

	const invalid = backend({PAPPARDELLE_BACKEND: 'screen'});
	expect(invalid.status).toBe(2);
	expect(invalid.stdout).toBe('');
	expect(invalid.stderr).toMatch(/PAPPARDELLE_BACKEND=screen is not a backend/);
});

test('migrate takes at most one database path', () => {
	const dir = tempDir('papp-state-cli-');
	const migrate = (...args: string[]) =>
		spawnSync(process.execPath, [stateCli, 'migrate', ...args], {
			encoding: 'utf8',
			cwd: dir,
		});

	const flag = migrate('--bogus');
	expect(flag.status, `stderr: ${flag.stderr}`).toBe(2);
	expect(flag.stderr).toMatch(/migrate: Unknown option '--bogus'/);
	const extra = migrate('a.db', 'b.db');
	expect(extra.status, `stderr: ${extra.stderr}`).toBe(2);
	expect(extra.stderr).toMatch(/migrate takes at most one database path/);
	expect(fs.readdirSync(dir)).toStrictEqual([]);
});

// idow takes a recorded identity as the space's: a registration that is
// refused must not leave one behind.
test('prepare-space --register without an owner records nothing', async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const result = spawnSync(
		process.execPath,
		[
			stateCli,
			'prepare-space',
			'--repo',
			'repo',
			'--worktree',
			path.join(home, 'elsewhere'),
			'--main-root',
			path.join(home, 'repo'),
			'--register',
			'STA-1',
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
			},
		},
	);
	expect(result.status, `stderr: ${result.stderr}`).toBe(2);
	expect(result.stderr.trim()).toBe(
		'pappardelle --internal-state: prepare-space: --register needs --owner <pid>',
	);
	expect(fs.existsSync(stateDir)).toBe(false);
	const state = await testState({stateDir});
	expect(state.daos.spaceIdentities.get('STA-1').kind).toBe('unknown');
});

test('a highlight request made through the highlight verb reaches the TUI watching that repo', async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const {
		daos: {highlight},
	} = await testState({stateDir});
	const seen: HighlightRequest[] = [];
	teardown(highlight.watch(request => seen.push(request)));

	const result = spawnSync(
		process.execPath,
		[stateCli, 'highlight', '--repo', 'repo', 'STA-1', '--focus'],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
			},
		},
	);
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	await until(() => seen.length > 0, {what: 'the request to reach the watch'});
	expect(seen).toStrictEqual([{issueKey: 'STA-1', mode: 'focus'}]);
});

/** `resume-agent-profile` for the `dev` workspace profile, under `config`. */
async function resumeAgentProfileCli(config: string) {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const project = path.join(home, 'linked');
	const main = path.join(home, 'main');
	fs.mkdirSync(project);
	fs.mkdirSync(main);
	fs.writeFileSync(path.join(project, '.pappardelle.yml'), config);
	const {
		daos: {spaceState},
	} = await testState({stateDir});
	return {
		spaceState,
		resume(...args: string[]): unknown {
			const result = spawnSync(
				process.execPath,
				[
					stateCli,
					'resume-agent-profile',
					'--project-root',
					project,
					'--main-root',
					main,
					'--repo',
					'repo',
					'--profile',
					'dev',
					...args,
				],
				{
					encoding: 'utf8',
					env: {
						...process.env,
						HOME: home,
						PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
					},
				},
			);
			expect(result.status, `stderr: ${result.stderr}`).toBe(0);
			return JSON.parse(result.stdout);
		},
	};
}

const RESUME_CONFIG =
	'version: 1\nissue_tracker:\n  provider: beads\nagent_profile: codex\nagent_profiles:\n  codex:\n    command: codex\n  opus:\n    command: claude\nprofiles:\n  dev:\n    display_name: Dev\n';

test('resume-agent-profile names the agent profile an existing space relaunches on', async () => {
	const {spaceState, resume} = await resumeAgentProfileCli(RESUME_CONFIG);
	await spaceState.write('STA-1', {
		agentProfile: {name: 'opus', isClaude: true},
	});
	await spaceState.write('STA-2', {
		agentProfile: {name: 'gone', isClaude: false},
	});

	expect(resume('STA-1')).toStrictEqual({
		kind: 'last-run',
		configured: 'codex',
		name: 'opus',
	});
	expect(resume('STA-2')).toStrictEqual({
		kind: 'last-run-undefined',
		lastRun: 'gone',
		name: 'codex',
	});
	expect(resume('STA-3')).toStrictEqual({kind: 'configured', name: 'codex'});
});

test('resume-agent-profile names station_chef.agent_profile for a station chef, marked in the store or by this open', async () => {
	const {spaceState, resume} = await resumeAgentProfileCli(
		`${RESUME_CONFIG}station_chef:\n  agent_profile: opus\n`,
	);
	await spaceState.write('STA-1', {stationChef: true});
	await spaceState.write('STA-2', {
		stationChef: true,
		agentProfile: {name: 'codex', isClaude: false},
	});

	expect(resume('STA-1')).toStrictEqual({kind: 'configured', name: 'opus'});
	expect(resume('STA-2')).toStrictEqual({
		kind: 'last-run',
		configured: 'opus',
		name: 'codex',
	});
	expect(resume('STA-3')).toStrictEqual({kind: 'configured', name: 'codex'});
	expect(resume('--station-chef', 'STA-3')).toStrictEqual({
		kind: 'configured',
		name: 'opus',
	});
});

// A new issue's key can't own a conversation, so what was run under it
// belonged to an earlier issue with the same key.
test("resume-agent-profile --created-issue leaves out what the key's earlier issue ran", async () => {
	const {spaceState, resume} = await resumeAgentProfileCli(RESUME_CONFIG);
	await spaceState.write('STA-1', {
		agentProfile: {name: 'opus', isClaude: true},
	});

	expect(resume('--created-issue', 'STA-1')).toStrictEqual({
		kind: 'configured',
		name: 'codex',
	});
});

test("resume-agent-profile fails on a store it can't read rather than report no last run", () => {
	const home = tempDir('papp-state-cli-');
	const project = path.join(home, 'linked');
	fs.mkdirSync(project);
	fs.writeFileSync(
		path.join(project, '.pappardelle.yml'),
		'version: 1\nissue_tracker:\n  provider: beads\nprofiles:\n  dev:\n    display_name: Dev\n',
	);
	const dbPath = path.join(home, 'state.db');
	fs.writeFileSync(dbPath, 'not a database');
	const result = spawnSync(
		process.execPath,
		[
			stateCli,
			'resume-agent-profile',
			'--project-root',
			project,
			'--main-root',
			project,
			'--repo',
			'repo',
			'--profile',
			'dev',
			'STA-1',
		],
		{
			encoding: 'utf8',
			env: {...process.env, HOME: home, PAPPARDELLE_STATE_DB: dbPath},
		},
	);
	expect(result.status).toBe(3);
	expect(result.stdout).toBe('');
});

/** Runs `tracker-issue` with a stub `command` as the only tracker CLI. */
function trackerIssue(
	provider: string,
	key: string,
	stub?: {command: string; script: string},
) {
	const home = tempDir('papp-state-cli-');
	const bin = path.join(home, 'bin');
	fs.mkdirSync(bin);
	if (stub)
		fs.writeFileSync(
			path.join(bin, stub.command),
			`#!/bin/sh\n${stub.script}\n`,
			{mode: 0o755},
		);
	return pappardelleState(
		['tracker-issue', '--provider', provider, '--', key],
		home,
		{
			PATH: [bin, '/usr/bin', '/bin'].join(':'),
			PAPPARDELLE_BUN: process.execPath,
		},
	);
}

test("tracker-issue asks each tracker's CLI for the issue and prints its answer", () => {
	const args = 'for arg in "$@"; do echo "$arg"; done';
	const asked = (provider: string, command: string, key: string) => {
		const result = trackerIssue(provider, key, {command, script: args});
		expect(result.status, `stderr: ${result.stderr}`).toBe(0);
		return result.stdout.trim().split('\n');
	};

	expect(asked('linear', 'linctl', 'STA-1')).toStrictEqual([
		'issue',
		'get',
		'STA-1',
		'--json',
	]);
	// acli's default fields leave out the project idow picks the profile by.
	expect(asked('jira', 'acli', 'KAN-9')).toStrictEqual([
		'jira',
		'workitem',
		'view',
		'KAN-9',
		'--fields',
		'*all',
		'--json',
	]);
	expect(asked('beads', 'bd', '-eird-xyz')).toStrictEqual([
		'show',
		'--id=-eird-xyz',
		'--json',
	]);
});

test('tracker-issue says why it has no issue', () => {
	const refused = trackerIssue('beads', 'pap-1', {
		command: 'bd',
		script: 'echo "database is locked" >&2; echo "{}"; exit 4',
	});
	expect(refused.status).toBe(1);
	expect(refused.stdout).toBe('');
	expect(refused.stderr).toMatch(/database is locked/);

	const missing = trackerIssue('linear', 'STA-1');
	expect(missing.status).toBe(1);
	expect(missing.stderr).toMatch(/not found.*linctl/);
});

// idow is cancelled by a signal to its process group, which the tracker CLI
// is not in.
test('tracker-issue takes a hung CLI along when it is signalled', async () => {
	const home = tempDir('papp-state-cli-');
	const pidFile = path.join(home, 'pids');
	fs.writeFileSync(
		path.join(home, 'bd'),
		`#!/bin/sh
sleep 300 &
echo "$$ $!" > '${pidFile}.new'
mv '${pidFile}.new' '${pidFile}'
wait
`,
		{mode: 0o755},
	);
	const child = spawn(
		process.execPath,
		[stateCli, 'tracker-issue', '--provider', 'beads', '--', 'pap-1'],
		{
			env: {
				...process.env,
				HOME: home,
				PATH: [home, process.env['PATH']].join(path.delimiter),
			},
			stdio: 'ignore',
		},
	);
	teardown(() => child.kill('SIGKILL'));
	const exited = once(child, 'exit');
	await until(() => fs.existsSync(pidFile), {
		what: 'the hung bd',
		timeoutMs: 20_000,
	});
	const pids = fs.readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
	teardown(async () => stopPids(pids, 0));
	child.kill('SIGTERM');
	expect(await exited).toStrictEqual([null, 'SIGTERM']);
	await until(() => !pids.some(pid => isPidAlive(pid)), {
		what: 'the hung bd to end',
	});
}, 30_000);

test("prepare-space --fresh forgets the agent profile the key's earlier issue ran", async () => {
	const home = tempDir('papp-state-cli-');
	const stateDir = path.join(home, '.pappardelle');
	const {
		daos: {spaceState},
	} = await testState({stateDir});
	await spaceState.write('STA-1', {
		agentProfile: {name: 'opus', isClaude: true},
	});
	const result = spawnSync(
		process.execPath,
		[
			stateCli,
			'prepare-space',
			'--repo',
			'repo',
			'--worktree',
			path.join(home, '.worktrees', 'repo', 'STA-1'),
			'--main-root',
			path.join(home, 'repo'),
			'--fresh',
			'STA-1',
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				HOME: home,
				PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
			},
		},
	);
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(spaceState.read('STA-1')?.agentProfile).toBeUndefined();
});
