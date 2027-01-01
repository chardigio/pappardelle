import {Database} from 'bun:sqlite';
import {spawn, execFileSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {isPidAlive} from './file-lock.ts';
import {isLinearIssueUrl} from './issue-utils.ts';
import {
	confirmNewIssue,
	decideOpen,
	idowOpenFlags,
	markStationChef,
	promoteSpace,
	type ChildOpenRefusal,
	type DecideOpenDeps,
	type OpenDecision,
} from './open-space-command.ts';
import type {IssueLineageLookup, TrackerWrite} from './providers/types.ts';
import {newSpaceIdentity, worktreePathFor} from './space-identity.ts';
import type {SpaceParent} from './space-parents.ts';
import type {Caller, NamedParent} from './station.ts';
import {gatherSpaces} from './spaces-command.ts';
import {createStateDaos, type StateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {closeStateDb, stateDbPath, statusSocketPath} from './state-db.ts';
import {wakeLockPath} from './tui-marker.ts';
import {recordIdentities, testState} from '../test/helpers/state.ts';
import {exited} from '../test/helpers/process-outcome.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {stopPids} from '../test/helpers/processes.ts';
import {sendHookEvent, serveTestDaemon} from '../test/helpers/status-daemon.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {until} from '../test/helpers/wait.ts';

const projectRoot = path.resolve(import.meta.dirname, '..');
// Long enough for a CLI that has begun to wait for its agent to have tried
// the status socket once and found nothing there.
const FIRST_CONNECT_ATTEMPT_MS = 500;
const useStandalone = process.env['PAPPARDELLE_TEST_STANDALONE'] === '1';

async function fixture(provider = 'jira') {
	const root = tempDir('papp-cli-space-');
	const repo = path.join(root, 'project');
	const home = path.join(root, 'home');
	const install = path.join(root, 'install');
	fs.mkdirSync(repo);
	fs.mkdirSync(home);
	fs.mkdirSync(path.join(install, 'scripts'), {recursive: true});
	// What source/ imports from scripts/, which a compiled build carries itself.
	for (const imported of [
		'builtin-agents.json',
		'companion-rules.txt',
		'messaging-rules.txt',
		'report-to-rules.txt',
		'station-chef-rules.txt',
		'station-chef-file-rules.txt',
	])
		fs.copyFileSync(
			path.join(projectRoot, 'scripts', imported),
			path.join(install, 'scripts', imported),
		);
	const directory = useStandalone ? 'dist' : 'source';
	fs.cpSync(path.join(projectRoot, directory), path.join(install, directory), {
		recursive: true,
		filter: file => !file.endsWith('.test.ts') && !file.endsWith('.test.tsx'),
	});
	const cli = useStandalone
		? [path.join(install, 'dist/pappardelle')]
		: [process.execPath, path.join(install, 'source/cli.tsx')];
	fs.symlinkSync(
		path.join(projectRoot, 'node_modules'),
		path.join(install, 'node_modules'),
	);
	fs.writeFileSync(path.join(install, 'package.json'), '{"type":"module"}');
	execFileSync('git', ['init', '--quiet', repo]);
	fs.writeFileSync(
		path.join(repo, '.pappardelle.yml'),
		`version: 1
workspace_aware_agents: true
team_prefix: STE
issue_tracker:
  provider: ${provider}
  base_url: https://example.invalid
profiles:
  test:
    display_name: Test
    tracker_projects: [ste]
`,
	);
	const idow = path.join(install, 'scripts', 'idow');
	const record = path.join(root, 'idow.json');
	fs.writeFileSync(
		idow,
		`#!${process.execPath}
import fs from 'node:fs';
fs.writeFileSync(process.env.IDOW_TEST_RECORD, JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  projectRoot: process.env.PAPPARDELLE_PROJECT_ROOT,
  mainRepoRoot: process.env.PAPPARDELLE_MAIN_REPO_ROOT,
  stdin: fs.readFileSync(0, 'utf8'),
  stdinIsTTY: process.stdin.isTTY ?? false,
}));
if (process.env.IDOW_TEST_PID_FILE) fs.writeFileSync(process.env.IDOW_TEST_PID_FILE, String(process.pid));
if (process.env.IDOW_TEST_KEEP_ALIVE) setTimeout(() => {}, 30000);
process.stderr.write('idow diagnostic\\n');
const output = process.env.IDOW_TEST_OUTPUT ?? 'Workspace ' + process.argv.at(-1) + ' is ready!\\n';
process.stdout.write('x'.repeat(Number(process.env.IDOW_TEST_BYTES ?? 0)));
const split = Math.floor(output.length / 2);
process.stdout.write(output.slice(0, split));
setTimeout(() => {
  process.stdout.write(output.slice(split), () => {
    if (process.env.IDOW_TEST_SIGNAL) process.kill(process.pid, 'SIGTERM');
    else process.exitCode = Number(process.env.IDOW_TEST_STATUS ?? 0);
  });
}, 30);
`,
		{mode: 0o755},
	);
	const stateDir = path.join(home, '.pappardelle');
	let daos: StateDaos | undefined;
	/** The stores the CLI records to, open in this process too. */
	const place = {stateDir, home, mainRoot: () => repo};
	await prepareStateDb(place);
	const stores = (): StateDaos => {
		if (daos) return daos;
		const opened = createStateDaos({repo: 'project', ...place});
		teardown(async () => {
			opened.disconnectStatusDaemon();
			await closeStateDb(stateDbPath(stateDir));
		});
		daos = opened;
		return opened;
	};
	const env = {
		...process.env,
		HOME: home,
		// The standalone executable unpacks its native libraries here and never
		// removes them.
		TMPDIR: root,
		PAPPARDELLE_PROJECT_ROOT: repo,
		PAPPARDELLE_MAIN_REPO_ROOT: repo,
		IDOW_TEST_RECORD: record,
	};
	const start = (
		args: string[],
		overrides: NodeJS.ProcessEnv = {},
		cwd = repo,
	) => {
		const child = spawn(cli[0]!, [...cli.slice(1), ...args], {
			cwd,
			env: {...env, ...overrides},
			stdio: 'pipe',
		});
		teardown(() => child.kill());
		return child;
	};
	const run = async (
		args: string[],
		overrides: NodeJS.ProcessEnv = {},
		cwd = repo,
	) => {
		const child = start(args, overrides, cwd);
		let stdout = '';
		let stderr = '';
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			stderr += chunk;
		});
		// A CLI that needs no input, such as one printing its help, can exit
		// before the line is written.
		child.stdin.on('error', (error: NodeJS.ErrnoException) => {
			if (error.code !== 'EPIPE') throw error;
		});
		child.stdin.end('2\n');
		const [code, signal] = await once(child, 'close');
		return {code, signal, stdout, stderr};
	};
	const readRegistry = (): string[] => stores().registry.openSpaces();
	const readRecord = () =>
		JSON.parse(fs.readFileSync(record, 'utf8')) as {
			args: string[];
			cwd: string;
			projectRoot: string;
			mainRepoRoot: string;
			stdin: string;
			stdinIsTTY: boolean;
		};
	const seed = async () => stores().registry.add('STE-1');
	/**
	 * Hold the database's write lock from another connection, as a process
	 * in the middle of a write does. Returns its release.
	 */
	const holdWriteLock = () => {
		const db = new Database(stateDbPath(stateDir));
		db.run('BEGIN IMMEDIATE');
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			db.run('COMMIT');
			db.close();
		};
	};
	/**
	 * A worktree on disk with no stored identity, as a space closed before
	 * identities were stored has it.
	 */
	const worktreeOnly = (key: string) => {
		fs.mkdirSync(path.join(home, '.worktrees', 'project', key), {
			recursive: true,
		});
	};
	/** A worktree an earlier idow run created and recorded. */
	const existingWorktree = async (key: string) => {
		const worktreePath = path.join(home, '.worktrees', 'project', key);
		fs.mkdirSync(worktreePath, {recursive: true});
		stores().spaceIdentities.record(
			newSpaceIdentity({
				repo: 'project',
				key,
				worktreePath,
				socket: 'pappardelle_inner',
			}),
		);
	};
	return {
		root,
		repo,
		home,
		install,
		cli,
		env,
		idow,
		record,
		stores,
		start,
		run,
		readRegistry,
		readRecord,
		seed,
		holdWriteLock,
		existingWorktree,
		worktreeOnly,
	};
}

test('CLI saves a normalized issue from a non-TTY sous-chef invocation', async () => {
	const f = await fixture();
	const result = await f.run(['20']);
	expect(result.code).toBe(0);
	expect(f.readRegistry()).toStrictEqual(['STE-20']);
	expect(f.readRecord()).toStrictEqual({
		args: ['--issue-key', 'STE-20'],
		cwd: f.repo,
		projectRoot: f.repo,
		mainRepoRoot: f.repo,
		stdin: '2\n',
		stdinIsTTY: false,
	});
	expect(result.stdout.includes('Workspace STE-20 is ready!')).toBe(true);
	expect(result.stderr.includes('idow diagnostic')).toBe(true);
	const spaces = await gatherSpaces({
		repoName: 'project',
		...f.stores(),
		runtime: {agents: async () => ({kind: 'agents', facts: new Map()})},
		tmuxDetails: null,
		home: f.home,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	expect(
		'error' in spaces ? spaces.error : spaces.spaces.map(space => space.name),
	).toStrictEqual(['STE-20']);
});

test('CLI --select asks the running TUI to select the space once it lists it, and a plain open does not', async () => {
	const f = await fixture();
	const highlightRows = () => {
		const db = new Database(stateDbPath(path.join(f.home, '.pappardelle')), {
			readonly: true,
		});
		try {
			return db
				.query<
					{key: string; focus: number; until_listed: number},
					[]
				>("SELECT key, focus, until_listed FROM highlight_targets WHERE repo = 'project'")
				.all();
		} finally {
			db.close();
		}
	};

	const plain = await f.run(['--yes', '20']);
	expect(plain.code, plain.stderr).toBe(0);
	expect(highlightRows()).toStrictEqual([]);

	const selected = await f.run(['--select', '--yes', '21']);
	expect(selected.code, selected.stderr).toBe(0);
	expect(highlightRows()).toStrictEqual([
		{key: 'STE-21', focus: 0, until_listed: 1},
	]);
});

// A CLI verb never starts the daemon. The agent's pane monitor does, which
// can be after `open --wait` has begun to wait.
test('CLI --wait begun before any status daemon runs succeeds once one starts and the agent reports to it', async () => {
	const f = await fixture();
	await f.existingWorktree('STE-20');
	const socketPath = statusSocketPath(path.join(f.home, '.pappardelle'));
	const child = f.start(['--resume', '--wait', 'STE-20']);
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	child.stdin.end('2\n');
	const closed = once(child, 'close');
	await until(() => stdout.includes('Workspace STE-20 is ready!'), {
		what: 'idow to finish',
		timeoutMs: 20_000,
	});
	await delay(FIRST_CONNECT_ATTEMPT_MS);
	expect(child.exitCode, stderr).toBe(null);
	expect(fs.existsSync(socketPath)).toBe(false);

	await serveTestDaemon(socketPath);
	await sendHookEvent(socketPath, {
		sessionId: 'session',
		workspaceName: 'project-STE-20',
		status: 'waiting_for_input',
		event: 'SessionStart',
		cwd: path.join(f.home, '.worktrees', 'project', 'STE-20'),
		lastUpdate: Date.now(),
	});

	const [code] = await closed;
	expect(code, stderr).toBe(0);
});

/** A client of the fixture's own MCP server. */
async function mcpClient(
	f: Awaited<ReturnType<typeof fixture>>,
	overrides: NodeJS.ProcessEnv,
): Promise<Client> {
	const client = new Client({name: 'test', version: '1'});
	// This suite may itself run inside a space.
	const env = Object.fromEntries(
		Object.entries({...f.env, ...overrides}).filter(
			(entry): entry is [string, string] =>
				entry[1] !== undefined && entry[0] !== 'PAPPARDELLE_SPACE',
		),
	);
	await client.connect(
		new StdioClientTransport({
			command: f.cli[0]!,
			args: [...f.cli.slice(1), 'mcp'],
			cwd: f.repo,
			env,
			stderr: 'ignore',
		}),
	);
	teardown(async () => client.close());
	return client;
}

test("space_open over MCP keeps idow's output off the protocol channel", async () => {
	const f = await fixture();
	const client = await mcpClient(f, {IDOW_TEST_BYTES: '200000'});

	const result = await client.callTool({
		name: 'space_open',
		arguments: {input: 'STE-20'},
	});

	expect(result.isError).toBeFalsy();
	const [output] = result.content as Array<{text: string}>;
	expect(output!.text.endsWith('Workspace STE-20 is ready!')).toBe(true);
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'STE-20']);
	expect(f.readRegistry()).toStrictEqual(['STE-20']);
	const {tools} = await client.listTools();
	expect(tools.length > 0).toBe(true);
});

test('CLI resumes with the flag first and preserves existing spaces without duplicates', async () => {
	const f = await fixture();
	await f.seed();
	for (const argv of [
		['--resume', 'ste-20'],
		['STE-20', '--resume'],
	]) {
		const result = await f.run(argv);
		expect(result.code).toBe(0);
		expect(f.readRecord().args).toStrictEqual([
			'--resume',
			'--issue-key',
			'STE-20',
		]);
		expect(f.readRegistry()).toStrictEqual(['STE-1', 'STE-20']);
	}
});

test('CLI forwards an explicit profile before a workspace description', async () => {
	const f = await fixture();
	const input = 'fix auth bug';
	for (const args of [
		['--profile', 'test', '--yes', input],
		[input, '--profile', 'test', '--yes'],
	]) {
		const result = await f.run(args, {
			IDOW_TEST_OUTPUT: 'Workspace STE-99 is ready!\n',
		});
		expect(result.code).toBe(0);
		expect(f.readRecord().args).toStrictEqual(['--profile', 'test', input]);
		expect(f.readRegistry()).toStrictEqual(['STE-99']);
	}
});

test('CLI refuses a flag before a command instead of opening a space on it', async () => {
	const f = await fixture();
	for (const args of [
		['--yes', 'station-chef', 'STE-20'],
		['--yes', 'reparent', 'STE-20', '--parent', 'STE-19'],
	]) {
		const result = await f.run(args);
		expect(result.code).toBe(2);
		expect(result.stderr).toStartWith(`Flags go after ${args[1]}: `);
	}

	expect(fs.existsSync(f.record)).toBe(false);
	expect(f.readRegistry()).toStrictEqual([]);
});

test('CLI orders resume before the forced profile for an existing worktree', async () => {
	const f = await fixture();
	f.worktreeOnly('STE-20');
	for (const args of [
		['--profile', 'test', 'STE-20'],
		['--resume', '--profile', 'test', 'STE-20'],
	]) {
		const result = await f.run(args);
		expect(result.code).toBe(0);
		expect(f.readRecord().args).toStrictEqual([
			'--resume',
			'--profile',
			'test',
			'--issue-key',
			'STE-20',
		]);
		expect(f.readRegistry()).toStrictEqual(['STE-20']);
	}
});

test('CLI forwards an agent profile to idow after the profile, where idow reads it', async () => {
	const f = await fixture();
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'agent_profiles:\n  codex:\n    command: codex\n',
	);
	f.worktreeOnly('STE-20');
	const result = await f.run([
		'--agent-profile',
		'codex',
		'--profile',
		'test',
		'STE-20',
	]);
	expect(result.code, result.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--resume',
		'--profile',
		'test',
		'--agent-profile',
		'codex',
		'--issue-key',
		'STE-20',
	]);
	expect(f.readRegistry()).toStrictEqual(['STE-20']);
});

test('CLI rejects an unknown agent profile with the valid names before running idow', async () => {
	const f = await fixture();
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'agent_profiles:\n  codex:\n    command: codex\n',
	);
	const result = await f.run(['--agent-profile', 'codx', 'STE-20']);
	expect(result.code).toBe(1);
	expect(result.stderr).toMatch(
		/Unknown agent profile "codx"\. Agent profiles: claude, codex/,
	);
	expect(fs.existsSync(f.record)).toBe(false);
	expect(f.readRegistry()).toStrictEqual([]);
});

test('CLI rejects an agent profile with no workspace input instead of starting the TUI', async () => {
	const f = await fixture();
	for (const [args, message] of [
		[['--agent-profile', 'claude'], /Usage: pappardelle --agent-profile/],
		[
			['--agent-profile=', 'STE-20'],
			/--agent-profile needs an agent profile name/,
		],
	] as const) {
		const result = await f.run([...args, '--no-layout']);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(message);
		expect(fs.existsSync(f.record)).toBe(false);
	}
});

test('CLI warns, and still succeeds, when idow leaves a running agent on its old profile', async () => {
	const f = await fixture();
	const result = await f.run(['--agent-profile', 'claude', 'STE-20'], {
		IDOW_TEST_OUTPUT:
			'PAPPARDELLE_AGENT_PROFILE_OVERRIDE=skipped\nWorkspace STE-20 is ready!\n',
	});
	expect(result.code, result.stderr).toBe(0);
	expect(result.stderr).toMatch(
		/STE-20: agent already running, claude not applied/,
	);
	expect(result.stdout.includes('PAPPARDELLE_AGENT_PROFILE_OVERRIDE')).toBe(
		false,
	);
	expect(result.stdout).toMatch(/Workspace STE-20 is ready!/);
	expect(f.readRegistry()).toStrictEqual(['STE-20']);
});

test('CLI uses the forced profile team prefix when normalizing a bare issue number', async () => {
	const f = await fixture();
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'    team_prefix: APP\n',
	);
	const result = await f.run(['--profile', 'test', '20']);
	expect(result.code).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--profile',
		'test',
		'--issue-key',
		'APP-20',
	]);
	expect(f.readRegistry()).toStrictEqual(['APP-20']);
});

test('CLI rejects missing profile names and missing workspace input before running idow', async () => {
	const f = await fixture();
	for (const args of [
		['--profile'],
		['--profile', 'test'],
		['--profile=', 'STE-20'],
	]) {
		const result = await f.run([...args, '--no-layout']);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/Usage: pappardelle --profile/);
		expect(fs.existsSync(f.record)).toBe(false);
		expect(f.readRegistry()).toStrictEqual([]);
	}
});

test('CLI automatically resumes an existing worktree even when it is not registered', async () => {
	const f = await fixture();
	f.worktreeOnly('STE-20');
	for (const input of ['20', 'ste-20']) {
		const result = await f.run([input]);
		expect(result.code).toBe(0);
		expect(f.readRecord().args).toStrictEqual([
			'--resume',
			'--issue-key',
			'STE-20',
		]);
		expect(f.readRegistry()).toStrictEqual(['STE-20']);
	}
});

test('CLI --no-resume overrides automatic resume for an existing worktree', async () => {
	const f = await fixture();
	f.worktreeOnly('STE-20');
	const result = await f.run(['STE-20', '--no-resume']);
	expect(result.code).toBe(0);
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'STE-20']);
	expect(f.readRegistry()).toStrictEqual(['STE-20']);
});

test('CLI initializes a saved space again if its worktree is gone', async () => {
	const f = await fixture();
	await f.seed();
	const result = await f.run(['STE-1']);
	expect(result.code).toBe(0);
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'STE-1']);
	expect(f.readRegistry()).toStrictEqual(['STE-1']);
});

test('CLI saves the generated key from split, colored output for description and URL inputs', async () => {
	const f = await fixture();
	for (const [args, input] of [
		[['--resume', '--yes', 'fix auth bug'], 'fix auth bug'],
		[
			['--resume', 'https://linear.app/team/issue/STE-99/fix-auth'],
			'https://linear.app/team/issue/STE-99/fix-auth',
		],
	] as const) {
		const result = await f.run([...args], {
			IDOW_TEST_OUTPUT: '\u001b[32mWorkspace STE-99 is ready!\u001b[0m\n',
		});
		expect(result.code).toBe(0);
		expect(f.readRegistry()).toStrictEqual(['STE-99']);
		expect(f.readRecord().args).toStrictEqual(['--resume', input]);
	}
});

test('CLI preserves lowercase beads keys and child issue suffixes', async () => {
	const f = await fixture('beads');
	const result = await f.run(['STE-a1b2.1']);
	expect(result.code).toBe(0);
	expect(f.readRegistry()).toStrictEqual(['ste-a1b2.1']);
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'ste-a1b2.1']);
});

test('CLI registers the final summary key when the description quotes another ready message', async () => {
	const f = await fixture();
	const input = 'fix the misleading Workspace STE-1 is ready! message';
	const result = await f.run(['--yes', input], {
		IDOW_TEST_OUTPUT:
			`[2026-10-12 15:00:00] [startup] Input: ${input}\n` +
			'\u001b[0;32mWorkspace STE-99 is ready!\u001b[0m\n',
	});
	expect(result.code).toBe(0);
	expect(f.readRegistry()).toStrictEqual(['STE-99']);
});

test('CLI handles a broken stdout pipe and stops idow before returning failure', async () => {
	const f = await fixture();
	await f.seed();
	const pidFile = path.join(f.root, 'idow.pid');
	const child = f.start(['STE-20'], {
		IDOW_TEST_PID_FILE: pidFile,
		IDOW_TEST_KEEP_ALIVE: '1',
	});
	child.stdin.end();
	const closed = once(child, 'close');
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	child.stdout.once('data', () => child.stdout.destroy());
	const [code] = await once(child, 'exit');
	const pid = Number(fs.readFileSync(pidFile, 'utf8'));
	const idowAlive = isPidAlive(pid);
	if (idowAlive) process.kill(pid, 'SIGKILL');
	await closed;
	expect(code).toBe(1);
	expect(idowAlive).toBe(false);
	expect(stderr).toMatch(/Failed to run idow:.*EPIPE/);
	expect(stderr.includes('Unhandled')).toBe(false);
	expect(f.readRegistry()).toStrictEqual(['STE-1']);
});

test('CLI cancels idow subprocesses on a broken pipe even after the shell exits', async () => {
	for (const background of [false, true]) {
		const f = await fixture();
		await f.seed();
		const pidFile = path.join(f.root, 'worker.pid');
		const sideEffect = path.join(f.root, 'worker.finished');
		const worker = path.join(f.root, 'worker.mjs');
		fs.writeFileSync(
			worker,
			`import fs from 'node:fs';
fs.writeFileSync(process.env.IDOW_TEST_PID_FILE, String(process.pid));
process.stdout.write('worker started\\n');
// The CLI only learns its stdout broke on its next write, so keep writing.
setInterval(() => process.stdout.write('worker progress\\n'), 50);
setTimeout(() => fs.writeFileSync(process.env.IDOW_TEST_SIDE_EFFECT, 'finished'), 500);
`,
		);
		fs.writeFileSync(
			f.idow,
			'#!/bin/bash\n"$IDOW_TEST_NODE" "$IDOW_TEST_WORKER"' +
				(background ? ' &\nexit 0\n' : '\n:\n'),
		);
		teardown(() => {
			if (!fs.existsSync(pidFile)) return;
			try {
				process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
			} catch {}
		});
		const child = f.start(['STE-20'], {
			IDOW_TEST_NODE: process.execPath,
			IDOW_TEST_WORKER: worker,
			IDOW_TEST_PID_FILE: pidFile,
			IDOW_TEST_SIDE_EFFECT: sideEffect,
		});
		child.stdin.end();
		const completion = once(child, 'close');
		let stderr = '';
		child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
			stderr += chunk;
		});
		let stdout = '';
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk;
			if (stdout.includes('worker started')) child.stdout.destroy();
		});
		const [code] = await once(child, 'exit');
		await delay(600);
		const workerFinished = fs.existsSync(sideEffect);
		try {
			process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
		} catch {}
		await completion;
		expect(code).toBe(1);
		expect(workerFinished).toBe(false);
		expect(stderr).toMatch(/Failed to run idow:.*EPIPE/);
		expect(f.readRegistry()).toStrictEqual(['STE-1']);
	}
}, 30_000);

test('CLI forwards termination signals to idow subprocesses and preserves its signal exit', async () => {
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
		const f = await fixture();
		await f.seed();
		const pidFile = path.join(f.root, 'worker.pid');
		const sideEffect = path.join(f.root, 'worker.finished');
		const worker = path.join(f.root, 'worker.mjs');
		fs.writeFileSync(
			worker,
			`import fs from 'node:fs';
fs.writeFileSync(process.env.IDOW_TEST_PID_FILE, String(process.pid));
process.stdout.write('worker started\\n');
setTimeout(() => fs.writeFileSync(process.env.IDOW_TEST_SIDE_EFFECT, 'finished'), 500);
setTimeout(() => {}, 30000);
`,
		);
		fs.writeFileSync(
			f.idow,
			'#!/bin/bash\n"$IDOW_TEST_NODE" "$IDOW_TEST_WORKER"\n:\n',
		);
		const child = f.start(['STE-20'], {
			IDOW_TEST_NODE: process.execPath,
			IDOW_TEST_WORKER: worker,
			IDOW_TEST_PID_FILE: pidFile,
			IDOW_TEST_SIDE_EFFECT: sideEffect,
		});
		child.stdin.end();
		child.stderr.resume();
		const completion = once(child, 'close');
		let stdout = '';
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			stdout += chunk;
			if (stdout.includes('worker started')) child.kill(signal);
		});
		const exit = await once(child, 'exit');
		await delay(600);
		const workerFinished = fs.existsSync(sideEffect);
		try {
			process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
		} catch {}
		await completion;
		expect(exit).toStrictEqual([null, signal]);
		expect(workerFinished).toBe(false);
		expect(f.readRegistry()).toStrictEqual(['STE-1']);
	}
}, 30_000);

test('CLI preserves idow failure status without saving a space even after a ready message', async () => {
	const f = await fixture();
	await f.seed();
	const result = await f.run(['STE-20'], {IDOW_TEST_STATUS: '7'});
	expect(result.code).toBe(7);
	expect(f.readRegistry()).toStrictEqual(['STE-1']);
});

test('CLI reports spawn failure instead of succeeding or saving a space', async () => {
	const f = await fixture();
	await f.seed();
	fs.rmSync(f.idow);
	const result = await f.run(['STE-20']);
	expect(result.code).toBe(1);
	expect(result.stderr).toMatch(/ENOENT/);
	expect(f.readRegistry()).toStrictEqual(['STE-1']);
});

test('CLI treats idow signal termination as failure without registering', async () => {
	const f = await fixture();
	await f.seed();
	const result = await f.run(['STE-20'], {IDOW_TEST_SIGNAL: '1'});
	expect(result.code).toBe(1);
	expect(result.stderr).toMatch(/SIGTERM/);
	expect(f.readRegistry()).toStrictEqual(['STE-1']);
});

test('CLI explains successful setup with an unresolved space key and fails', async () => {
	const f = await fixture();
	const result = await f.run(['--yes', 'fix auth bug'], {
		IDOW_TEST_OUTPUT: 'Setup complete\n',
	});
	expect(result.code).toBe(1);
	expect(result.stderr).toMatch(/setup completed.*register.*issue key/i);
	expect(f.readRegistry()).toStrictEqual([]);
});

test('CLI explains registration failure and leaves the registry as it was', async () => {
	const f = await fixture();
	await f.seed();
	const release = f.holdWriteLock();
	let result;
	try {
		result = await f.run(['STE-20']);
	} finally {
		release();
	}

	expect(result.code).toBe(1);
	expect(result.stderr).toMatch(/setup completed.*register/i);
	expect(f.readRegistry()).toStrictEqual(['STE-1']);
});

test('CLI streams output while setup is running and waits for registry persistence', async () => {
	const f = await fixture();
	await f.seed();
	const release = f.holdWriteLock();
	teardown(release);
	const child = f.start(['STE-20']);
	child.stdin.end();
	child.stderr.resume();
	let output = '';
	let exited = false;
	const completion = once(child, 'close').then(([code]) => {
		exited = true;
		return code;
	});
	const outputReady = new Promise<void>(resolve => {
		child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
			output += chunk;
			if (output.includes('Workspace STE')) resolve();
		});
	});
	await Promise.race([
		outputReady,
		completion.then(() => {
			throw new Error(`CLI exited before streaming idow output: ${output}`);
		}),
	]);
	expect(exited).toBe(false);
	await delay(100);
	expect(exited).toBe(false);
	release();
	expect(await completion).toBe(0);
	expect(f.readRegistry()).toStrictEqual(['STE-1', 'STE-20']);
});

test('CLI drains substantial forwarded stdout before exiting to a slow reader', async () => {
	const f = await fixture();
	const bytes = 2 * 1024 * 1024;
	const child = f.start(['STE-20'], {IDOW_TEST_BYTES: String(bytes)});
	child.stdin.end();
	child.stderr.resume();
	const completion = once(child, 'close');
	let stdout = '';
	for await (const chunk of child.stdout) {
		stdout += String(chunk);
		await delay(2);
	}
	expect(await completion).toStrictEqual([0, null]);
	expect(stdout).toBe(
		'Starting new session with: "STE-20"\n' +
			'x'.repeat(bytes) +
			'Workspace STE-20 is ready!\n',
	);
	expect(f.readRegistry()).toStrictEqual(['STE-20']);
});

test('CLI --resume without input fails with usage before running idow or the TUI', async () => {
	const f = await fixture();
	const result = await f.run(['--resume', '--no-layout']);
	expect(result.code).toBe(1);
	expect(result.stderr).toMatch(/Usage: pappardelle --resume/);
	expect(fs.existsSync(f.record)).toBe(false);
	expect(f.readRegistry()).toStrictEqual([]);
});

test('CLI help documents --resume', async () => {
	const f = await fixture();
	const result = await f.run(['--help']);
	expect(result.code).toBe(0);
	expect(result.stdout.includes('--resume')).toBe(true);
	expect(fs.existsSync(f.record)).toBe(false);
});

test('CLI highlight asks a running Pappardelle to select the space', async () => {
	const f = await fixture();
	const {highlight} = f.stores();
	const selected: string[] = [];
	teardown(highlight.watch(request => selected.push(request.issueKey)));

	const result = await f.run(['highlight', 'STE-7']);
	expect(result.code).toBe(0);
	await until(() => selected.length > 0, {what: 'a highlight request'});
	expect(selected[0]).toBe('STE-7');
	expect(fs.existsSync(f.record)).toBe(false);
});

test('CLI commands still run with experimental.sqliteState in project or local config', async () => {
	const f = await fixture();
	const localPath = path.join(f.repo, '.pappardelle.local.yml');
	fs.writeFileSync(localPath, 'experimental:\n  sqliteState: true\n');
	const localResult = await f.run(['highlight', 'STE-7']);
	expect(localResult.code, localResult.stderr).toBe(0);

	fs.unlinkSync(localPath);
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'\nexperimental:\n  sqliteState: true\n',
	);
	const projectResult = await f.run(['highlight', 'STE-7']);
	expect(projectResult.code, projectResult.stderr).toBe(0);
});

test('CLI commands still run when an unrelated config section is invalid', async () => {
	const f = await fixture();
	fs.writeFileSync(
		path.join(f.repo, '.pappardelle.local.yml'),
		'profiles:\n  broken:\n    agent_profile: nonexistent-agent\n',
	);
	const result = await f.run(['highlight', 'STE-7']);
	expect(result.code, result.stderr).toBe(0);
});

test('confirmNewIssue proceeds with --yes, rejects off a terminal, and prompts on a terminal', async () => {
	const errors: string[] = [];
	const questions: string[] = [];

	expect(
		await confirmNewIssue('fix auth bug', true, {
			isTTY: false,
			async confirm(question) {
				questions.push(question);
				return false;
			},
			printError(message) {
				errors.push(message);
			},
		}),
	).toBe('proceed');
	expect(questions).toStrictEqual([]);
	expect(errors).toStrictEqual([]);

	expect(
		await confirmNewIssue('config validate', false, {
			isTTY: false,
			async confirm(question) {
				questions.push(question);
				return true;
			},
			printError(message) {
				errors.push(message);
			},
		}),
	).toBe('rejected');
	expect(questions).toStrictEqual([]);
	expect(errors).toHaveLength(1);
	expect(errors[0]).toMatch(
		/"config validate" is not a known command or issue key/,
	);
	expect(errors[0]).toMatch(/--yes/);

	expect(
		await confirmNewIssue('fix auth bug', false, {
			isTTY: true,
			async confirm(question) {
				questions.push(question);
				return true;
			},
			printError(message) {
				errors.push(message);
			},
		}),
	).toBe('proceed');
	expect(questions[0]).toBe(
		'Create a new issue "fix auth bug" and open a space? [y/N] ',
	);

	expect(
		await confirmNewIssue('config validate', false, {
			isTTY: true,
			async confirm() {
				return false;
			},
			printError() {},
		}),
	).toBe('cancelled');
});

test('isLinearIssueUrl matches uppercase Linear issue URLs the way idow does', () => {
	expect(
		isLinearIssueUrl('https://linear.app/team/issue/STE-99/fix-auth'),
	).toBe(true);
	expect(isLinearIssueUrl('https://linear.app/team/issue/STA1-42')).toBe(true);
	expect(
		isLinearIssueUrl(' https://linear.app/team/issue/STE-99/fix-auth'),
	).toBe(false);
	expect(
		isLinearIssueUrl('https://linear.app/team/issue/ste-99/fix-auth'),
	).toBe(false);
	expect(isLinearIssueUrl('https://example.atlassian.net/browse/STE-99')).toBe(
		false,
	);
	expect(isLinearIssueUrl('config validate')).toBe(false);
});

test('CLI refuses unknown subcommands and unconfirmed descriptions off a terminal without running idow', async () => {
	const f = await fixture();
	for (const args of [
		['settings', 'validate'],
		['list'],
		['https://linear.app/team/issue/ste-99/fix-auth'],
		[' https://linear.app/team/issue/STE-99/fix-auth'],
	]) {
		const result = await f.run(args);
		expect(result.code).toBe(1);
		expect(result.stderr).toMatch(/not a known command or issue key/);
		expect(result.stderr).toMatch(/--yes/);
		expect(fs.existsSync(f.record)).toBe(false);
		expect(f.readRegistry()).toStrictEqual([]);
	}

	const misCased = await f.run(['--YES=false', '--', 'fix auth bug']);
	expect(misCased.code).toBe(2);
	expect(misCased.stderr).toMatch(/Unknown flag --YES/);
	expect(fs.existsSync(f.record)).toBe(false);
});

test('CLI prints help instead of running idow for unknown subcommands with --help or -h', async () => {
	const f = await fixture();
	for (const args of [
		['list', '--help'],
		['--help', 'list'],
		['config', 'validate', '--help'],
		['STE-20', '-h'],
	]) {
		const result = await f.run(args);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/Usage/);
		expect(fs.existsSync(f.record)).toBe(false);
		expect(f.readRegistry()).toStrictEqual([]);
	}
});

test('CLI rejects restart and update with extra positional args even when --yes is passed', async () => {
	const f = await fixture();
	for (const args of [
		['restart', 'extra', '--yes'],
		['--yes', 'restart', 'extra'],
		['--yes', 'update', 'extra'],
	]) {
		const result = await f.run(args);
		expect(result.code).toBe(2);
		expect(result.stderr).toMatch(
			/Unknown command pappardelle (restart|update) extra/,
		);
		expect(fs.existsSync(f.record)).toBe(false);
		expect(f.readRegistry()).toStrictEqual([]);
	}
});

/** An executable `name` holding `script`, first on the PATH it returns. */
function stubCommand(
	f: Awaited<ReturnType<typeof fixture>>,
	name: string,
	script: string,
): NodeJS.ProcessEnv {
	const bin = path.join(f.root, 'bin');
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, name), script, {mode: 0o755});
	return {PATH: [bin, process.env['PATH']].join(path.delimiter)};
}

/** A `bd` that answers `show` with these rows, first on the PATH it returns. */
function stubBd(
	f: Awaited<ReturnType<typeof fixture>>,
	rows: Array<Record<string, unknown>>,
): NodeJS.ProcessEnv {
	return stubCommand(
		f,
		'bd',
		`#!${process.execPath}
const rows = ${JSON.stringify(rows)};
if (process.argv[2] === 'update') {
	require('node:fs').appendFileSync(${JSON.stringify(path.join(f.root, 'bd-updates.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
	console.log('{}');
	process.exit(0);
}
const id = process.argv.find(arg => arg.startsWith('--id='))?.slice(5);
const found = rows.filter(row => row.id === id);
if (found.length === 0) {
	console.error('Issue ' + id + ' not found');
	console.log(JSON.stringify({data: {error: 'no issues found matching the provided IDs'}, schema_version: 1}));
	process.exit(1);
}
console.log(JSON.stringify(found));
`,
	);
}

const BEADS_EPIC = {id: 'ste-a1b2', issue_type: 'epic'};
const BEADS_CHILD = {id: 'ste-a1b2.1', issue_type: 'task', parent: 'ste-a1b2'};

test('CLI --parent needs a space key and an issue key, and exits 2 before asking to file an issue', async () => {
	const f = await fixture();
	for (const args of [
		['--parent', 'STE-1', '--yes', 'fix auth bug'],
		['--parent', 'STE-1', '--no-layout'],
	]) {
		const result = await f.run(args);
		expect(result.code).toBe(2);
		expect(result.stderr).toMatch(/--parent needs an issue key/);
		expect(fs.existsSync(f.record)).toBe(false);
		expect(f.readRegistry()).toStrictEqual([]);
	}

	const empty = await f.run(['--parent', '', 'STE-2']);
	expect(empty.code).toBe(2);
	expect(empty.stderr).toMatch(/--parent needs a space key/);
	expect(fs.existsSync(f.record)).toBe(false);
});

test('CLI refuses a child space before idow runs, recording no link', async () => {
	const f = await fixture('beads');
	const bd = stubBd(f, [BEADS_CHILD]);
	for (const [env, message] of [
		[bd, /ste-a1b2 is not open/],
		[
			{...bd, PAPPARDELLE_SPACE: 'ste-zzzz'},
			/opens child spaces only under itself/,
		],
	] as const) {
		const result = await f.run(['--parent', 'ste-a1b2', 'ste-a1b2.1'], env);
		expect(result.code, result.stderr).toBe(1);
		expect(result.stderr).toMatch(message);
		expect(fs.existsSync(f.record)).toBe(false);
		expect(f.readRegistry()).toStrictEqual([]);
		expect(f.stores().spaceParents.list()).toStrictEqual({
			kind: 'parents',
			parents: [],
		});
	}
});

/** A fixture in sous-chef mode, whose first opens ask the tracker. */
async function withSousChef(provider: string) {
	const f = await fixture(provider);
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'sous_chef:\n  enabled: true\n',
	);
	return f;
}

const LINEAR_EPIC_URL = 'https://linear.app/team/issue/STE-99/big-epic';

/** A `linctl` that has an epic for any key, first on the PATH it returns. */
function stubLinctl(f: Awaited<ReturnType<typeof fixture>>): NodeJS.ProcessEnv {
	return stubCommand(
		f,
		'linctl',
		`#!/bin/sh
echo '{"identifier":"STE-99","parent":null,"children":{"nodes":[{"identifier":"STE-100"}]}}'
`,
	);
}

test('CLI opens a Linear epic by URL as it does by key: a station chef in sous-chef mode', async () => {
	const f = await withSousChef('linear');
	const result = await f.run([LINEAR_EPIC_URL], stubLinctl(f));
	expect(result.code, result.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--station-chef',
		'--issue-key',
		'STE-99',
	]);
	expect(f.readRegistry()).toStrictEqual(['STE-99']);
});

test('CLI takes a Linear URL wherever it takes an issue key: to resume a worktree, and under a parent', async () => {
	const f = await fixture('linear');
	await f.existingWorktree('STE-99');
	const reopened = await f.run([LINEAR_EPIC_URL]);
	expect(reopened.code, reopened.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--resume',
		'--issue-key',
		'STE-99',
	]);

	const child = await f.run(['--parent', 'STE-1', LINEAR_EPIC_URL]);
	expect(child.code).toBe(1);
	expect(child.stderr).toMatch(/STE-1 is not open/);
});

/** A `bd` that never answers, its work done by a child of its own as the npm package's is. */
function stubHungBd(f: Awaited<ReturnType<typeof fixture>>) {
	const pidFile = path.join(f.root, 'bd.pids');
	const env = stubCommand(
		f,
		'bd',
		`#!/bin/sh
sleep 300 &
echo "$$ $!" > '${pidFile}.new'
mv '${pidFile}.new' '${pidFile}'
wait
`,
	);
	const started = async () => {
		await until(() => fs.existsSync(pidFile), {
			what: 'the hung bd',
			timeoutMs: 20_000,
		});
		const pids = fs.readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
		teardown(async () => stopPids(pids, 0));
		return pids;
	};
	return {env, started};
}

test('CLI signalled while a tracker CLI hangs takes it along and starts nothing', async () => {
	const f = await withSousChef('beads');
	const bd = stubHungBd(f);
	const child = f.start(['ste-a1b2'], bd.env);
	child.stdin.end();
	child.stdout.resume();
	child.stderr.resume();
	const closed = once(child, 'close');
	const pids = await bd.started();
	child.kill('SIGTERM');
	expect(await closed).toStrictEqual([null, 'SIGTERM']);
	await until(() => !pids.some(pid => isPidAlive(pid)), {
		what: 'the hung bd to end',
	});
	expect(fs.existsSync(f.record)).toBe(false);
}, 30_000);

test('a cancelled space_open takes a hung tracker CLI along', async () => {
	const f = await withSousChef('beads');
	const bd = stubHungBd(f);
	const client = await mcpClient(f, bd.env);
	const cancel = new AbortController();
	const call = rejectionOf(
		client.callTool(
			{name: 'space_open', arguments: {input: 'ste-a1b2'}},
			undefined,
			{signal: cancel.signal},
		),
	);
	const pids = await bd.started();
	cancel.abort();
	await call;
	await until(() => !pids.some(pid => isPidAlive(pid)), {
		what: 'the hung bd to end',
	});
	expect(fs.existsSync(f.record)).toBe(false);
}, 30_000);

test('CLI says it is reading the tracker while the tracker has not answered, and only when it asks', async () => {
	const f = await withSousChef('beads');
	const answer = path.join(f.root, 'answer');
	const env = stubCommand(
		f,
		'bd',
		`#!/bin/sh
while [ ! -e '${answer}' ]; do sleep 0.05; done
echo '[{"id":"ste-a1b2","issue_type":"task"}]'
`,
	);
	const child = f.start(['ste-a1b2'], env);
	child.stdin.end();
	const closed = once(child, 'close');
	let stdout = '';
	child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
		stdout += chunk;
	});
	await until(() => stdout.includes('Reading ste-a1b2 from the tracker'), {
		what: 'the line about the tracker',
		frame: () => stdout,
		timeoutMs: 20_000,
	});
	expect(fs.existsSync(f.record)).toBe(false);
	fs.writeFileSync(answer, '');
	await closed;
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'ste-a1b2']);

	await f.existingWorktree('ste-c3d4');
	const reopened = await f.run(['ste-c3d4'], env);
	expect(reopened.code, reopened.stderr).toBe(0);
	expect(reopened.stdout).not.toMatch(/from the tracker/);
});

/** A beads fixture whose config names the partner agent ops. */
async function withPartner() {
	const f = await fixture('beads');
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'agents:\n  ops:\n    description: Keeps the deploys moving\n',
	);
	return f;
}

test('CLI opens any issue under a partner agent from the default branch, with no tracker asked', async () => {
	const f = await withPartner();
	const result = await f.run(['--parent', 'ops', 'ste-zzzz'], {
		PAPPARDELLE_SPACE: 'ops',
	});
	expect(result.code, result.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'ste-zzzz']);
	expect(f.stores().spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [{key: 'ste-zzzz', parent: 'ops', kind: 'partner'}],
	});
	expect(result.stdout).toMatch(
		/ste-zzzz is a child space of ops: ops alone answers its prompts/,
	);
});

test('CLI hands a description under a partner agent to idow with the partner named, and only a partner takes one', async () => {
	const f = await withPartner();
	const result = await f.run(['--parent', 'ops', '--yes', 'fix auth bug'], {
		PAPPARDELLE_SPACE: 'ops',
		IDOW_TEST_OUTPUT: 'Workspace ste-n3w1 is ready!\n',
	});
	expect(result.code, result.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--partner-parent',
		'ops',
		'fix auth bug',
	]);
	expect(result.stdout).toMatch(
		/The new space is a child space of ops: ops alone answers its prompts/,
	);

	const other = await f.run(['--parent', 'ops', '--yes', 'fix auth bug'], {
		PAPPARDELLE_SPACE: 'ste-zzzz',
	});
	expect(other.code).toBe(1);
	expect(other.stderr).toMatch(/opens child spaces only under itself/);
});

test('CLI refuses a station chef filed under a partner agent, and a partner agent named as the child', async () => {
	const f = await withPartner();
	const stationChef = await f.run(
		['--station-chef', '--parent', 'ops', '--yes', 'fix auth bug'],
		{PAPPARDELLE_SPACE: 'ops'},
	);
	expect(stationChef.code).toBe(1);
	expect(stationChef.stderr).toMatch(
		/^The new space is a child space, and a child space can't be a station chef/m,
	);

	const partner = await f.run(['--parent', 'ste-zzzz', 'ops']);
	expect(partner.code).toBe(1);
	expect(partner.stderr).toMatch(
		/ops is a partner agent, and a partner agent is never a child space/,
	);
	expect(partner.stdout).not.toMatch(/Partner agent ops/);
	expect(fs.existsSync(f.record)).toBe(false);
});

/** A beads fixture with ste-a1b2 open, its worktree on the branch sd-epic. */
async function epicOpen() {
	const f = await fixture('beads');
	execFileSync('git', [
		'-C',
		f.repo,
		'symbolic-ref',
		'HEAD',
		'refs/heads/sd-epic',
	]);
	await f.stores().spaceIdentities.record(
		newSpaceIdentity({
			repo: 'project',
			key: 'ste-a1b2',
			worktreePath: f.repo,
			socket: 'pappardelle_inner',
		}),
	);
	await f.stores().registry.add('ste-a1b2');
	return f;
}

const WAKES_PARENT =
	'Pappardelle sends ste-a1b2 a note when ste-a1b2.1 blocks, goes idle or closes, so it runs nothing in the background to watch it';

test("CLI opens a child space from its parent's branch and says who answers it", async () => {
	const f = await epicOpen();
	const result = await f.run(
		['--parent', 'ste-a1b2', 'ste-a1b2.1'],
		stubBd(f, [BEADS_CHILD]),
	);
	expect(result.code, result.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--base',
		'sd-epic',
		'--issue-key',
		'ste-a1b2.1',
	]);
	expect(f.stores().spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [
			{
				key: 'ste-a1b2.1',
				parent: 'ste-a1b2',
				kind: 'space',
				baseBranch: 'sd-epic',
			},
		],
	});
	expect(result.stdout).toMatch(/ste-a1b2 alone answers its prompts/);
	expect(result.stdout).toMatch(/\/station-chef/);
	expect(result.stdout).not.toContain(WAKES_PARENT);
});

// idow records the space only after it has fetched the issue and made the
// worktree, and it runs on when whoever opened the child is gone.
test("a child's parent stays open while its idow runs, even without its opener, and closes once that idow died", async () => {
	const f = await epicOpen();
	const pidFile = path.join(f.root, 'idow.pid');
	const env = stubBd(f, [BEADS_CHILD]);
	const opener = f.start(['--parent', 'ste-a1b2', 'ste-a1b2.1'], {
		...env,
		IDOW_TEST_PID_FILE: pidFile,
		IDOW_TEST_KEEP_ALIVE: '1',
	});
	opener.stdin.end();
	opener.stderr.resume();
	// Its last output: a write to the dead opener's pipe would end idow.
	let output = '';
	opener.stdout.setEncoding('utf8').on('data', (chunk: string) => {
		output += chunk;
	});
	await until(() => output.includes('is ready!'));
	const idow = Number(fs.readFileSync(pidFile, 'utf8'));
	teardown(() => {
		if (isPidAlive(idow)) process.kill(idow, 'SIGKILL');
	});
	const closeParent = async () => f.run(['close', 'ste-a1b2', '--yes'], env);

	opener.kill('SIGKILL');
	await once(opener, 'exit');
	expect(isPidAlive(idow)).toBe(true);
	const refused = await closeParent();
	expect(refused.code, refused.stderr).toBe(1);
	expect(refused.stdout).toContain(
		'ste-a1b2 still has child spaces: ste-a1b2.1; close them first',
	);

	process.kill(idow, 'SIGKILL');
	await until(() => !isPidAlive(idow));
	const closed = await closeParent();
	expect(closed.code, closed.stdout + closed.stderr).toBe(0);
	expect(f.readRegistry()).toStrictEqual([]);
}, 30_000);

// Any Pappardelle-launched Claude space holds its wake lock, station chef or
// not, and only a station chef's instructions say what that means.
test('CLI tells a parent whose session holds its wake lock that Pappardelle wakes it about the child', async () => {
	const f = await epicOpen();
	const lock = wakeLockPath(
		path.join(f.home, '.pappardelle', 'repos'),
		'project',
		'ste-a1b2',
	);
	fs.mkdirSync(path.dirname(lock), {recursive: true});
	fs.writeFileSync(lock, String(process.pid));
	const result = await f.run(
		['--parent', 'ste-a1b2', 'ste-a1b2.1'],
		stubBd(f, [BEADS_CHILD]),
	);
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toContain(WAKES_PARENT);
});

test('CLI reopens a recorded child from its recorded base when no parent is named, and claims nothing for a parent', async () => {
	const f = await fixture('beads');
	await f.stores().spaceParents.record({
		key: 'ste-a1b2.1',
		parent: 'ste-a1b2',
		kind: 'space',
		baseBranch: 'sd-epic',
	});
	const result = await f.run(['ste-a1b2.1']);
	expect(result.code, result.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual([
		'--base',
		'sd-epic',
		'--issue-key',
		'ste-a1b2.1',
	]);
	expect(result.stdout).not.toMatch(/alone answers its prompts/);
});

test('CLI refuses a child space whose key the tracker has no issue for', async () => {
	const f = await epicOpen();
	const result = await f.run(
		['--parent', 'ste-a1b2', 'ste-c99'],
		stubBd(f, [BEADS_EPIC]),
	);
	expect(result.code, result.stderr).toBe(1);
	expect(result.stderr).toMatch(
		/ste-c99 is not an issue in the tracker, so it was not opened as a child space of ste-a1b2/,
	);
	expect(fs.existsSync(f.record)).toBe(false);
});

test("CLI says when, in sous-chef mode, it couldn't tell whether an issue is an epic", async () => {
	const f = await fixture('beads');
	fs.appendFileSync(
		path.join(f.repo, '.pappardelle.yml'),
		'sous_chef:\n  enabled: true\n',
	);
	const opened = await f.run(['ste-a1b2'], stubBd(f, [{id: 'ste-a1b2'}]));
	expect(opened.code, opened.stderr).toBe(0);
	expect(f.readRecord().args).toStrictEqual(['--issue-key', 'ste-a1b2']);
	expect(opened.stdout).toContain(
		"Pappardelle couldn't tell whether ste-a1b2 is an epic, so it opened as an ordinary space. `pappardelle station-chef ste-a1b2` makes it a station chef",
	);
});

test('CLI opens an epic as a station chef in sous-chef mode, and any issue with --station-chef', async () => {
	const epic = await fixture('beads');
	fs.appendFileSync(
		path.join(epic.repo, '.pappardelle.yml'),
		'sous_chef:\n  enabled: true\n',
	);
	const opened = await epic.run(['ste-a1b2'], stubBd(epic, [BEADS_EPIC]));
	expect(opened.code, opened.stderr).toBe(0);
	expect(epic.readRecord().args).toStrictEqual([
		'--station-chef',
		'--issue-key',
		'ste-a1b2',
	]);

	const flagged = await fixture();
	const result = await flagged.run(['--station-chef', 'STE-20']);
	expect(result.code, result.stderr).toBe(0);
	expect(flagged.readRecord().args).toStrictEqual([
		'--station-chef',
		'--issue-key',
		'STE-20',
	]);
});

test('CLI station-chef with no key marks the space whose worktree it runs in', async () => {
	const f = await fixture();
	const worktree = path.join(f.home, '.worktrees', 'project', 'STE-20');
	const git = (...args: string[]) =>
		execFileSync('git', ['-C', f.repo, ...args], {stdio: 'ignore'});
	git(
		'-c',
		'user.name=t',
		'-c',
		'user.email=t@example.invalid',
		'commit',
		'--quiet',
		'--allow-empty',
		'-m',
		'init',
	);
	git('worktree', 'add', '--quiet', '-b', 'STE-20', worktree);
	await f.existingWorktree('STE-20');
	await f.stores().registry.add('STE-20');
	const result = await f.run(['station-chef'], {}, worktree);
	expect(result.stderr).toBe('');
	expect(result.stdout).toBe('STE-20 is now a station chef\n');
	expect(f.stores().spaceState.read('STE-20')?.stationChef).toBe(true);
});

// decideOpen: what an open is, decided before idow runs

const PARENT = 'STA-1';
const CHILD = 'STA-2';
const EPIC: IssueLineageLookup = {
	kind: 'lineage',
	lineage: {kind: 'epic', parent: null},
};
const CHILD_ISSUE: IssueLineageLookup = {
	kind: 'lineage',
	lineage: {kind: 'issue', parent: PARENT},
};
const UNAVAILABLE: IssueLineageLookup = {kind: 'unavailable'};
const NOT_FOUND: IssueLineageLookup = {kind: 'not-found'};
const PLAIN: OpenDecision = {kind: 'ordinary', why: 'plain'};
const NOT_A_REPO = 'fatal: not a git repository';

/**
 * Stores with PARENT open, a tracker that answers `lineage`, and a git that
 * knows the branch checked out in PARENT's worktree (null: HEAD is detached)
 * and the branches that exist.
 */
async function opening(
	options: {
		lineage?: IssueLineageLookup;
		parentBranch?: string | null;
		branches?: string[];
		/** The git command that fails as it does outside a repository. */
		gitFails?: 'symbolic-ref' | 'show-ref';
	} = {},
) {
	const state = await testState({spaces: [PARENT]});
	const parentWorktree = worktreePathFor(os.homedir(), state.repo, PARENT);
	const asked: string[] = [];
	const deps: DecideOpenDeps = {
		daos: state.daos,
		tracker: {
			async getIssueLineage(key) {
				asked.push(key);
				return options.lineage ?? UNAVAILABLE;
			},
		},
		async git(cwd, args) {
			const [verb] = args;
			const {parentBranch = 'sd-epic', branches = []} = options;
			if (verb === options.gitFails) return exited(128, NOT_A_REPO);
			if (verb === 'symbolic-ref' && cwd === parentWorktree && parentBranch)
				return exited(0, '', `${parentBranch}\n`);
			if (
				verb === 'show-ref' &&
				branches.some(branch => args.at(-1) === `refs/heads/${branch}`)
			)
				return exited(0);
			return exited(1);
		},
	};
	const open = async (
		request: {
			opener?: Caller;
			issueKey?: string;
			/** A space's key, or a partner agent as it is named. */
			parent?: string | NamedParent;
			stationChef?: boolean;
			sousChefEnabled?: boolean;
		} = {},
	) =>
		decideOpen(
			{
				opener: request.opener ?? {kind: 'user'},
				issueKey: request.issueKey ?? CHILD,
				parent:
					typeof request.parent === 'string'
						? {key: request.parent, kind: 'space'}
						: (request.parent ?? null),
				stationChef: request.stationChef ?? false,
				sousChefEnabled: request.sousChefEnabled ?? false,
			},
			deps,
		);
	const links = (): SpaceParent[] => {
		const listed = state.daos.spaceParents.list();
		if (listed.kind === 'unreadable') throw listed.error;
		return listed.parents;
	};
	return {state, deps, asked, open, links};
}

test('an epic opened for the first time in sous-chef mode is a station chef, and only then', async () => {
	const epic = await opening({lineage: EPIC});
	expect(await epic.open({sousChefEnabled: true})).toStrictEqual({
		kind: 'station-chef',
	});
	expect(await epic.open()).toStrictEqual(PLAIN);
	expect(epic.asked).toStrictEqual([CHILD]);

	const issue = await opening({lineage: CHILD_ISSUE});
	expect(await issue.open({sousChefEnabled: true})).toStrictEqual(PLAIN);
});

test('an issue whose lineage the tracker cannot give opens as an ordinary space, saying so in sous-chef mode', async () => {
	const {open} = await opening({lineage: UNAVAILABLE});
	expect(await open({sousChefEnabled: true})).toStrictEqual({
		kind: 'ordinary',
		why: 'epic-unknown',
	});
	expect(await open()).toStrictEqual(PLAIN);
});

test('a key the tracker has no issue for opens as a plain space, which idow then reports missing', async () => {
	const {open} = await opening({lineage: NOT_FOUND});
	expect(await open({sousChefEnabled: true})).toStrictEqual(PLAIN);
});

test('an epic that already has a space stays what it was, unless the open asks for a station chef', async () => {
	const {state, open, asked} = await opening({lineage: EPIC});
	await recordIdentities(state, [CHILD]);
	expect(await open({sousChefEnabled: true})).toStrictEqual(PLAIN);
	expect(await open({stationChef: true})).toStrictEqual({kind: 'station-chef'});
	expect(asked).toStrictEqual([]);
});

test('a description opens an ordinary space, or a station chef when asked, without the tracker', async () => {
	const {deps, asked} = await opening({lineage: EPIC});
	const describe = async (stationChef: boolean) =>
		decideOpen(
			{
				opener: {kind: 'user'},
				issueKey: null,
				parent: null,
				stationChef,
				sousChefEnabled: true,
			},
			deps,
		);
	expect(await describe(false)).toStrictEqual(PLAIN);
	expect(await describe(true)).toStrictEqual({kind: 'station-chef'});
	expect(asked).toStrictEqual([]);
});

const OPS = {key: 'ops', kind: 'partner'} as const;
const AS_OPS: Caller = {kind: 'space', key: 'ops'};

test('a partner agent takes any issue as its child, from the default branch, asking neither the tracker nor git', async () => {
	const {open, links, asked} = await opening({
		lineage: UNAVAILABLE,
		gitFails: 'symbolic-ref',
	});
	const child = {kind: 'child', parent: 'ops', baseBranch: null} as const;
	expect(await open({opener: AS_OPS, parent: OPS})).toStrictEqual(child);
	expect(links()).toStrictEqual([{key: CHILD, parent: 'ops', kind: 'partner'}]);
	expect(asked).toStrictEqual([]);
	expect(idowOpenFlags(child).base).toBeUndefined();
	// Reopened with no parent named, it is still the partner's.
	expect(await open()).toStrictEqual(child);
});

test('a description under a partner agent is a child for idow to record once its issue is filed', async () => {
	const {deps, links, asked} = await opening({lineage: UNAVAILABLE});
	const describe = async (opener: Caller, stationChef = false) =>
		decideOpen(
			{opener, issueKey: null, parent: OPS, stationChef, sousChefEnabled: true},
			deps,
		);
	const toFile = {kind: 'child-to-file', parent: 'ops'} as const;
	expect(await describe(AS_OPS)).toStrictEqual(toFile);
	expect(await describe({kind: 'user'})).toStrictEqual(toFile);
	expect(idowOpenFlags(toFile)).toStrictEqual({
		base: undefined,
		partnerParent: 'ops',
		stationChef: false,
	});
	expect(await describe({kind: 'space', key: PARENT})).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'child', parent: 'ops', reason: {kind: 'not-own-space'}},
	});
	expect(await describe(AS_OPS, true)).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'station-chef', reason: 'child'},
	});
	expect(links()).toStrictEqual([]);
	expect(asked).toStrictEqual([]);
});

const refusedAs = (reason: ChildOpenRefusal): OpenDecision => ({
	kind: 'refused',
	reason: {kind: 'child', parent: PARENT, reason},
});

test("a child opens from the branch checked out in its parent's worktree, and the link is recorded", async () => {
	const {open, links} = await opening({lineage: CHILD_ISSUE});
	expect(await open({parent: PARENT})).toStrictEqual({
		kind: 'child',
		parent: PARENT,
		baseBranch: 'sd-epic',
	});
	expect(links()).toStrictEqual([
		{key: CHILD, parent: PARENT, kind: 'space', baseBranch: 'sd-epic'},
	]);
});

test('a child already linked reopens on its recorded base, whatever its parent has checked out since', async () => {
	const {state, open, links} = await opening({
		lineage: CHILD_ISSUE,
		parentBranch: 'sd-epic-2',
		branches: [CHILD],
	});
	const link: SpaceParent = {
		key: CHILD,
		parent: PARENT,
		kind: 'space',
		baseBranch: 'sd-epic',
	};
	await state.daos.spaceParents.record(link);
	await recordIdentities(state, [CHILD]);
	expect(await open({parent: PARENT})).toStrictEqual({
		kind: 'child',
		parent: PARENT,
		baseBranch: 'sd-epic',
	});
	expect(links()).toStrictEqual([link]);
});

// The link was vouched for when it was recorded: a retry after a failed open
// and a reopen must not depend on the tracker answering again.
test('a child already linked opens under its parent without the tracker, and under nobody else', async () => {
	const {state, open, asked} = await opening({lineage: UNAVAILABLE});
	await state.daos.spaceParents.record({
		key: CHILD,
		parent: PARENT,
		kind: 'space',
		baseBranch: 'sd-epic',
	});
	expect(await open({parent: PARENT})).toStrictEqual({
		kind: 'child',
		parent: PARENT,
		baseBranch: 'sd-epic',
	});
	expect(
		await open({parent: PARENT, opener: {kind: 'space', key: 'STA-9'}}),
	).toStrictEqual(refusedAs({kind: 'not-own-space'}));
	await state.daos.registry.remove(PARENT);
	expect(await open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'parent-not-open'}),
	);
	expect(asked).toStrictEqual([]);
});

test('an epic opened under a parent is its child, never a station chef', async () => {
	const {open} = await opening({
		lineage: {kind: 'lineage', lineage: {kind: 'epic', parent: PARENT}},
	});
	expect(await open({parent: PARENT, sousChefEnabled: true})).toStrictEqual({
		kind: 'child',
		parent: PARENT,
		baseBranch: 'sd-epic',
	});
});

test('a child is refused, and no link recorded, when its parent may not take it', async () => {
	const unavailable = await opening({lineage: UNAVAILABLE});
	expect(await unavailable.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'lineage-unavailable'}),
	);
	expect(unavailable.links()).toStrictEqual([]);

	const missing = await opening({lineage: NOT_FOUND});
	expect(await missing.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'issue-not-found'}),
	);
	expect(missing.links()).toStrictEqual([]);

	const detached = await opening({lineage: CHILD_ISSUE, parentBranch: null});
	expect(await detached.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'parent-detached'}),
	);
	expect(detached.links()).toStrictEqual([]);

	const branchTaken = await opening({lineage: CHILD_ISSUE, branches: [CHILD]});
	expect(await branchTaken.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'branch-exists'}),
	);
	expect(branchTaken.links()).toStrictEqual([]);

	const unreadableParent = await opening({
		lineage: CHILD_ISSUE,
		gitFails: 'symbolic-ref',
	});
	expect(await unreadableParent.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'git-failed', failure: NOT_A_REPO}),
	);
	expect(unreadableParent.links()).toStrictEqual([]);

	const unreadableBranches = await opening({
		lineage: CHILD_ISSUE,
		branches: [CHILD],
		gitFails: 'show-ref',
	});
	expect(await unreadableBranches.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'git-failed', failure: NOT_A_REPO}),
	);
	expect(unreadableBranches.links()).toStrictEqual([]);

	const unrelated = await opening({
		lineage: {kind: 'lineage', lineage: {kind: 'issue', parent: 'STA-9'}},
	});
	expect(await unrelated.open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'not-tracker-child'}),
	);
	expect(
		await unrelated.open({
			parent: PARENT,
			opener: {kind: 'space', key: 'STA-9'},
		}),
	).toStrictEqual(refusedAs({kind: 'not-own-space'}));
	expect(unrelated.links()).toStrictEqual([]);
});

test('a child is refused, and no link recorded, when its parent closed while the tracker answered', async () => {
	const {state, deps, open, links} = await opening({lineage: CHILD_ISSUE});
	deps.tracker = {
		async getIssueLineage() {
			await state.daos.registry.remove(PARENT);
			return CHILD_ISSUE;
		},
	};
	expect(await open({parent: PARENT})).toStrictEqual(
		refusedAs({kind: 'parent-not-open'}),
	);
	expect(links()).toStrictEqual([]);
});

test('a station chef cannot have a parent, named with it or recorded before', async () => {
	const refused: OpenDecision = {
		kind: 'refused',
		reason: {kind: 'station-chef', reason: 'child'},
	};
	const {state, open, links} = await opening({lineage: CHILD_ISSUE});
	expect(await open({parent: PARENT, stationChef: true})).toStrictEqual(
		refused,
	);
	expect(links()).toStrictEqual([]);

	await state.daos.spaceParents.record({
		key: CHILD,
		parent: PARENT,
		kind: 'space',
		baseBranch: 'sd-epic',
	});
	expect(await open({stationChef: true})).toStrictEqual(refused);
});

// The rail, the dialog and `pappardelle KEY` name no parent. A child whose
// first open failed before its worktree existed still has to start from its
// parent's branch, not the default one.
test("a recorded child opened with no parent named is still its parent's child, on its recorded base", async () => {
	const {state, open, asked, links} = await opening({
		lineage: EPIC,
		parentBranch: 'sd-epic-2',
	});
	const link: SpaceParent = {
		key: CHILD,
		parent: PARENT,
		kind: 'space',
		baseBranch: 'sd-epic',
	};
	await state.daos.spaceParents.record(link);
	const child: OpenDecision = {
		kind: 'child',
		parent: PARENT,
		baseBranch: 'sd-epic',
	};
	expect(await open({sousChefEnabled: true})).toStrictEqual(child);

	// Naming no parent claims nothing, so nothing is checked of the opener or
	// of the parent.
	await state.daos.registry.remove(PARENT);
	expect(await open({opener: {kind: 'space', key: 'STA-9'}})).toStrictEqual(
		child,
	);
	expect(asked).toStrictEqual([]);
	expect(links()).toStrictEqual([link]);
});

test('stores that cannot be read are never read as no parent links', async () => {
	const {deps} = await opening({lineage: CHILD_ISSUE});
	const error = new Error('database is locked');
	expect(
		await decideOpen(
			{
				opener: {kind: 'user'},
				issueKey: CHILD,
				parent: {key: PARENT, kind: 'space'},
				stationChef: false,
				sousChefEnabled: false,
			},
			{
				...deps,
				daos: {
					...deps.daos,
					spaceParents: {
						list: () => ({kind: 'unreadable', error}),
						record: deps.daos.spaceParents.record.bind(deps.daos.spaceParents),
					},
				},
			},
		),
	).toStrictEqual({kind: 'unreadable', error});
});

/** Stores with three spaces open, none under another. */
async function marking() {
	const state = await testState({spaces: [PARENT, CHILD, 'STA-3']});
	const mark = async (caller: Caller, key: string) =>
		markStationChef(caller, key, state);
	const marked = (key: string) =>
		state.daos.spaceState.read(key)?.stationChef === true;
	return {state, mark, marked};
}

test('the chef, main and the space itself mark a space a station chef, once', async () => {
	const {mark, marked} = await marking();

	expect(await mark({kind: 'user'}, PARENT)).toStrictEqual({kind: 'marked'});
	expect(marked(PARENT)).toBe(true);
	expect(await mark({kind: 'space', key: PARENT}, PARENT)).toStrictEqual({
		kind: 'already',
	});

	expect(await mark({kind: 'space', key: 'STA-3'}, 'STA-3')).toStrictEqual({
		kind: 'marked',
	});
	expect(await mark({kind: 'space', key: 'main'}, 'STA-3')).toStrictEqual({
		kind: 'already',
	});
});

test('a space marks only itself', async () => {
	const {mark, marked} = await marking();
	expect(await mark({kind: 'space', key: 'STA-3'}, PARENT)).toStrictEqual({
		kind: 'refused',
		reason: 'not-own-space',
	});
	expect(marked(PARENT)).toBe(false);
});

test('main, a child space and a key with no space are never marked', async () => {
	const {state, mark, marked} = await marking();
	await state.daos.spaceParents.record({
		key: CHILD,
		parent: PARENT,
		kind: 'space',
		baseBranch: 'sd-epic',
	});

	expect(await mark({kind: 'user'}, 'main')).toStrictEqual({
		kind: 'refused',
		reason: 'main',
	});
	expect(await mark({kind: 'space', key: CHILD}, CHILD)).toStrictEqual({
		kind: 'refused',
		reason: 'child',
	});
	expect(await mark({kind: 'user'}, 'STA-404')).toStrictEqual({
		kind: 'refused',
		reason: 'no-space',
	});
	for (const key of ['main', CHILD, 'STA-404']) expect(marked(key)).toBe(false);
});

test('parent links that cannot be read mark nothing', async () => {
	const {state, marked} = await marking();
	const error = new Error('database is locked');
	expect(
		await markStationChef({kind: 'user'}, PARENT, {
			daos: {
				...state.daos,
				spaceParents: {
					list: () => ({kind: 'unreadable', error}),
				},
			},
		}),
	).toStrictEqual({kind: 'unreadable', error});
	expect(marked(PARENT)).toBe(false);
});

// promote: an issue made an epic, and its space a station chef

/** Stores with three spaces open, and a tracker that writes `epic`. */
async function promoting(epic: TrackerWrite) {
	const {state, marked} = await marking();
	const written: string[] = [];
	const promote = async (caller: Caller, key: string) =>
		promoteSpace(caller, key, {
			daos: state.daos,
			tracker: {
				async makeIssueEpic(issueKey) {
					written.push(issueKey);
					return epic;
				},
			},
		});
	return {state, marked, written, promote};
}

test('a promoted issue is made an epic, then its space a station chef', async () => {
	const p = await promoting({kind: 'written'});
	expect(await p.promote({kind: 'user'}, 'STA-3')).toStrictEqual({
		kind: 'promoted',
		epic: {kind: 'made'},
		stationChef: 'marked',
	});
	expect(p.written).toStrictEqual(['STA-3']);
	expect(p.marked('STA-3')).toBe(true);
	expect(await p.promote({kind: 'space', key: 'STA-3'}, 'STA-3')).toStrictEqual(
		{
			kind: 'promoted',
			epic: {kind: 'made'},
			stationChef: 'already',
		},
	);
});

test('an issue the tracker would not make an epic leaves its space unmarked', async () => {
	const p = await promoting({kind: 'failed', detail: 'bd: locked'});
	expect(await p.promote({kind: 'user'}, 'STA-3')).toStrictEqual({
		kind: 'refused',
		reason: {kind: 'tracker', detail: 'bd: locked'},
	});
	expect(p.marked('STA-3')).toBe(false);
});

test('a tracker with no epic type still has the space marked', async () => {
	const how = "Linear has no epic type, so STA-3's issue is unchanged";
	const p = await promoting({kind: 'unsupported', how});
	expect(await p.promote({kind: 'user'}, 'STA-3')).toStrictEqual({
		kind: 'promoted',
		epic: {kind: 'no-type', how},
		stationChef: 'marked',
	});
	expect(p.marked('STA-3')).toBe(true);
});

test('main, a child space, a key with no space and another space are refused before the tracker is asked', async () => {
	const p = await promoting({kind: 'written'});
	await p.state.daos.spaceParents.record({
		key: CHILD,
		parent: PARENT,
		kind: 'space',
		baseBranch: 'sd-epic',
	});
	const refusal = async (caller: Caller, key: string) => {
		const promoted = await p.promote(caller, key);
		return promoted.kind === 'refused' ? promoted.reason : promoted;
	};

	expect(await refusal({kind: 'user'}, 'main')).toStrictEqual({
		kind: 'mark',
		reason: 'main',
	});
	expect(await refusal({kind: 'user'}, CHILD)).toStrictEqual({
		kind: 'mark',
		reason: 'child',
	});
	expect(await refusal({kind: 'user'}, 'STA-404')).toStrictEqual({
		kind: 'mark',
		reason: 'no-space',
	});
	expect(await refusal({kind: 'space', key: 'STA-3'}, PARENT)).toStrictEqual({
		kind: 'mark',
		reason: 'not-own-space',
	});
	expect(p.written).toStrictEqual([]);
});

/** A worktree for `key` on its own branch, its space open. */
async function openWorktree(
	f: Awaited<ReturnType<typeof fixture>>,
	key: string,
) {
	const worktree = path.join(f.home, '.worktrees', 'project', key);
	const git = (...args: string[]) =>
		execFileSync('git', ['-C', f.repo, ...args], {stdio: 'ignore'});
	if (!fs.existsSync(path.join(f.repo, '.git', 'refs', 'heads', 'main')))
		git(
			'-c',
			'user.name=t',
			'-c',
			'user.email=t@example.invalid',
			'commit',
			'--quiet',
			'--allow-empty',
			'-m',
			'init',
		);
	git('worktree', 'add', '--quiet', '-b', key, worktree);
	await f.existingWorktree(key);
	await f.stores().registry.add(key);
	return worktree;
}

const bdUpdates = (f: Awaited<ReturnType<typeof fixture>>): string[][] => {
	const file = path.join(f.root, 'bd-updates.jsonl');
	return fs.existsSync(file)
		? fs
				.readFileSync(file, 'utf8')
				.trim()
				.split('\n')
				.map(line => JSON.parse(line) as string[])
		: [];
};

test('CLI promote with no key makes the issue of the space it runs in an epic, and the space a station chef', async () => {
	const f = await fixture('beads');
	const worktree = await openWorktree(f, 'ste-a1b2');
	const result = await f.run(['promote'], stubBd(f, []), worktree);
	expect(result.stderr).toBe('');
	expect(result.stdout).toBe(
		"ste-a1b2's issue is an epic and ste-a1b2 is now a station chef\nMessage ste-a1b2 to run /station-chef, so its agent takes the station on now\n",
	);
	expect(bdUpdates(f)).toStrictEqual([
		['update', '--type=epic', '--', 'ste-a1b2'],
	]);
	expect(f.stores().spaceState.read('ste-a1b2')?.stationChef).toBe(true);
});

test('CLI promote of a space already a station chef does not ask for /station-chef again', async () => {
	const f = await fixture('beads');
	const worktree = await openWorktree(f, 'ste-a1b2');
	const env = stubBd(f, []);
	await f.run(['promote'], env, worktree);
	const again = await f.run(['promote'], env, worktree);
	expect(again.stderr).toBe('');
	expect(again.stdout).toBe(
		"ste-a1b2's issue is an epic and ste-a1b2 was already a station chef\n",
	);
});

test('CLI reparent sets the tracker parent, then moves the space onto its parent branch', async () => {
	const f = await fixture('beads');
	await openWorktree(f, 'ste-a1b2');
	await openWorktree(f, 'ste-c3');
	const result = await f.run(
		['reparent', 'ste-c3', '--parent', 'ste-a1b2'],
		stubBd(f, [{id: 'ste-c3', issue_type: 'task'}]),
	);
	expect(result.code, result.stderr).toBe(0);
	expect(result.stdout).toBe(
		'ste-c3 moved under ste-a1b2 (had no parent); its tracker parent is now ste-a1b2\n',
	);
	expect(bdUpdates(f)).toStrictEqual([
		['update', '--parent=ste-a1b2', '--', 'ste-c3'],
	]);
	expect(f.stores().spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [
			{
				key: 'ste-c3',
				parent: 'ste-a1b2',
				kind: 'space',
				baseBranch: 'ste-a1b2',
			},
		],
	});
	// No agent runs in either space, so the notes come back to the caller.
	expect(result.stderr).toContain('Pass this on to ste-c3 yourself');
});
