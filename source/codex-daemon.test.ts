import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {
	CODEX_RULES_MARKER,
	codexPartnerArgs,
	codexRemoteArgs,
} from './codex-daemon.ts';

/** A `codex` that logs each call's args and CODEX_HOME, then runs `body`. */
function stubCodex(body = 'exit 0') {
	const dir = tempDir('cxd-bin-');
	const log = path.join(dir, 'calls.log');
	writeFileSync(
		path.join(dir, 'codex'),
		`#!/bin/sh\necho "$* home=$CODEX_HOME" >> '${log}'\n${body}\n`,
		{mode: 0o755},
	);
	return {
		env: {...process.env, PATH: `${dir}:${process.env['PATH']}`},
		calls() {
			try {
				return readFileSync(log, 'utf8').trim().split('\n');
			} catch {
				return [];
			}
		},
	};
}

test("a Codex launch starts the daemon in the agent's CODEX_HOME and attaches to its socket", async () => {
	const codex = stubCodex();
	const worktree = tempDir('cxd-wt-');

	const args = await codexRemoteArgs('codex', worktree, {
		...codex.env,
		CODEX_HOME: '/codex-home',
	});

	expect(codex.calls()).toEqual(['app-server daemon start home=/codex-home']);
	expect(args).toBe(
		"--remote 'unix:///codex-home/app-server-control/app-server-control.sock'",
	);
});

test('a CODEX_HOME set in the command itself is the one the daemon starts in', async () => {
	const codex = stubCodex();

	const args = await codexRemoteArgs(
		'CODEX_HOME=/other codex',
		tempDir('cxd-wt-'),
		codex.env,
	);

	expect(codex.calls()).toEqual(['app-server daemon start home=/other']);
	expect(args).toContain('unix:///other/app-server-control/');
});

test('a ~ in the command is the home the daemon and its socket are found in', async () => {
	const codex = stubCodex();

	const args = await codexRemoteArgs(
		'CODEX_HOME=~/.codex-work codex',
		tempDir('cxd-wt-'),
		{...codex.env, HOME: '/home/me'},
	);

	expect(codex.calls()).toEqual([
		'app-server daemon start home=/home/me/.codex-work',
	]);
	expect(args).toContain('unix:///home/me/.codex-work/app-server-control/');
});

test('a daemon that fails to start leaves Codex launching in-process', async () => {
	const codex = stubCodex('exit 1');

	expect(await codexRemoteArgs('codex', tempDir('cxd-wt-'), codex.env)).toBe(
		'',
	);
	expect(codex.calls()).toHaveLength(1);
});

test("a daemon start that hangs doesn't hold the launch past its timeout", async () => {
	const codex = stubCodex('exec sleep 30');
	const started = Date.now();

	expect(
		await codexRemoteArgs('codex', tempDir('cxd-wt-'), codex.env, {
			timeoutMs: 300,
		}),
	).toBe('');
	expect(Date.now() - started).toBeLessThan(5000);
});

test("a project config of the repo's own keeps Codex in-process, since the rules can't go in it", async () => {
	const codex = stubCodex();
	const worktree = tempDir('cxd-wt-');
	mkdirSync(path.join(worktree, '.codex'));
	writeFileSync(
		path.join(worktree, '.codex', 'config.toml'),
		'model = "gpt"\n',
	);

	expect(await codexRemoteArgs('codex', worktree, codex.env)).toBe('');
	expect(codex.calls()).toEqual([]);
});

test('the project config Pappardelle wrote is no obstacle', async () => {
	const codex = stubCodex();
	const worktree = tempDir('cxd-wt-');
	mkdirSync(path.join(worktree, '.codex'));
	writeFileSync(
		path.join(worktree, '.codex', 'config.toml'),
		`${CODEX_RULES_MARKER}\ndeveloper_instructions = '''\nrules\n'''\n`,
	);

	expect(await codexRemoteArgs('codex', worktree, codex.env)).toStartWith(
		'--remote ',
	);
});

test("a Codex partner's MCP server is handed the partner's own variables", async () => {
	const home = tempDir('cxd-home-');
	writeFileSync(
		path.join(home, 'config.toml'),
		'[mcp_servers.pappardelle]\ncommand = "pappardelle"\nargs = ["mcp"]\n',
	);
	const env = {
		PATH: '/bin',
		PAPPARDELLE_SPACE: 'bot',
		PAPPARDELLE_REPO: 'repo',
	};
	const args = `-c 'mcp_servers.pappardelle.env_vars=["PAPPARDELLE_SPACE","PAPPARDELLE_REPO"]'`;

	expect(await codexPartnerArgs('codex', {...env, CODEX_HOME: home})).toBe(
		args,
	);
	expect(await codexPartnerArgs(`CODEX_HOME=${home} codex`, env)).toBe(args);
	expect(
		await codexPartnerArgs(`CODEX_HOME=~/${path.basename(home)} codex`, {
			...env,
			HOME: path.dirname(home),
		}),
	).toBe(args);
});

test("a Codex partner's MCP server keeps the variables the user gave it", async () => {
	const home = tempDir('cxd-home-');
	writeFileSync(
		path.join(home, 'config.toml'),
		'[mcp_servers.pappardelle]\ncommand = "pappardelle"\nenv_vars = ["JIRA_TOKEN"]\n',
	);
	expect(
		await codexPartnerArgs('codex', {
			CODEX_HOME: home,
			PAPPARDELLE_SPACE: 'bot',
		}),
	).toBe(
		`-c 'mcp_servers.pappardelle.env_vars=["JIRA_TOKEN","PAPPARDELLE_SPACE"]'`,
	);
});

test('a Codex without the Pappardelle MCP server gets no settings for it, which would stop it starting', async () => {
	const home = tempDir('cxd-home-');
	const env = {CODEX_HOME: home, PAPPARDELLE_SPACE: 'bot'};
	expect(await codexPartnerArgs('codex', env)).toBe('');
	writeFileSync(
		path.join(home, 'config.toml'),
		'[mcp_servers.other]\ncommand = "other"\n',
	);
	expect(await codexPartnerArgs('codex', env)).toBe('');
});
