// Loaded first into every test file (bunfig.toml, preload), before any module
// under source/ fixes a path from homedir() or starts tmux. A test file run
// by `bun test` without scripts/unit-tests.ts would write to the real
// ~/.pappardelle and could reach the live tmux server every agent runs in.
import os from 'node:os';
import path from 'node:path';
import {herdrHostEnv, isHostPappardelleEnv, rexHostEnv} from './env.ts';
import {tmuxGuardProblems} from './tmux-guard-check.ts';
import {
	HC_GUARDED_BINARIES,
	TEST_CODEX_STANDIN,
	TEST_HC_GUARD,
	TEST_HOME,
	TEST_REX_GUARD,
	TEST_TMPDIR,
	TEST_TMUX_REFUSALS,
	TEST_TMUX_TMPDIR,
} from './test-run-env.ts';

const {env} = process;
const repoRoot = path.resolve(import.meta.dir, '../..');
const problems = [
	env[TEST_HOME] === undefined && 'no throwaway HOME was set up',
	os.homedir() !== env[TEST_HOME] && `HOME is ${os.homedir()}`,
	// The test tmux guard refuses the user's own servers for
	// whatever a test starts, not only for the test's own code.
	...tmuxGuardProblems(env),
	Bun.which('tmux') !== null &&
		path.dirname(env[TEST_TMUX_REFUSALS] ?? '') !== env['TMUX_TMPDIR'] &&
		'the test tmux guard logs refusals outside this run',
	(env['TMUX_TMPDIR'] === undefined ||
		env['TMUX_TMPDIR'] !== env[TEST_TMUX_TMPDIR]) &&
		`TMUX_TMPDIR is ${env['TMUX_TMPDIR'] ?? 'unset'}`,
	(env['TMPDIR'] === undefined || env['TMPDIR'] !== env[TEST_TMPDIR]) &&
		`TMPDIR is ${env['TMPDIR'] ?? 'unset'}`,
	process.cwd() !== repoRoot && `the working directory is ${process.cwd()}`,
	...Object.keys(env)
		.filter(name => isHostPappardelleEnv(name))
		.map(name => `${name} is set`),
	...herdrHostEnv
		.filter(name => env[name] !== undefined)
		.map(name => `${name} is set`),
	...rexHostEnv
		.filter(name => env[name] !== undefined)
		.map(name => `${name} is set`),
	// The hc guard keeps hc, herdr and herdr-app off the user's own core,
	// session and window, and off cores that would outlive the run.
	...HC_GUARDED_BINARIES.filter(
		name =>
			Bun.which(name) !== path.join(env[TEST_HC_GUARD] ?? '', 'bin', name),
	).map(name => `${name} on PATH is not the test hc guard`),
	// The rex guard keeps rex off the user's own Rex server.
	Bun.which('rex') !== path.join(env[TEST_REX_GUARD] ?? '', 'bin', 'rex') &&
		'rex on PATH is not the test rex guard',
	Bun.which('codex') !==
		path.join(env[TEST_CODEX_STANDIN] ?? '', 'bin', 'codex') &&
		'codex on PATH is not the test codex stand-in',
].filter(problem => typeof problem === 'string');

if (problems.length > 0) {
	// A preload that throws stops every test file before its imports run.
	// Bun repeats the refusal for every file; without a stack it is one line
	// each rather than a source excerpt.
	Error.stackTraceLimit = 0;
	throw new Error(
		`Refusing to run tests outside the environment scripts/unit-tests.ts sets up (${problems.join('; ')}). Run them with bun run test:unit.`,
	);
}
