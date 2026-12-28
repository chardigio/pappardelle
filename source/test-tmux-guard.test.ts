import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {
	killProcessesNaming,
	processesNaming,
} from '../test/helpers/processes.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {until} from '../test/helpers/wait.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxOn} from '../test/helpers/tmux-test.ts';
import {
	TEST_TMUX_GUARD,
	TEST_TMUX_REFUSALS,
} from '../test/helpers/test-run-env.ts';

const guardScript = path.resolve('test/helpers/tmux-guard.sh');
const setupScript = path.resolve('test/helpers/tmux-guard-env.sh');
const uid = process.getuid!();
// Where tmux puts named sockets when TMUX_TMPDIR is unset. Safe to name as
// the live directory here: the tmux these tests run is a fake.
const tmpLiveDir = `${fs.realpathSync('/tmp')}/tmux-${uid}`;

type Run = {
	status: number | null;
	stderr: string;
	argv?: string[];
	refusals: string;
};

/**
 * Runs the guard the way a test run's wrapper does, in front of a fake tmux
 * that records its argv. `live` is the live tmux directory the wrapper
 * names: by default an existing one in the test's temp dir.
 */
function setup() {
	const root = tempDir('tmux-guard-');
	const live = path.join(root, 'live', `tmux-${uid}`);
	const priv = path.join(root, 'private');
	fs.mkdirSync(live, {recursive: true});
	fs.mkdirSync(priv);
	const argvFile = path.join(root, 'argv');
	const fake = path.join(root, 'real-tmux');
	fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\n`, {
		mode: 0o755,
	});
	const refusalsFile = path.join(root, 'refusals.log');

	const run = (
		args: string[],
		{
			env = {},
			liveDir = live,
			realTmux = fake,
		}: {env?: Record<string, string>; liveDir?: string; realTmux?: string} = {},
	): Run => {
		fs.rmSync(argvFile, {force: true});
		fs.rmSync(refusalsFile, {force: true});
		const liveDirsFile = path.join(root, 'live-dirs');
		fs.writeFileSync(liveDirsFile, `${liveDir}\n`);
		const wrapper = path.join(root, 'tmux');
		fs.writeFileSync(
			wrapper,
			[
				'#!/bin/sh',
				realTmux && `guard_real_tmux='${realTmux}'`,
				liveDir && `guard_live_dirs='${liveDirsFile}'`,
				`guard_shared_log='${path.join(root, 'shared.log')}'`,
				`. '${guardScript}'`,
				'',
			].join('\n'),
			{mode: 0o755},
		);
		const result = spawnSync(wrapper, args, {
			cwd: root,
			encoding: 'utf8',
			env: {
				PATH: process.env['PATH'],
				[TEST_TMUX_REFUSALS]: refusalsFile,
				...env,
			},
		});
		return {
			status: result.status,
			stderr: result.stderr,
			argv: fs.existsSync(argvFile)
				? fs.readFileSync(argvFile, 'utf8').split('\n').slice(0, -1)
				: undefined,
			refusals: fs.existsSync(refusalsFile)
				? fs.readFileSync(refusalsFile, 'utf8')
				: '',
		};
	};

	return {root, live, priv, run};
}

function assertRefused(result: Run, socket: string, args: string[]) {
	const message = `refusing to run tmux against the live tmux directory (${socket}): tmux ${args.join(' ')}\n`;
	expect(result.status).toBe(1);
	expect(result.argv, 'the real tmux ran').toBe(undefined);
	expect(result.stderr).toBe(message);
	expect(result.refusals).toBe(message);
}

function assertPassed(result: Run, args: string[]) {
	expect(result.status, result.stderr).toBe(0);
	expect(result.argv).toStrictEqual(args);
	expect(result.refusals).toBe('');
}

test('refuses a named socket when TMUX_TMPDIR is unset', () => {
	const {run} = setup();
	const args = ['-L', 'pappardelle_inner', 'kill-server'];
	assertRefused(
		run(args, {liveDir: tmpLiveDir}),
		`${tmpLiveDir}/pappardelle_inner`,
		args,
	);
});

test('refuses a named socket when TMUX_TMPDIR was removed, as tmux falls back to /tmp', () => {
	const {root, run} = setup();
	const args = ['-L', 'pappardelle_inner', 'kill-server'];
	assertRefused(
		run(args, {
			liveDir: tmpLiveDir,
			env: {TMUX_TMPDIR: path.join(root, 'removed')},
		}),
		`${tmpLiveDir}/pappardelle_inner`,
		args,
	);
});

test('refuses -L clustered with another flag', () => {
	const {run} = setup();
	const args = ['-NLpappardelle_inner', 'kill-server'];
	assertRefused(
		run(args, {liveDir: tmpLiveDir}),
		`${tmpLiveDir}/pappardelle_inner`,
		args,
	);
});

test('refuses a bare call with neither TMUX nor TMUX_TMPDIR, which uses the default server', () => {
	const {run} = setup();
	assertRefused(
		run(['kill-server'], {liveDir: tmpLiveDir}),
		`${tmpLiveDir}/default`,
		['kill-server'],
	);
});

test('refuses -S paths into the live directory, however they are spelled', () => {
	const {root, live, priv, run} = setup();
	fs.symlinkSync(live, path.join(root, 'link'));
	const spellings = [
		path.join(live, 'pappardelle_inner'),
		path.join(root, 'link', 'pappardelle_inner'),
		`${priv}/../live/tmux-${uid}/pappardelle_inner`,
		`live/tmux-${uid}/pappardelle_inner`,
	];
	for (const socket of spellings) {
		const args = ['-S', socket, 'kill-server'];
		assertRefused(run(args, {env: {TMUX_TMPDIR: priv}}), socket, args);
	}
});

test('refuses -L names and paths that climb into the live directory', () => {
	const {root, live, priv, run} = setup();
	const climb = `../../live/tmux-${uid}/pappardelle_inner`;
	const args = ['-L', climb, 'kill-server'];
	assertRefused(
		run(args, {env: {TMUX_TMPDIR: priv}}),
		`${priv}/tmux-${uid}/${climb}`,
		args,
	);
	const doubled = `/${live}/pappardelle_inner`;
	assertRefused(
		run(['-S', doubled, 'ls'], {env: {TMUX_TMPDIR: root}}),
		doubled,
		['-S', doubled, 'ls'],
	);
});

test('the last -S wins, and -S beats -L', () => {
	const {live, priv, run} = setup();
	const socket = path.join(live, 's');
	for (const args of [
		['-S', path.join(priv, 's'), '-S', socket, 'kill-server'],
		['-L', 'x', `-S${socket}`, 'kill-server'],
	]) {
		assertRefused(run(args, {env: {TMUX_TMPDIR: priv}}), socket, args);
	}
});

test('refuses a bare call whose TMUX names a live socket', () => {
	const {live, priv, run} = setup();
	const socket = path.join(live, 'pappardelle_inner');
	assertRefused(
		run(['kill-server'], {env: {TMUX: `${socket},123,0`, TMUX_TMPDIR: priv}}),
		socket,
		['kill-server'],
	);
});

test('fails closed when the wrapper names no live directory or real tmux', () => {
	const {priv, run} = setup();
	for (const missing of [{liveDir: ''}, {realTmux: ''}]) {
		const result = run(['-L', 'x', 'ls'], {
			...missing,
			env: {TMUX_TMPDIR: priv},
		});
		expect(result.status).toBe(1);
		expect(result.argv).toBe(undefined);
		expect(result.stderr).toMatch(/^tmux guard: /);
	}
});

test('runs the real tmux with argv intact for sockets outside the live directory', () => {
	const {root, live, priv, run} = setup();
	const cases: Array<[string[], Record<string, string>]> = [
		[['-L', 'x', 'new-session', '-d'], {TMUX_TMPDIR: priv}],
		[['-S', path.join(priv, 's'), 'ls'], {}],
		[['-S', path.join(root, 'missing', 's'), 'ls'], {}],
		[['ls'], {TMUX: '', TMUX_TMPDIR: priv}],
		[
			[
				'-f',
				'/dev/null',
				'-L',
				'x',
				'new-session',
				'-d',
				'-s',
				'y',
				`cmd -S ${live}/s`,
			],
			{TMUX_TMPDIR: priv},
		],
	];
	for (const [args, env] of cases) assertPassed(run(args, {env}), args);
});

const guarded = Boolean(process.env[TEST_TMUX_REFUSALS]);

(guarded ? test : test.skip)(
	'a run started inside a test run keeps the outer wrapper',
	() => {
		const wrapper = path.join(process.env[TEST_TMUX_GUARD]!, 'bin', 'tmux');
		const before = fs.readFileSync(wrapper, 'utf8');
		const result = spawnSync(setupScript, {encoding: 'utf8'});
		expect(result.status, result.stderr).toBe(0);
		const tmuxTmpdir = /^export TMUX_TMPDIR='(.*)'$/m.exec(result.stdout)?.[1];
		teardown(() => {
			if (tmuxTmpdir) fs.rmSync(tmuxTmpdir, {recursive: true, force: true});
		});
		expect(result.stdout).toMatch(
			new RegExp(`^export PATH='${path.dirname(wrapper)}:`, 'm'),
		);
		expect(tmuxTmpdir).toBeTruthy();
		expect(tmuxTmpdir).not.toBe(process.env['TMUX_TMPDIR']);
		expect(fs.readFileSync(wrapper, 'utf8')).toBe(before);
	},
);

/** Where the live tmux directories setup has recorded are, for those that exist. */
function liveBases(): string[] {
	return fs
		.readFileSync(
			path.join(path.dirname(process.env[TEST_TMUX_GUARD]!), 'live-dirs'),
			'utf8',
		)
		.split('\n')
		.filter(Boolean)
		.map(live => path.dirname(live))
		.filter(base => fs.existsSync(base));
}

(guarded ? test : test.skip)(
	"the run's own wrapper refuses every live directory setup recorded",
	() => {
		const guardHome = process.env[TEST_TMUX_GUARD]!;
		const refusals = path.join(tempDir('tmux-guard-run-'), 'refusals.log');
		const bases = liveBases();
		expect(bases.length > 0).toBe(true);
		for (const base of bases) {
			// A named socket, since a live directory doesn't exist until its
			// first server starts.
			const result = spawnSync(
				path.join(guardHome, 'bin', 'tmux'),
				['-L', 'guard-test-no-such-server', 'ls'],
				{
					encoding: 'utf8',
					env: {
						...process.env,
						TMUX_TMPDIR: base,
						[TEST_TMUX_REFUSALS]: refusals,
					},
				},
			);
			expect(result.status, base).toBe(1);
			expect(result.stderr).toMatch(
				/^refusing to run tmux against the live tmux directory/,
			);
		}
	},
);

type SetupOptions = {script?: string; env?: Record<string, string>};

/**
 * Sets up runs under a made-up user name, which a stub `id` prints, so they
 * get a guard root of their own.
 */
function otherUser() {
	const root = tempDir('tmux-guard-user-');
	const user = path.basename(root);
	const guardRoot = `/tmp/pappardelle-test-tmux-${user}`;
	teardown(() => {
		fs.rmSync(guardRoot, {recursive: true, force: true});
	});
	const live = path.join(root, 'live');
	fs.mkdirSync(live);
	const executable = (name: string, script: string) => {
		const bin = fs.mkdtempSync(path.join(root, 'bin-'));
		fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, {
			mode: 0o755,
		});
		return bin;
	};
	// The system's own directories can hold a tmux.
	const system = executable('id', `echo '${user}'`);
	for (const tool of [
		'bash',
		'cat',
		'chmod',
		'cksum',
		'cp',
		'dirname',
		'env',
		'grep',
		'mkdir',
		'mktemp',
		'mv',
		'rm',
		'tail',
		'tr',
		'wc',
	]) {
		fs.symlinkSync(Bun.which(tool)!, path.join(system, tool));
	}

	const spawnSetup = (
		bins: string[],
		{script = setupScript, env = {}}: SetupOptions = {},
	) =>
		spawnSync(script, {
			encoding: 'utf8',
			env: {
				HOME: root,
				PATH: [...bins, system].join(':'),
				TMUX_TMPDIR: live,
				...env,
			},
		});
	const startRun = (bins: string[], options?: SetupOptions) => {
		const result = spawnSetup(bins, options);
		expect(result.status, result.stderr).toBe(0);
		const env = Object.fromEntries(
			[...result.stdout.matchAll(/^export (\w+)='(.*)'$/gm)].map(
				([, name, value]) => [name!, value!],
			),
		);
		teardown(() => {
			fs.rmSync(env['TMUX_TMPDIR']!, {recursive: true, force: true});
		});
		const wrapper = path.join(env[TEST_TMUX_GUARD]!, 'bin', 'tmux');
		return {
			env,
			tmux: (extra: Record<string, string> = {}) =>
				spawnSync(wrapper, ['ls'], {
					encoding: 'utf8',
					env: {...env, ...extra},
				}),
			tmuxWithoutRunEnv: () =>
				spawnSync(wrapper, ['ls'], {
					encoding: 'utf8',
					env: {TMUX_TMPDIR: live},
				}),
			finish: (extra: Record<string, string> = {}) =>
				spawnSync(setupScript, ['--finish', env[TEST_TMUX_REFUSALS]!], {
					encoding: 'utf8',
					env: {...env, ...extra},
				}),
		};
	};

	return {
		live,
		sharedLog: path.join(guardRoot, 'refusals.log'),
		tmux: (name: string) => executable('tmux', `echo ${name}`),
		// Finds its config through HOME, as a version manager's does.
		shim: () => executable('tmux', '[ -d "$HOME" ] && echo shim'),
		spawnSetup,
		startRun,
	};
}

test('runs with different tmuxes keep their own, and each refuses the live directory', () => {
	const user = otherUser();
	const first = user.startRun([user.tmux('first')]);
	const second = user.startRun([user.tmux('second')]);
	expect(first.tmux().stdout).toBe('first\n');
	expect(second.tmux().stdout).toBe('second\n');
	for (const run of [first, second]) {
		const refused = run.tmux({TMUX_TMPDIR: user.live});
		expect(refused.status).toBe(1);
		expect(refused.stdout).toBe('');
		expect(refused.stderr).toMatch(
			/^refusing to run tmux against the live tmux directory/,
		);
	}
});

test("setup passes over a version manager's shim, and fails when PATH has no other tmux", () => {
	const user = otherUser();
	const shim = user.shim();
	expect(user.startRun([shim, user.tmux('real')]).tmux().stdout).toBe('real\n');
	const result = user.spawnSetup([shim]);
	expect(result.status).toBe(1);
	expect(result.stdout).toBe('');
	expect(result.stderr).toContain('No tmux on PATH runs without your HOME');
});

test('runs with different versions of the guard keep their own', () => {
	const user = otherUser();
	const tmux = user.tmux('real');
	const changed = tempDir('tmux-guard-changed-');
	for (const script of [setupScript, guardScript]) {
		fs.copyFileSync(script, path.join(changed, path.basename(script)));
	}
	fs.appendFileSync(path.join(changed, path.basename(guardScript)), '# new\n');
	const run = user.startRun([tmux]);
	const other = user.startRun([tmux], {
		script: path.join(changed, path.basename(setupScript)),
	});
	expect(other.env[TEST_TMUX_GUARD]).not.toBe(run.env[TEST_TMUX_GUARD]);
});

test('a run started inside a test run whose PATH lost the guard keeps the outer one', () => {
	const user = otherUser();
	const outer = user.startRun([user.tmux('first')]);
	const nested = user.startRun([user.tmux('second')], {
		env: {
			TMUX_TMPDIR: outer.env['TMUX_TMPDIR']!,
			[TEST_TMUX_GUARD]: outer.env[TEST_TMUX_GUARD]!,
		},
	});
	expect(nested.env[TEST_TMUX_GUARD]).toBe(outer.env[TEST_TMUX_GUARD]);
});

test("finishing a run refuses with another run's guard on PATH", () => {
	const user = otherUser();
	const run = user.startRun([user.tmux('first')]);
	const other = user.startRun([user.tmux('second')]);
	const refused = run.finish({PATH: other.env['PATH']!});
	expect(refused.status).toBe(1);
	expect(refused.stderr).toContain('not the test tmux guard');
	const finished = run.finish();
	expect(finished.status, finished.stderr).toBe(0);
});

test("a refusal by a process that lost the run's environment fails the run, and an earlier run's doesn't", () => {
	const user = otherUser();
	const first = user.tmux('first');
	user.startRun([first]);
	fs.writeFileSync(user.sharedLog, 'refusal from an earlier run\n');
	const passing = user.startRun([first]).finish();
	expect(passing.status, passing.stdout).toBe(0);

	const run = user.startRun([first]);
	expect(run.tmuxWithoutRunEnv().status).toBe(1);
	const failing = run.finish();
	expect(failing.status).toBe(1);
	expect(failing.stdout).toContain(
		'refusing to run tmux against the live tmux directory',
	);
	expect(failing.stdout).not.toContain('earlier run');
});

const runScript = path.resolve('test/helpers/tmux-guard-run.sh');

function runGuarded(script: string) {
	return spawnSync(runScript, ['sh', '-c', script], {encoding: 'utf8'});
}

(guarded ? test : test.skip)(
	'a suite run under the guard fails on a refused call it swallowed',
	() => {
		const base = liveBases()[0]!;
		const result = runGuarded(
			`TMUX_TMPDIR='${base}' tmux -L guard-test-no-such-server ls; true`,
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			'refusing to run tmux against the live tmux directory',
		);
	},
);

(guarded ? test : test.skip)(
	'a suite that passed but left a tmux server running fails, and the server is stopped',
	() => {
		const name = `guard-run-leak-${process.pid}`;
		teardown(() => {
			killProcessesNaming(name);
		});
		const result = runGuarded(
			`echo "$TMUX_TMPDIR"; tmux -f /dev/null -L ${name} new-session -d 'sleep 60'`,
		);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stderr).toContain(`Stopped a tmux server left running on`);
		expect(fs.existsSync(result.stdout.trim())).toBe(false);
		expect(processesNaming(name)).toEqual([]);
	},
);

(guarded ? test : test.skip)(
	"a suite run under the guard exits with the suite's own status",
	() => {
		expect(runGuarded('exit 3').status).toBe(3);
	},
);

(guarded ? test : test.skip)(
	'finishing a run leaves alone a directory the guard did not create',
	() => {
		const outside = tempDir('finish-outside-');
		const socket = path.join(outside, 's');
		const tmux = tmuxOn(socket);
		teardown(() => {
			tmux('kill-server');
		});
		expect(tmux('new-session', '-d', 'sleep 60').status).toBe(0);
		const result = spawnSync(
			setupScript,
			['--finish', path.join(outside, 'refusals.log'), '--fail-on-leaks'],
			{encoding: 'utf8'},
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('is not in a private TMUX_TMPDIR');
		expect(tmux('has-session').status).toBe(0);
		expect(fs.existsSync(outside)).toBe(true);
	},
);

/** A directory --finish accepts: it refuses any but its own /tmp/pt-* ones. */
function finishablePrivateDir(): string {
	const priv = fs.mkdtempSync('/tmp/pt-');
	teardown(() => {
		fs.rmSync(priv, {recursive: true, force: true});
	});
	return priv;
}

(guarded ? test : test.skip)(
	'finishing a run stops a server under an extra directory and leaves the directory',
	() => {
		const extra = tempDir('finish-extra-');
		const socket = path.join(extra, 's');
		const tmux = tmuxOn(socket);
		teardown(() => {
			tmux('kill-server');
		});
		expect(tmux('new-session', '-d', 'sleep 60').status).toBe(0);
		const result = spawnSync(
			setupScript,
			[
				'--finish',
				path.join(finishablePrivateDir(), 'refusals.log'),
				'--fail-on-leaks',
				extra,
			],
			{encoding: 'utf8'},
		);
		expect(result.status).toBe(1);
		expect(result.stdout).toContain(
			`Stopped a tmux server left running on ${socket}`,
		);
		expect(tmux('has-session').status).not.toBe(0);
		expect(fs.existsSync(extra)).toBe(true);
	},
);

(guarded ? test : test.skip)(
	"finishing a run stops a live server even when the guard's tmux can't run",
	() => {
		const extra = tempDir('finish-broken-tmux-');
		const socket = path.join(extra, 's');
		const tmux = tmuxOn(socket);
		teardown(() => {
			tmux('kill-server');
		});
		expect(tmux('new-session', '-d', 'sleep 60').status).toBe(0);
		const guardHome = tempDir('finish-broken-guard-');
		fs.mkdirSync(path.join(guardHome, 'bin'));
		fs.writeFileSync(
			path.join(guardHome, 'bin', 'tmux'),
			'#!/bin/sh\nexit 1\n',
			{
				mode: 0o755,
			},
		);
		const result = spawnSync(
			setupScript,
			[
				'--finish',
				path.join(finishablePrivateDir(), 'refusals.log'),
				'--fail-on-leaks',
				extra,
			],
			{
				encoding: 'utf8',
				env: {
					...process.env,
					PATH: `${path.join(guardHome, 'bin')}:${process.env['PATH']}`,
					[TEST_TMUX_GUARD]: guardHome,
				},
			},
		);
		expect(result.stdout).toContain(
			`Stopped a tmux server left running on ${socket}`,
		);
		expect(tmux('has-session').status).not.toBe(0);
	},
);

(guarded ? test : test.skip)(
	'finishing a run sweeps nothing when the tmux on PATH is not the guard',
	() => {
		const extra = tempDir('finish-unguarded-');
		const socket = path.join(extra, 's');
		const tmux = tmuxOn(socket);
		teardown(() => {
			tmux('kill-server');
		});
		expect(tmux('new-session', '-d', 'sleep 60').status).toBe(0);
		const stubDir = tempDir('finish-stub-');
		const calls = path.join(stubDir, 'calls');
		fs.writeFileSync(
			path.join(stubDir, 'tmux'),
			`#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`,
			{mode: 0o755},
		);
		const result = spawnSync(
			setupScript,
			['--finish', path.join(finishablePrivateDir(), 'refusals.log'), extra],
			{
				encoding: 'utf8',
				env: {...process.env, PATH: `${stubDir}:${process.env['PATH']}`},
			},
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('not the test tmux guard');
		expect(fs.existsSync(calls)).toBe(false);
	},
);

(guarded ? test : test.skip)(
	'finishing a run stops what a pane left behind when its shell exits on the hangup',
	async () => {
		const priv = finishablePrivateDir();
		const left = `${6000 + (process.pid % 1000)}.5`;
		// The tmux server's own command line names the sleep too.
		const orphans = () =>
			spawnSync('pgrep', ['-fx', `sleep ${left}`], {encoding: 'utf8'})
				.stdout.split('\n')
				.filter(Boolean);
		teardown(() => {
			killProcessesNaming(`sleep ${left}`);
		});
		const start = spawnSync(
			'tmux',
			[
				'-f',
				'/dev/null',
				'-S',
				path.join(priv, 's'),
				'new-session',
				'-d',
				`nohup sleep ${left} >/dev/null 2>&1 & exec sleep 600`,
			],
			{encoding: 'utf8'},
		);
		expect(start.status, start.stderr).toBe(0);
		await until(() => orphans().length === 1, {
			what: 'the pane to start its sleep',
		});
		spawnSync(setupScript, ['--finish', path.join(priv, 'refusals.log')]);
		expect(orphans()).toEqual([]);
	},
);
