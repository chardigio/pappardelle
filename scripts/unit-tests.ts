// Runs the unit tests: bun test across worker processes, in an environment
// of the run's own. test/helpers/test-guard.ts refuses any other.
import {constants} from 'node:fs';
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
	makeThrowawayHome,
	pathWithBun,
	testRunEnv,
} from '../test/helpers/env.ts';
import {
	HC_GUARDED_BINARIES,
	STANDIN_AGENTS,
	TEST_AGENT_STANDINS,
	TEST_HC_GUARD,
	TEST_HC_REFUSALS,
	TEST_HOME,
	TEST_REAL_CODEX,
	TEST_REAL_HC,
	TEST_REAL_REX,
	TEST_REX_GUARD,
	TEST_REX_REFUSALS,
	TEST_TMPDIR,
	TEST_TMUX_REFUSALS,
	TEST_TMUX_TMPDIR,
} from '../test/helpers/test-run-env.ts';
import {processesNaming} from '../test/helpers/processes.ts';
import {
	requireStarted,
	runProcess,
	startProcess,
} from '../source/subprocess.ts';

const TEST_TIMEOUT_MS = 120_000;
const repoRoot = path.resolve(import.meta.dir, '..');

// The test tmux guard: tests and everything they start get a tmux that
// refuses the user's own servers, a private TMUX_TMPDIR and no TMUX. A test
// that reached the inner server once ended every agent session the user had
// open. The script reads the TMUX_TMPDIR this run was started with to learn
// which directory is live.
const guardSetup = requireStarted(
	startProcess(path.join(repoRoot, 'test/helpers/tmux-guard-env.sh'), [], {
		env: {...process.env, PATH: pathWithBun()},
		stdout: 'pipe',
		stderr: 'inherit',
	}),
);
const guardOutput = await new Response(guardSetup.stdout).text();
if (!(await succeeds(guardSetup)))
	throw new Error('Could not set up the test tmux guard');
const guardExports: Record<string, string> = {};
for (const line of guardOutput.split('\n')) {
	const exported = /^export (\w+)='(.*)'$/.exec(line);
	if (exported)
		guardExports[exported[1]!] = exported[2]!.replaceAll(`'\\''`, "'");
}

// Without tmux the guard sets nothing up and the tmux tests skip themselves.
const guardRefusals = guardExports[TEST_TMUX_REFUSALS];

// Under /tmp rather than os.tmpdir(): on macOS that is a long /var/folders
// path, and the sockets tests create under it would pass the ~104-byte unix
// socket limit.
const runRoot = await mkdtemp('/tmp/ptr-');
const runTmpdir = path.join(runRoot, 'tmp');
await mkdir(runTmpdir);
// Unguarded, a TMUX_TMPDIR of the run's own still keeps a test's default and
// -L servers off the user's.
const runTmuxTmpdir = guardExports['TMUX_TMPDIR'] ?? path.join(runRoot, 'tmux');
await mkdir(runTmuxTmpdir, {recursive: true});
// Outside the run tmpdir, so what tests leave in HOME doesn't count against
// its leak check.
const throwawayHome = makeThrowawayHome();

const hcGuard = await setUpHcGuard();
const rexGuard = await setUpRexGuard();
const agentStandins = await setUpAgentStandins();

const env: Record<string, string | undefined> = {
	...testRunEnv(throwawayHome),
	...guardExports,
	PATH: [
		path.join(agentStandins, 'bin'),
		path.join(rexGuard.dir, 'bin'),
		path.join(hcGuard.dir, 'bin'),
		guardExports['PATH'] ?? testRunEnv(throwawayHome)['PATH'],
	].join(path.delimiter),
	[TEST_HC_GUARD]: hcGuard.dir,
	[TEST_HC_REFUSALS]: hcGuard.refusals,
	[TEST_REAL_HC]: hcGuard.realHc,
	[TEST_REX_GUARD]: rexGuard.dir,
	[TEST_REX_REFUSALS]: rexGuard.refusals,
	[TEST_REAL_REX]: rexGuard.realRex,
	[TEST_REAL_CODEX]: process.env[TEST_REAL_CODEX],
	[TEST_AGENT_STANDINS]: agentStandins,
	TMPDIR: runTmpdir,
	TMUX_TMPDIR: runTmuxTmpdir,
	[TEST_HOME]: throwawayHome,
	[TEST_TMPDIR]: runTmpdir,
	[TEST_TMUX_TMPDIR]: runTmuxTmpdir,
	// Bun keeps transpiled modules under HOME; the developer's cache saves
	// every run from starting cold.
	BUN_RUNTIME_TRANSPILER_CACHE_PATH:
		process.env['BUN_RUNTIME_TRANSPILER_CACHE_PATH'] ??
		path.join(
			process.env['XDG_CACHE_HOME'] ??
				path.join(process.env['HOME'] ?? throwawayHome, '.cache'),
			'bun',
			'@t@',
		),
};

const tests = requireStarted(
	startProcess(
		process.execPath,
		[
			'test',
			'--parallel',
			`--timeout=${TEST_TIMEOUT_MS}`,
			...process.argv.slice(2),
		],
		{
			cwd: repoRoot,
			env,
			stdin: 'inherit',
			stdout: 'inherit',
			stderr: 'inherit',
		},
	),
);
// The workers have to stop before the run's directories are swept and
// removed under them.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
	process.on(signal, () => {
		tests.kill(signal);
	});
}

const testsExit = await tests.exited;
// A core outlives whatever started it (launchd on macOS) and names nothing of
// the run in its command line, so the process sweep would never find it.
const strayCores = await stopCores(runRoot, hcGuard.realHc);
// Stops the tmux servers left in the run's directories before the process
// sweep, which would kill a server and leave its panes' children running.
// Teardowns often discard tmux's exit status, so the guard logs each refusal,
// and unlike leaks, a refusal fails even a run that already failed: the test
// that made it would have killed the user's tmux sessions.
const finished = guardRefusals
	? await succeeds(
			requireStarted(
				startProcess(
					path.join(repoRoot, 'test/helpers/tmux-guard-env.sh'),
					[
						'--finish',
						guardRefusals,
						...(testsExit === 0 ? ['--fail-on-leaks'] : []),
						runRoot,
					],
					{env, stdout: 2, stderr: 'inherit'},
				),
			),
		)
	: undefined;
const leaks = [
	...strayCores,
	...sweepProcesses(runRoot),
	...sweepProcesses(runTmuxTmpdir),
];
// A failed or interrupted run stops tests before their own cleanup runs, so
// leftovers then say nothing about the tests.
// Bun keeps the headers of its built-in C compiler here for every later
// compile, as the graphics proxy's pty shim does in each companion pane.
const BUN_COMPILER_CACHE = /^bun-cc-\d+$/;
if (testsExit === 0) {
	const left = await readdir(runTmpdir);
	leaks.push(
		...left
			.filter(entry => !BUN_COMPILER_CACHE.test(entry))
			.map(entry => `left ${entry}`),
	);
}

if (testsExit === 0 && leaks.length > 0) {
	console.error(
		`Tests left ${leaks.length} things behind. Remove what a test creates or starts, e.g. with tempDir(prefix) from test/helpers/temp-dir.ts and teardown() from test/helpers/teardown.ts:`,
	);
	for (const leak of leaks) console.error(`  ${leak}`);
}

// A handle that answered exists() keeps the size it saw then, so the text is
// read through a fresh one.
async function refusalsIn(file: string): Promise<string> {
	if (!(await Bun.file(file).exists())) return '';
	const text = await Bun.file(file).text();
	return text.trim();
}

// Like the tmux guard's, a refusal fails even a run that already failed.
const hcRefusals = await refusalsIn(hcGuard.refusals);
if (hcRefusals) {
	console.error(
		`The test hc guard refused hc, herdr or herdr-app calls outside the run tmpdir. Give each test an isolated core with HC_SOCKET under its tempDir():\n${hcRefusals}`,
	);
}

const rexRefusals = await refusalsIn(rexGuard.refusals);
if (rexRefusals) {
	console.error(
		`The test rex guard refused rex calls outside the run tmpdir. Give each test an isolated server with -S unix://<socket under tempDir()>:\n${rexRefusals}`,
	);
}

for (const dir of [runRoot, throwawayHome]) {
	try {
		await rm(dir, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 50,
		});
	} catch (error) {
		// A process the sweep could not stop can still be writing; what it
		// leaves is under /tmp and says nothing about the tests.
		console.warn(`Could not remove ${dir}: ${String(error)}`);
	}
}

process.exitCode =
	finished === false ||
	hcRefusals !== '' ||
	rexRefusals !== '' ||
	(testsExit === 0 && leaks.length > 0)
		? 1
		: testsExit;

async function succeeds(child: Bun.Subprocess): Promise<boolean> {
	await child.exited;
	return child.exitCode === 0;
}

/** Kills what is still running with `root` in its command line. */
function sweepProcesses(root: string): string[] {
	const killed: string[] = [];
	for (const pid of processesNaming(root)) {
		try {
			process.kill(pid, 'SIGKILL');
			killed.push(`process ${pid}`);
		} catch {}
	}

	return killed;
}

/**
 * The test hc guard: a wrapper for each of hc, herdr and herdr-app, first on
 * PATH, that runs test/helpers/hc-guard.sh with the real binary found now, or
 * none. Kept in the run root, outside the run tmpdir its leak check reads.
 */
async function setUpHcGuard(): Promise<{
	dir: string;
	refusals: string;
	realHc: string;
}> {
	const dir = path.join(runRoot, 'hc-guard');
	await mkdir(path.join(dir, 'bin'), {recursive: true});
	const script = path.join(dir, 'hc-guard.sh');
	await copyFile(path.join(repoRoot, 'test/helpers/hc-guard.sh'), script);
	const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
	const real: Record<string, string> = {};
	for (const name of HC_GUARDED_BINARIES) {
		real[name] = Bun.which(name) ?? '';
		await writeFile(
			path.join(dir, 'bin', name),
			`#!/bin/sh\nexec /bin/sh ${quote(script)} ${name} ${quote(real[name])} "$@"\n`,
			{mode: 0o755},
		);
	}

	return {dir, refusals: path.join(dir, 'refusals.log'), realHc: real['hc']!};
}

/**
 * The test rex guard: a wrapper for `rex`, first on PATH, that runs
 * test/helpers/rex-guard.sh with a copy of the real binary found now, or none.
 *
 * Rex puts its own binary's directory first on every block's PATH unless PATH
 * has it already. The copy beside the wrapper keeps /usr/bin, say, and the real
 * rex, tmux and claude in it from coming ahead of the guards in a block. A
 * symlink would not: Rex resolves it.
 */
async function setUpRexGuard(): Promise<{
	dir: string;
	refusals: string;
	realRex: string;
}> {
	const dir = path.join(runRoot, 'rex-guard');
	await mkdir(path.join(dir, 'bin'), {recursive: true});
	const script = path.join(dir, 'rex-guard.sh');
	await copyFile(path.join(repoRoot, 'test/helpers/rex-guard.sh'), script);
	const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
	const installedRex = Bun.which('rex');
	const realRex = installedRex ? path.join(dir, 'bin', 'rex-real') : '';
	if (installedRex)
		await copyFile(installedRex, realRex, constants.COPYFILE_FICLONE);
	await writeFile(
		path.join(dir, 'bin', 'rex'),
		`#!/bin/sh\nexec /bin/sh ${quote(script)} ${quote(realRex)} "$@"\n`,
		{mode: 0o755},
	);
	return {dir, refusals: path.join(dir, 'refusals.log'), realRex};
}

async function setUpAgentStandins(): Promise<string> {
	const dir = path.join(runRoot, 'agent-standins');
	await mkdir(path.join(dir, 'bin'), {recursive: true});
	for (const name of STANDIN_AGENTS) {
		await writeFile(
			path.join(dir, 'bin', name),
			`#!/bin/sh\necho '${name} stand-in: no ${name} in unit tests' >&2\nexit 1\n`,
			{mode: 0o755},
		);
	}

	return dir;
}

/**
 * Stops every core still serving a socket under `root` and names each one. A
 * test's tempDir() removes the socket file with the dir, but not the core, so
 * cores are also found by the socket they hold open.
 */
async function stopCores(root: string, realHc: string): Promise<string[]> {
	if (!realHc) return [];
	const roots = [root, await realpath(root)].map(dir => `${dir}/`);
	const entries = await readdir(root, {recursive: true});
	const socketFiles = await sockets(
		entries
			.map(entry => path.join(root, entry))
			.filter(entry => entry.endsWith('.sock')),
	);
	const listeners = await coreListeners();
	const held = listeners.filter(({socket}) =>
		roots.some(dir => socket.startsWith(dir)),
	);
	const heldSockets = new Set([
		...socketFiles,
		...(await sockets(held.map(({socket}) => socket))),
	]);
	const stopped = await Promise.all(
		[...heldSockets].map(async socket => {
			// A socket that isn't a core's never answers; `hc server stop` with
			// no core behind the socket starts none.
			const stop = await runProcess(realHc, ['server', 'stop', '--json'], {
				env: {...env, HC_SOCKET: socket},
				timeoutMs: 5000,
			});
			return 'stdout' in stop && stop.stdout.includes('"stopped":true')
				? socket
				: null;
		}),
	);
	const stoppedSockets = new Set(stopped.filter(socket => socket !== null));
	const left = [...stoppedSockets].map(
		socket => `herdr-core left running on ${socket}`,
	);
	for (const {pid, socket} of held) {
		if (stoppedSockets.has(socket)) continue;
		try {
			process.kill(pid, 'SIGKILL');
			left.push(`herdr-core ${pid} left running on ${socket}, removed`);
		} catch {}
	}

	return left;
}

/** herdr-core processes and the unix sockets they listen on, from lsof. */
async function coreListeners(): Promise<Array<{pid: number; socket: string}>> {
	if (!Bun.which('lsof')) return [];
	const listing = await runProcess('lsof', ['-U', '-F', 'pcn']);
	const found: Array<{pid: number; socket: string}> = [];
	let pid = 0;
	let command = '';
	const output = 'stdout' in listing ? listing.stdout : '';
	for (const line of output.split('\n')) {
		const field = line.slice(1);
		if (line.startsWith('p')) pid = Number(field);
		else if (line.startsWith('c')) command = field;
		else if (
			line.startsWith('n') &&
			command.startsWith('herdr-co') &&
			field.startsWith('/')
		) {
			found.push({pid, socket: field});
		}
	}

	return found;
}

async function sockets(files: string[]): Promise<string[]> {
	const found = await Promise.all(
		files.map(async file => {
			try {
				const stats = await stat(file);
				return stats.isSocket();
			} catch {
				return false;
			}
		}),
	);
	return files.filter((_file, index) => found[index]);
}
