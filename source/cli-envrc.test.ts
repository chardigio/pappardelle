// A repo whose .envrc alone names the state, run without direnv: every command
// reads it, so none falls back to the default places or backend.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {cli, run} from '../test/helpers/run-command.ts';
import {testState} from '../test/helpers/state.ts';
import {stubRex} from '../test/helpers/stub-rex.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {internalEntryCommand} from './runtime.ts';

const TEST_TIMEOUT_MS = 60_000;

async function repoWithEnvrc(exported: Record<string, string> = {}) {
	const root = tempDir('cli-envrc-');
	const home = path.join(root, 'home');
	const bin = path.join(root, 'bin');
	const main = path.join(root, 'repo');
	const worktree = path.join(root, 'STE-1');
	fs.mkdirSync(home);
	fs.mkdirSync(bin);
	fs.writeFileSync(
		path.join(bin, 'gh'),
		`#!/bin/sh\necho '${JSON.stringify({
			state: 'open',
			number: 7,
			head: {ref: 'feat', repo: {full_name: 'o/r'}},
		})}'\n`,
		{mode: 0o755},
	);
	fs.mkdirSync(main);
	const git = (...args: string[]) =>
		execFileSync('git', ['-C', main, ...args], {stdio: 'pipe'});
	git('init', '--quiet', '--initial-branch=trunk');
	git('remote', 'add', 'origin', 'https://github.com/o/r.git');
	fs.writeFileSync(
		path.join(main, '.pappardelle.yml'),
		'version: 1\nteam_prefix: STE\n',
	);
	git('add', '.');
	git(
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'commit',
		'--quiet',
		'-m',
		'initial',
	);
	git('worktree', 'add', '--quiet', '-b', 'STE-1', worktree);
	const {daos, stateDir} = await testState({spaces: ['STE-1']});
	const envrc = {
		PAPPARDELLE_STATE_DB: path.join(stateDir, 'state.db'),
		PAPPARDELLE_STATUS_SOCKET: path.join(stateDir, 'status-1.sock'),
		PAPPARDELLE_TMUX_SOCKET: 'envrc_inner',
		...exported,
	};
	// Untracked, so the worktree has none of its own.
	fs.writeFileSync(
		path.join(main, '.envrc'),
		Object.entries(envrc)
			.map(([name, value]) => `export ${name}="${value}"\n`)
			.join(''),
	);
	return {
		main,
		worktree,
		daos,
		env: {HOME: home, PATH: `${bin}:${process.env['PATH']}`},
		defaultDb: path.join(home, '.pappardelle', 'state.db'),
	};
}

for (const [from, branch] of [
	['main', 'trunk'],
	['worktree', 'STE-1'],
] as const) {
	test(
		`each command run in the ${from === 'main' ? 'main checkout' : "space's worktree"} uses the state the .envrc names`,
		async () => {
			const {env, defaultDb, daos, ...repo} = await repoWithEnvrc();
			const runHere = async (argv: string[]) =>
				run(argv, {cwd: repo[from], env});

			const listed = await runHere(cli('space', 'list'));
			expect(listed.stdout).toContain('STE-1');
			const linked = await runHere(
				cli('link-pr', 'https://github.com/o/r/pull/7'),
			);
			expect(linked.code, linked.stderr).toBe(0);
			expect(daos.spaceState.read(branch)?.prLinks).toHaveLength(1);

			for (const [argv, code] of [
				[cli('restart', '--hard', '--yes'), 0],
				[cli('mcp'), 0],
				// 1: the space has no agent running.
				[
					[
						...internalEntryCommand('--internal-runtime', 'runtime-cli'),
						'agent-live',
						'--repo',
						'repo',
						'STE-1',
					],
					1,
				],
			] as const) {
				const result = await runHere([...argv]);
				expect(result.code, `${argv.join(' ')}: ${result.stderr}`).toBe(code);
			}

			expect(fs.existsSync(defaultDb)).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);
}

test(
	'the backend the .envrc names is the one a command runs on',
	async () => {
		const {main, env} = await repoWithEnvrc({PAPPARDELLE_BACKEND: 'herdr'});
		const result = await run(cli('restart', '--hard', '--yes'), {
			cwd: main,
			env,
		});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('not supported under backend: herdr');
	},
	TEST_TIMEOUT_MS,
);

test(
	"restart --hard without REX_SERVER asks the Rex server in the rail's marker",
	async () => {
		const {main, env, daos} = await repoWithEnvrc({PAPPARDELLE_BACKEND: 'rex'});
		const server = `unix://${path.join(tempDir('cli-envrc-rex-'), 'rex.sock')}`;
		await daos.tuiMarker.write({
			pid: process.pid,
			cliPath: '/',
			sha: 'x',
			paneId: 'block:rail',
			startedAt: 1,
			backendEnv: {REX_SERVER: server},
		});
		const {bin, servers} = stubRex();
		const result = await run(cli('restart', '--hard', '--yes'), {
			cwd: main,
			env: {...env, PATH: `${bin}:${env.PATH}`},
		});
		expect(servers()).toStrictEqual([server]);
		expect(result.stdout).toContain(
			`No Pappardelle sessions on the Rex server at ${server}`,
		);
	},
	TEST_TIMEOUT_MS,
);
