// Every entry ends by setting process.exitCode and letting the event loop
// drain, so a handle left open would keep it running instead of exiting.
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {internalEntryCommand} from './runtime.ts';

// Far above a source run's start-up on a slow runner; an entry that never
// ends is killed here.
const HANG_MS = 20_000;
const TEST_TIMEOUT_MS = 30_000;

type Run = {code: number | null; stdout: string; stderr: string};

async function run(
	argv: string[],
	options: {cwd?: string; env?: Record<string, string>; stdin?: 'pipe'} = {},
): Promise<Run> {
	const [command, ...args] = argv;
	const child = spawn(command!, args, {
		cwd: options.cwd,
		env: {...process.env, ...options.env},
		stdio: [options.stdin ?? 'ignore', 'pipe', 'pipe'],
	});
	teardown(() => child.kill('SIGKILL'));
	const hang = setTimeout(() => child.kill('SIGKILL'), HANG_MS);
	let stdout = '';
	let stderr = '';
	child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
		stdout += chunk;
	});
	child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	const [code] = (await once(child, 'close')) as [number | null];
	clearTimeout(hang);
	return {code, stdout, stderr};
}

const cli = (...args: string[]) => [
	process.execPath,
	path.join(import.meta.dirname, 'cli.tsx'),
	...args,
];

function repoWithConfig(config: string): string {
	const repo = tempDir('cli-exit-');
	execFileSync('git', ['init', '--quiet', repo]);
	writeFileSync(path.join(repo, '.pappardelle.yml'), config);
	return repo;
}

test(
	'a CLI verb ends with the code it returns',
	async () => {
		const repo = repoWithConfig('version: 1\nteam_prefix: STE\n');
		const cases: Array<{
			args: string[];
			env?: Record<string, string>;
			code: number;
			stderr: RegExp;
		}> = [
			{args: ['--help'], code: 0, stderr: /^$/},
			{args: ['--resume'], code: 1, stderr: /Usage: pappardelle --resume/},
			{
				args: ['close', 'STE-1'],
				env: {PAPPARDELLE_BACKEND: 'nope'},
				code: 2,
				stderr: /PAPPARDELLE_BACKEND=nope is not a backend/,
			},
			{
				args: ['send', 'STE-1', '--keys', 'Esc'],
				code: 2,
				stderr: /Unknown key "Esc"/,
			},
			{
				args: ['state', 'STE-1'],
				env: {PAPPARDELLE_BACKEND: 'nope'},
				code: 2,
				stderr: /PAPPARDELLE_BACKEND=nope is not a backend/,
			},
		];
		for (const {args, env, code, stderr} of cases) {
			const result = await run(cli(...args), {cwd: repo, env});
			expect({args, code: result.code}).toEqual({args, code});
			expect(result.stderr).toMatch(stderr);
		}
	},
	TEST_TIMEOUT_MS * 2,
);

test(
	'a verb in a repo with no config ends with 1 and says so',
	async () => {
		const repo = tempDir('cli-exit-');
		execFileSync('git', ['init', '--quiet', repo]);
		for (const args of [['spaces'], ['state', 'STE-1']]) {
			const result = await run(cli(...args), {cwd: repo});
			expect({args, code: result.code}).toEqual({args, code: 1});
			expect(result.stderr).toContain('No .pappardelle.yml found');
		}
	},
	TEST_TIMEOUT_MS * 2,
);

test(
	'words after -- run no command, even ones that name it',
	async () => {
		// An open stops at an invalid config, so none of these gets as far as
		// filing an issue.
		const repo = repoWithConfig('version: 1\nteam_prefix: 7\n');
		for (const words of [
			['close', 'STE-1'],
			['highlight', 'STE-1'],
			['link-pr'],
			['promote', 'STE-1'],
			['restart'],
			['send'],
		]) {
			const result = await run(cli('--yes', '--', ...words), {cwd: repo});
			expect({words, code: result.code}).toEqual({words, code: 1});
			expect(result.stderr).toContain('Invalid .pappardelle.yml configuration');
		}
	},
	TEST_TIMEOUT_MS * 2,
);

test(
	'a verb that fails inside a callback ends with the code the failure carries',
	async () => {
		// team_prefix is needed to resolve "5", and this config is invalid.
		const repo = repoWithConfig('version: 1\nteam_prefix: 7\n');
		const result = await run(cli('space', 'get', '5'), {cwd: repo});
		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'5 needs team_prefix from .pappardelle.yml, which is invalid',
		);
	},
	TEST_TIMEOUT_MS,
);

test(
	'the internal state and runtime entries end with 2 on a backend that does not exist',
	async () => {
		const repo = repoWithConfig('version: 1\nteam_prefix: STE\n');
		const env = {PAPPARDELLE_BACKEND: 'nope'};
		const state = await run(
			[
				...internalEntryCommand('--internal-state', 'state-cli'),
				'backend',
				'--project-root',
				repo,
				'--main-root',
				repo,
			],
			{cwd: repo, env},
		);
		expect(state.code).toBe(2);
		expect(state.stderr).toMatch(/PAPPARDELLE_BACKEND=nope is not a backend/);
		const runtime = await run(
			[
				...internalEntryCommand('--internal-runtime', 'runtime-cli'),
				'agent-live',
			],
			{cwd: repo, env},
		);
		expect(runtime.code).toBe(2);
		expect(runtime.stderr).toMatch(/PAPPARDELLE_BACKEND=nope is not a backend/);
	},
	TEST_TIMEOUT_MS,
);

test(
	'the graphics proxy ends with its program while its terminal stays open',
	async () => {
		const result = await run(
			[
				...internalEntryCommand(
					'--internal-graphics-proxy',
					'graphics-proxy-cli',
				),
				'--',
				'/bin/sh',
				'-c',
				'echo ran; exit 3',
			],
			{stdin: 'pipe'},
		);
		expect(result.code).toBe(3);
		expect(result.stdout).toContain('ran');
	},
	TEST_TIMEOUT_MS,
);

test(
	'the graphics proxy ends on a hangup its program ignores',
	async () => {
		const pidFile = path.join(tempDir('cli-exit-'), 'program.pid');
		const [command, ...args] = internalEntryCommand(
			'--internal-graphics-proxy',
			'graphics-proxy-cli',
		);
		const proxy = spawn(
			command!,
			[
				...args,
				'--',
				'/bin/sh',
				'-c',
				'trap "" HUP TERM; echo $$ > "$0"; echo ready; exec sleep 30',
				pidFile,
			],
			{stdio: ['pipe', 'pipe', 'ignore']},
		);
		teardown(() => proxy.kill('SIGKILL'));
		teardown(() => {
			const pid = Number(readFileSync(pidFile, 'utf8'));
			if (pid > 0) process.kill(pid, 'SIGKILL');
		});
		const hang = setTimeout(() => proxy.kill('SIGKILL'), HANG_MS);
		let stdout = '';
		await new Promise<void>(resolve => {
			proxy.stdout.setEncoding('utf8').on('data', (chunk: string) => {
				stdout += chunk;
				if (stdout.includes('ready')) resolve();
			});
		});
		proxy.kill('SIGHUP');
		const [code] = (await once(proxy, 'close')) as [number | null];
		clearTimeout(hang);
		expect(code).toBe(129);
	},
	TEST_TIMEOUT_MS,
);

test(
	'the status filter refuses a call without its arguments with 2',
	async () => {
		const result = await run(
			internalEntryCommand('--internal-status-filter', 'rex/status-filter-cli'),
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain(
			'Usage: pappardelle --internal-status-filter',
		);
	},
	TEST_TIMEOUT_MS,
);

test(
	'output larger than a pipe buffer reaches a slow reader before an exit that sets the code',
	async () => {
		const script = `process.stdout.write('x'.repeat(300_000));
process.exitCode = 3;`;
		const result = await run([
			'/bin/sh',
			'-c',
			`{ "$0" -e "$1"; echo "exit $?" >&2; } | (sleep 0.3; wc -c)`,
			process.execPath,
			script,
		]);
		expect(result.stdout.trim()).toBe('300000');
		expect(result.stderr.trim()).toBe('exit 3');
	},
	TEST_TIMEOUT_MS,
);
