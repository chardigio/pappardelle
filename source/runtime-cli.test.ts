import {execFile, execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, test} from 'bun:test';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {startIsolatedRex} from '../test/helpers/isolated-rex.ts';
import {TEST_REAL_REX} from '../test/helpers/test-run-env.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {KIND_LABEL} from './herdr/terminals.ts';
import {createStateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';

const cli = path.resolve(import.meta.dirname, 'runtime-cli.ts');

type Ran = {status: number; stdout: string; stderr: string};

/** The command a terminal's launch shell runs: its script argument, after `sh` and the shell. */
function launchedCommand(
	argv: readonly string[] | undefined,
): string | undefined {
	return argv?.[argv.indexOf('sh') + 2];
}

/** `pappardelle --internal-runtime` under herdr, against the fake core at `socket`. */
async function runtimeCli(
	args: string[],
	socket: string,
	env: Record<string, string> = {},
): Promise<Ran> {
	const home = tempDir('rtc-home-');
	return new Promise(resolve => {
		execFile(
			process.execPath,
			['--no-env-file', '--config=/dev/null', cli, ...args],
			{
				cwd: home,
				encoding: 'utf8',
				timeout: 10_000,
				env: {
					PATH: process.env['PATH'],
					HOME: home,
					HC_SOCKET: socket,
					PAPPARDELLE_BACKEND: 'herdr',
					...env,
				},
			},
			(error, stdout, stderr) => {
				resolve({
					status: error
						? typeof error.code === 'number'
							? error.code
							: -1
						: 0,
					stdout,
					stderr,
				});
			},
		);
	});
}

function startSpace(socket: string, ...rest: string[]): Promise<Ran> {
	return runtimeCli(
		[
			'start-space',
			'--repo',
			'repo',
			'--key',
			'STA-1',
			'--worktree',
			tempDir('rtc-wt-'),
			'--companion-command',
			'gitui',
			...rest,
		],
		socket,
	);
}

test('start-space starts a space once, and a later run leaves the live agent alone', async () => {
	const {terminals, socket} = await terminalCore();

	const first = await startSpace(socket, '--', 'claude --name STA-1 STA-1');
	expect(first.status, first.stderr).toBe(0);
	expect(first.stdout).toBe('agent started, companion started\n');
	const second = await startSpace(socket, '--', 'claude --continue');
	expect(second.status, second.stderr).toBe(0);
	expect(second.stdout).toBe('agent running, companion running\n');

	const agents = terminals.filter(t => t.labels[KIND_LABEL] === 'agent');
	expect(agents.map(t => launchedCommand(t.argv))).toStrictEqual([
		'claude --name STA-1 STA-1',
	]);
	expect(
		terminals.filter(t => t.labels[KIND_LABEL] === 'companion'),
	).toHaveLength(1);
});

// A finished terminal no longer holds its name, so idow's next launch of the
// space must run what it asks for now: the first prompt was for the first run.
test('after the agent exits, start-space runs the command it is given, not the first prompt', async () => {
	const {terminals, socket} = await terminalCore();
	await startSpace(socket, '--', 'claude --name STA-1 STA-1');
	for (const terminal of terminals) terminal.state = 'finished';

	const resumed = await startSpace(socket, '--', 'claude --continue');
	expect(resumed.status, resumed.stderr).toBe(0);

	const live = terminals.filter(
		t => t.labels[KIND_LABEL] === 'agent' && t.state === 'live',
	);
	expect(live.map(t => launchedCommand(t.argv))).toStrictEqual([
		'claude --continue',
	]);
});

test('start-space --no-agent leaves shells in both terminals', async () => {
	const {terminals, socket} = await terminalCore();

	const started = await startSpace(socket, '--no-agent');
	expect(started.status, started.stderr).toBe(0);
	expect(terminals.map(t => t.argv)).toStrictEqual([undefined, undefined]);
});

// idow skips recording a launch for a space whose agent still runs.
test('agent-live answers 0 for a live agent, 1 for none or a finished one', async () => {
	const {terminals, socket} = await terminalCore();
	const agentLive = async () => {
		const asked = await runtimeCli(
			['agent-live', '--repo', 'repo', 'STA-1'],
			socket,
		);
		return asked.status;
	};

	expect(await agentLive()).toBe(1);
	await startSpace(socket, '--', 'claude');
	expect(await agentLive()).toBe(0);
	for (const terminal of terminals) terminal.state = 'finished';
	expect(await agentLive()).toBe(1);
});

test('agent-live answers 3 when the core cannot be asked', async () => {
	const socket = path.join(tempDir('rtc-none-'), 'core.sock');
	const asked = await runtimeCli(
		['agent-live', '--repo', 'repo', 'STA-1'],
		socket,
		// Nothing to start a core with, so none comes up at the socket.
		{PATH: tempDir('rtc-path-')},
	);
	expect(asked.status, asked.stderr).toBe(3);
});

// The agent's hook asks this to tell the space's agent from its companion.
test('current-space names the space and role of the terminal it runs in', async () => {
	const {terminals, socket} = await terminalCore();
	await startSpace(socket, '--', 'claude');
	const current = async (terminal: string): Promise<unknown> => {
		const asked = await runtimeCli(
			['current-space', '--repo', 'repo', '--json'],
			socket,
			{HC_TERMINAL_ID: terminal},
		);
		return JSON.parse(asked.stdout);
	};

	const agent = terminals.find(t => t.labels[KIND_LABEL] === 'agent')!;
	const companion = terminals.find(t => t.labels[KIND_LABEL] === 'companion')!;
	expect(await current(agent.address)).toStrictEqual({
		kind: 'space',
		key: 'STA-1',
		role: 'agent',
	});
	expect(await current(companion.address)).toStrictEqual({
		kind: 'space',
		key: 'STA-1',
		role: 'companion',
	});
});

test('current-space is none in a terminal that is gone, and in one of another repo', async () => {
	const {terminals, socket} = await terminalCore();
	await startSpace(socket, '--', 'claude');
	const agent = terminals.find(t => t.labels[KIND_LABEL] === 'agent')!;
	const ask = async (repo: string, terminal: string) => {
		const asked = await runtimeCli(
			['current-space', '--repo', repo, '--json'],
			socket,
			{HC_TERMINAL_ID: terminal},
		);
		return {exit: asked.status, current: JSON.parse(asked.stdout) as unknown};
	};

	const none = {exit: 0, current: {kind: 'none'}};
	expect(await ask('other', agent.address)).toStrictEqual(none);
	expect(await ask('repo', 't-gone')).toStrictEqual(none);
});

/**
 * A `rex` whose `do` worker answers every request with an empty result and,
 * like the real one, runs until its stdin closes. It logs the server each
 * run was pointed at, `default` for none.
 */
function stubRex(): {bin: string; servers: () => string[]} {
	const bin = tempDir('rtc-rex-');
	const log = path.join(bin, 'servers');
	fs.writeFileSync(
		path.join(bin, 'rex'),
		[
			'#!/bin/sh',
			`if [ "$1" = -S ]; then echo "$2"; else echo default; fi >>'${log}'`,
			'while [ "$1" != do ]; do shift; done',
			'while IFS= read -r len; do',
			'  id=$(head -c "$len" | sed \'s/.*"id":\\([0-9]*\\).*/\\1/\')',
			'  printf \'{"id":%s,"ok":true,"result":{}}\\n\' "$id"',
			'done',
		].join('\n'),
		{mode: 0o755},
	);
	return {
		bin,
		servers: () =>
			fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
	};
}

/** `agent-live` on Rex through the stub, with `env` over a throwaway HOME. */
async function rexAgentLive(
	bin: string,
	env: Record<string, string> = {},
): Promise<Ran> {
	return runtimeCli(['agent-live', '--repo', 'repo', 'STA-1'], '', {
		PAPPARDELLE_BACKEND: 'rex',
		PATH: `${bin}:${process.env['PATH']}`,
		...env,
	});
}

/** A throwaway HOME whose state holds a marker of a rail with `backendEnv`. */
async function homeWithRail(
	backendEnv: Record<string, string>,
): Promise<string> {
	const home = tempDir('rtc-home-');
	const stateDir = path.join(home, '.pappardelle');
	await prepareStateDb({stateDir});
	await createStateDaos({repo: 'repo', stateDir}).tuiMarker.write({
		pid: process.pid,
		cliPath: '/',
		sha: 'x',
		paneId: 'block:rail',
		startedAt: 0,
		backendEnv,
	});
	return home;
}

// Hooks ask with a timeout of a few seconds, so an answer that comes out
// while the process stays up for Rex's warm worker reaches them as no answer.
test('a verb on Rex exits once it has answered, without waiting on the rex worker', async () => {
	const rex = stubRex();
	const asked = await rexAgentLive(rex.bin, {
		REX_SERVER: `unix://${path.join(rex.bin, 'rex.sock')}`,
	});
	expect(asked.status, asked.stderr).toBe(1);
}, 15_000);

// Codex starts its MCP servers with almost no env, so `pappardelle mcp` has
// no REX_SERVER even when the spaces live on another server.
test('with no REX_SERVER a verb asks the Rex server the rail recorded, the default one included', async () => {
	const rex = stubRex();
	const server = `unix://${path.join(rex.bin, 'rail.sock')}`;
	const elsewhere = await rexAgentLive(rex.bin, {
		HOME: await homeWithRail({REX_SERVER: server}),
	});
	expect(elsewhere.status, elsewhere.stderr).toBe(1);
	const onDefault = await rexAgentLive(rex.bin, {
		HOME: await homeWithRail({}),
	});
	expect(onDefault.status, onDefault.stderr).toBe(1);
	expect(rex.servers()).toStrictEqual([server, 'default']);
});

test('with no REX_SERVER and no rail that recorded one, a verb refuses rather than ask the default server', async () => {
	const rex = stubRex();
	const asked = await rexAgentLive(rex.bin);
	expect(asked.status).toBe(3);
	expect(asked.stderr).toContain('REX_SERVER is unset');
	expect(rex.servers()).toStrictEqual([]);
});

/** The command lines of `pid` and every process below it. */
function processTree(pid: number): string[] {
	const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,args='], {
		encoding: 'utf8',
	})
		.split('\n')
		.map(line => /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line))
		.filter(match => match !== null)
		.map(([, child, parent, args]) => ({
			pid: Number(child),
			ppid: Number(parent),
			args: args!,
		}));
	const tree: string[] = [];
	const pids = [pid];
	while (pids.length > 0) {
		const next = pids.shift()!;
		for (const row of rows) {
			if (row.pid === next) tree.push(row.args);
			if (row.ppid === next) pids.push(row.pid);
		}
	}

	return tree;
}

describe.if(Boolean(process.env[TEST_REAL_REX]))(
	'on an isolated Rex server',
	() => {
		// Codex runs its hooks in a shared daemon outside the agent's terminal,
		// so the session hook finds the agent through this pid.
		test('agent-pid names the first process of the agent block, which runs the agent', async () => {
			const rex = await startIsolatedRex();
			const env = {
				PAPPARDELLE_BACKEND: 'rex',
				REX_SERVER: rex.server,
				PAPPARDELLE_TEST_TMPDIR: process.env['PAPPARDELLE_TEST_TMPDIR'] ?? '',
			};
			const started = await runtimeCli(
				[
					'start-space',
					'--repo',
					'repo',
					'--key',
					'STA-1',
					'--worktree',
					tempDir('rtc-wt-'),
					'--',
					'sleep 3127',
				],
				'',
				env,
			);
			expect(started.status, started.stderr).toBe(0);

			const asked = await runtimeCli(
				['agent-pid', '--repo', 'repo', 'STA-1'],
				'',
				env,
			);
			expect(asked.status, asked.stderr).toBe(0);
			expect(processTree(Number(asked.stdout))).toContain('sleep 3127');
		}, 30_000);
	},
);
