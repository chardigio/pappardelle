import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {
	FAKE_CLI_PATH,
	FAKE_SHA,
	FAST,
	REFUSAL,
	fakeTuiTmux,
	restarted,
	tuiStateRoot,
} from '../test/helpers/fake-tui-tmux.ts';
import {idowIdentities, spacesNamedBy} from '../test/helpers/state.ts';
import {restartLockPath} from './tui-marker.ts';
import {tmuxViewer, type PaneLayout} from './tmux.ts';
import {tmuxLayoutSession} from './tmux-host.ts';
import {
	installedLaunchCommand,
	listRunningTuis,
	paneRespawned,
	restartAndVerifyTui,
	restartOwnTui,
	restartTuis,
	tuiLaunchCommand,
} from './tui-sessions.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcessSync} from './subprocess.ts';

const COMMAND =
	"'/node' '--no-env-file' '--config=/dev/null' '/build/dist/cli.js'";

async function setup(
	sessions: string[],
	behavior: Parameters<typeof fakeTuiTmux>[0]['behavior'] = {},
	tuiPane: Record<string, string> = {},
) {
	const {repoStateRoot: root, tuiMarker} = await tuiStateRoot(
		sessions.map(name => name.replace(/^pappardelle-/, '')),
	);
	const printed: string[] = [];
	const {tmux, calls} = fakeTuiTmux({
		tuiMarker,
		sessions,
		behavior,
		tuiPane,
	});
	return {
		root,
		calls,
		printed,
		deps: {
			tmux,
			repoStateRoot: root,
			tuiMarker,
			timing: FAST,
			print(line: string) {
				printed.push(line);
			},
		},
	};
}

const app = {session: 'pappardelle-app', repo: 'app'};

test('only pappardelle sessions of a known repo count as TUIs', async () => {
	const {tuiMarker} = await tuiStateRoot(['app', 'web']);
	const {tmux} = fakeTuiTmux({
		tuiMarker,
		sessions: [
			'pappardelle-app',
			'pappardelle-decoy',
			'claude-app-STA-1',
			'pappardelle-web',
		],
	});

	expect(listRunningTuis(tmux, ['app', 'web'])).toStrictEqual([
		{session: 'pappardelle-app', repo: 'app'},
		{session: 'pappardelle-web', repo: 'web'},
	]);
});

test('a dotted repo name matches with or without tmux rewriting the dot', async () => {
	const {tuiMarker} = await tuiStateRoot(['my.repo', 'next.js']);
	const {tmux} = fakeTuiTmux({
		tuiMarker,
		sessions: ['pappardelle-my_repo', 'pappardelle-next.js'],
	});

	expect(listRunningTuis(tmux, ['my.repo', 'next.js'])).toStrictEqual([
		{session: 'pappardelle-my_repo', repo: 'my.repo'},
		{session: 'pappardelle-next.js', repo: 'next.js'},
	]);
});

test('when two repos could own a session, the one named exactly like it does', async () => {
	for (const repos of [
		['my.app', 'my_app'],
		['my_app', 'my.app'],
	]) {
		const {tuiMarker} = await tuiStateRoot(repos);
		const {tmux} = fakeTuiTmux({
			tuiMarker,
			sessions: ['pappardelle-my_app'],
		});
		// Neither order may change the answer.
		expect(listRunningTuis(tmux, repos)).toStrictEqual([
			{session: 'pappardelle-my_app', repo: 'my_app'},
		]);
	}
});

test("a restart closes the viewers and reruns the command in the TUI's own pane", async () => {
	const h = await setup(['pappardelle-web', 'pappardelle-app']);

	expect(
		await restartAndVerifyTui(app, COMMAND, FAKE_CLI_PATH, h.deps),
	).toStrictEqual({kind: 'restarted'});

	expect(h.calls.filter(args => args[0] !== 'display-message')).toStrictEqual([
		['list-panes', '-t', '=pappardelle-app:^', '-F', '#{pane_id}'],
		[
			'kill-pane',
			'-a',
			'-t',
			'%1',
			';',
			'respawn-pane',
			'-k',
			'-t',
			'%1',
			'-c',
			'#{session_path}',
			COMMAND,
		],
	]);
	expect(h.printed.at(-1)).toBe(
		`pappardelle-app is running ${FAKE_CLI_PATH} (${FAKE_SHA})`,
	);
	expect(fs.existsSync(restartLockPath(h.root, 'app'))).toBe(false);
});

test("a refused restart reports tmux's own error", async () => {
	const h = await setup(['pappardelle-app'], {'pappardelle-app': 'refused'});

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: `Couldn't restart pappardelle-app: ${REFUSAL}`,
	});
	expect(fs.existsSync(restartLockPath(h.root, 'app'))).toBe(false);
});

test('a TUI that comes up on another cli.js fails, naming both', async () => {
	const h = await setup(['pappardelle-app'], {
		'pappardelle-app': {cliPath: '/old/dist/cli.js'},
	});

	expect(
		await restartAndVerifyTui(app, COMMAND, FAKE_CLI_PATH, h.deps),
	).toStrictEqual({
		kind: 'failed',
		reason: `pappardelle-app is running /old/dist/cli.js, not ${FAKE_CLI_PATH}`,
	});
});

test('with no expected cli.js, whichever build comes up is reported', async () => {
	const h = await setup(['pappardelle-app'], {
		'pappardelle-app': {cliPath: '/old/dist/cli.js'},
	});

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'restarted',
	});
	expect(h.printed.at(-1)!.includes('is running /old/dist/cli.js')).toBe(true);
});

test('a TUI that exits during startup fails without waiting out the timeout', async () => {
	const h = await setup(['pappardelle-app'], {'pappardelle-app': 'exits'});
	h.deps.timing = {...FAST, readyTimeoutMs: 60_000};

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: expect.stringContaining('pappardelle-app exited during startup'),
	});
});

test('a TUI that never reports ready times out', async () => {
	const h = await setup(['pappardelle-app'], {'pappardelle-app': 'silent'});

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: expect.stringContaining('pappardelle-app did not report ready'),
	});
});

test('a marker left by the previous TUI does not count as ready', async () => {
	const h = await setup(['pappardelle-app'], {'pappardelle-app': 'silent'});
	await h.deps.tuiMarker('app').write({
		pid: 1,
		cliPath: FAKE_CLI_PATH,
		sha: FAKE_SHA,
		paneId: '%0',
		startedAt: Date.now() - 1000,
		backendEnv: null,
	});

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: expect.stringContaining('pappardelle-app did not report ready'),
	});
});

test("a marker written from another pane does not count as this TUI's", async () => {
	const h = await setup(['pappardelle-app'], {'pappardelle-app': 'silent'});
	setTimeout(() => {
		void h.deps.tuiMarker('app').write({
			pid: 1,
			cliPath: FAKE_CLI_PATH,
			sha: FAKE_SHA,
			paneId: '%7',
			startedAt: Date.now(),
			backendEnv: null,
		});
	}, 30);

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: expect.stringContaining('pappardelle-app did not report ready'),
	});
});

test('a TUI whose panes were rearranged is restarted in the pane its marker names', async () => {
	const h = await setup(['pappardelle-app'], {}, {'pappardelle-app': '%5'});
	await h.deps.tuiMarker('app').write({
		pid: 1,
		cliPath: FAKE_CLI_PATH,
		sha: FAKE_SHA,
		paneId: '%5',
		startedAt: Date.now() - 1000,
		backendEnv: null,
	});

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'restarted',
	});
	expect(
		h.calls.filter(args => args[0] === 'kill-pane').map(args => args[3]),
	).toStrictEqual(['%5']);
});

test('a marker naming a pane that left the window falls back to the first pane', async () => {
	const h = await setup(['pappardelle-app']);
	await h.deps.tuiMarker('app').write({
		pid: 1,
		cliPath: FAKE_CLI_PATH,
		sha: FAKE_SHA,
		paneId: '%44',
		startedAt: Date.now() - 1000,
		backendEnv: null,
	});

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'restarted',
	});
	expect(
		h.calls.filter(args => args[0] === 'kill-pane').map(args => args[3]),
	).toStrictEqual(['%0']);
});

test('a state dir the lock cannot be created in fails at once with the reason', async () => {
	const h = await setup(['pappardelle-app']);
	fs.rmSync(path.join(h.root, 'app'), {recursive: true});
	fs.writeFileSync(path.join(h.root, 'app'), 'not a directory');
	h.deps.timing = {...FAST, lockTimeoutMs: 60_000};

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: expect.stringMatching(
			/^Couldn't restart pappardelle-app: E(EXIST|NOTDIR)/,
		),
	});
	expect(restarted(h.calls, ['pappardelle-app'])).toStrictEqual([]);
});

test('a second restart waits for the first instead of overlapping it', async () => {
	const h = await setup(['pappardelle-app']);
	// The release below can run late when the suite is busy.
	h.deps.timing = {...FAST, lockTimeoutMs: 60_000};
	fs.writeFileSync(restartLockPath(h.root, 'app'), `${process.pid}\n`);
	setTimeout(() => {
		expect(restarted(h.calls, ['pappardelle-app'])).toStrictEqual([]);
		fs.unlinkSync(restartLockPath(h.root, 'app'));
	}, 60);

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'restarted',
	});
	expect(restarted(h.calls, ['pappardelle-app'])).toStrictEqual([
		'pappardelle-app',
	]);
});

test('a restart that stays locked gives up and leaves the TUI alone', async () => {
	const h = await setup(['pappardelle-app']);
	fs.writeFileSync(restartLockPath(h.root, 'app'), `${process.pid}\n`);

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'failed',
		reason: expect.stringContaining(`another restart (pid ${process.pid})`),
	});
	expect(restarted(h.calls, ['pappardelle-app'])).toStrictEqual([]);
});

test('a lock left by a dead process is taken over', async () => {
	const h = await setup(['pappardelle-app']);
	// Pids are capped far below this on every supported platform.
	fs.writeFileSync(restartLockPath(h.root, 'app'), '2147483646\n');

	expect(await restartAndVerifyTui(app, COMMAND, null, h.deps)).toStrictEqual({
		kind: 'restarted',
	});
});

test('several TUIs restart one at a time, the current session last', async () => {
	const sessions = ['pappardelle-app', 'pappardelle-web', 'pappardelle-api'];
	const h = await setup(sessions, {'pappardelle-web': 'refused'});

	const failed = await restartTuis(
		sessions.map(session => ({
			session,
			repo: session.replace('pappardelle-', ''),
		})),
		COMMAND,
		{...h.deps, currentSession: async () => 'pappardelle-app'},
	);

	expect(failed).toStrictEqual(['pappardelle-web']);
	expect(restarted(h.calls, sessions)).toStrictEqual([
		'pappardelle-web',
		'pappardelle-api',
		'pappardelle-app',
	]);
});

// ============================================================================
// The TUI restarting itself (U)
// ============================================================================

async function ownHarness(
	options: {
		current?: string | null;
		behavior?: Parameters<typeof fakeTuiTmux>[0]['behavior'];
		gonePane?: string;
		splitPanes?: string[];
	} = {},
) {
	const h = await setup(['pappardelle-app'], options.behavior, {
		'pappardelle-app': '%3',
	});
	// Key waits and session kills, in the order they happened.
	const events: string[] = [];
	const layoutCalls: string[][] = [];
	return {
		...h,
		events,
		layoutCalls,
		deps: {
			...h.deps,
			layoutTmux(args: readonly string[]) {
				layoutCalls.push([...args]);
				return {
					status: args.includes(options.gonePane ?? '') ? 1 : 0,
					stdout: '',
				};
			},
			splitPanes: () => options.splitPanes ?? [],
			parkingSession: 'pappardelle_parked-1',
			currentSession: () =>
				options.current === undefined ? 'pappardelle-app' : options.current,
			killSession(name: string) {
				events.push(`kill ${name}`);
			},
			waitForKey() {
				events.push('wait for key');
			},
			async sleep() {},
		},
	};
}

// Quitting closes the frames parked for later spaces first.
const PARKING_CLOSED = ['kill-session', '-t', '=pappardelle_parked-1:'];

// Left set, the window's options keep the sous-chef key acting in the shell
// the user is returned to.
const SOUS_CHEF_CLEARED = [
	'set-option',
	'-w',
	'-u',
	'-t',
	'%3',
	'@pappardelle-sous-chef-key',
	';',
	'set-option',
	'-w',
	'-u',
	'-t',
	'%3',
	'@pappardelle-sous-chef',
];

// Left set, the rail's passthrough and focus hooks outlive the TUI in the
// user's own pane.
const RAIL_CLEARED = [
	['set-option', '-p', '-u', '-t', '%3', 'allow-passthrough'],
	[
		'set-hook',
		'-u',
		'-t',
		'%3',
		'client-focus-in[7501003]',
		';',
		'set-hook',
		'-u',
		'-t',
		'%3',
		'client-focus-out[7501003]',
		';',
		'set-hook',
		'-u',
		'-t',
		'%3',
		'client-session-changed[7501003]',
	],
];

const layout = {
	listPaneId: '%3',
	agentViewerPaneId: '%4',
	companionViewerPaneId: '%5',
};

const own = {
	repoName: 'app',
	paneId: '%3',
	command: COMMAND,
	paneLayout: layout,
};

/** Quit (q) through the rail's tmux session laid out as `viewers`. */
async function quit(
	deps: Awaited<ReturnType<typeof ownHarness>>['deps'],
	viewers: PaneLayout = layout,
) {
	await tmuxLayoutSession(viewers, {
		viewer: tmuxViewer(spacesNamedBy(idowIdentities('app', () => []))),
		repo: 'app',
		closeLayout: deps,
		relaunch: deps,
		railPid: () => undefined,
		socket: null,
	}).close();
}

test('U reruns its own pane and leaves the lock for the next restart to clear', async () => {
	const h = await ownHarness();

	await restartOwnTui(own, h.deps);

	expect(h.calls).toStrictEqual([
		[
			'kill-pane',
			'-a',
			'-t',
			'%3',
			';',
			'respawn-pane',
			'-k',
			'-t',
			'%3',
			'-c',
			'#{session_path}',
			COMMAND,
		],
	]);
	expect(h.events).toStrictEqual([]);
	expect(fs.existsSync(restartLockPath(h.root, 'app'))).toBe(true);
});

test('U shows why tmux refused, waits for a key, then closes the TUI-less session', async () => {
	const h = await ownHarness({behavior: {'pappardelle-app': 'refused'}});

	await restartOwnTui(own, h.deps);

	expect(h.printed.at(-1)!.startsWith(`Couldn't restart: ${REFUSAL}.`)).toBe(
		true,
	);
	expect(h.events).toStrictEqual(['wait for key', 'kill pappardelle-app']);
	expect(fs.existsSync(restartLockPath(h.root, 'app'))).toBe(false);
});

test('U that cannot create its lock reports that and restarts nothing', async () => {
	const h = await ownHarness();
	fs.rmSync(path.join(h.root, 'app'), {recursive: true});
	fs.writeFileSync(path.join(h.root, 'app'), 'not a directory');

	await restartOwnTui(own, h.deps);

	expect(h.printed.at(-1)!).toMatch(/^Couldn't restart: E(EXIST|NOTDIR)/);
	expect(h.calls).toStrictEqual([]);
	expect(h.events).toStrictEqual(['wait for key', 'kill pappardelle-app']);
});

test("U inside the user's own tmux session closes only the viewer panes and restarts nothing", async () => {
	const h = await ownHarness({current: 'work'});

	await restartOwnTui(own, h.deps);

	expect(h.events).toStrictEqual([]);
	expect(h.calls).toStrictEqual([]);
	expect(h.layoutCalls).toStrictEqual([
		['kill-pane', '-t', '%4'],
		['kill-pane', '-t', '%5'],
		SOUS_CHEF_CLEARED,
		...RAIL_CLEARED,
	]);
});

test('U without a pane layout leaves tmux alone', async () => {
	const h = await ownHarness({current: null});

	await restartOwnTui({...own, paneLayout: null}, h.deps);

	expect(h.events).toStrictEqual([]);
	expect(h.calls).toStrictEqual([]);
	expect(h.layoutCalls).toStrictEqual([]);
});

// ============================================================================
// Quitting (q)
// ============================================================================

test('q in its own session closes the whole session', async () => {
	const h = await ownHarness();

	await quit(h.deps);

	expect(h.events).toStrictEqual(['kill pappardelle-app']);
	expect(h.layoutCalls).toStrictEqual([
		PARKING_CLOSED,
		['set-option', '-t', '=pappardelle-app:', 'detach-on-destroy', 'on'],
	]);
});

// Left behind, the viewers make the rail pane narrow enough that the next
// pappardelle run in it splits the rail into a second layout.
test("q inside the user's own tmux session closes only the viewer panes", async () => {
	const h = await ownHarness({current: 'work'});

	await quit(h.deps);

	expect(h.events).toStrictEqual([]);
	expect(h.layoutCalls).toStrictEqual([
		PARKING_CLOSED,
		['kill-pane', '-t', '%4'],
		['kill-pane', '-t', '%5'],
		SOUS_CHEF_CLEARED,
		...RAIL_CLEARED,
	]);
});

test("q inside the user's own tmux session also closes the companion split panes", async () => {
	const h = await ownHarness({current: 'work', splitPanes: ['%8', '%9']});

	await quit(h.deps);

	expect(h.layoutCalls).toStrictEqual([
		PARKING_CLOSED,
		['kill-pane', '-t', '%4'],
		['kill-pane', '-t', '%5'],
		['kill-pane', '-t', '%8'],
		['kill-pane', '-t', '%9'],
		SOUS_CHEF_CLEARED,
		...RAIL_CLEARED,
	]);
});

test('q still closes the companion viewer when the agent viewer was closed by hand', async () => {
	const h = await ownHarness({current: 'work', gonePane: '%4'});

	await quit(h.deps);

	expect(h.layoutCalls.at(-4)).toStrictEqual(['kill-pane', '-t', '%5']);
});

test('q in a vertical layout closes its one viewer pane', async () => {
	const h = await ownHarness({current: 'work'});

	await quit(h.deps, {...layout, companionViewerPaneId: ''});

	expect(h.layoutCalls).toStrictEqual([
		PARKING_CLOSED,
		['kill-pane', '-t', '%4'],
		SOUS_CHEF_CLEARED,
		...RAIL_CLEARED,
	]);
});

// ============================================================================
// Launch commands
// ============================================================================

test('after an install, restarts go through the shim when there is one', async () => {
	const options = {
		execPath: '/bun',
		cliPath: '/work/pappardelle/source/cli.tsx',
		home: '/home/me',
	};

	expect(
		await installedLaunchCommand({...options, exists: async () => true}),
	).toBe("'/home/me/.local/bin/pappardelle'");
	expect(
		await installedLaunchCommand({...options, exists: async () => false}),
	).toBe(
		"'/bun' '--no-env-file' '--config=/dev/null' '/work/pappardelle/source/cli.tsx'",
	);
});

test('a source run keeps its own Bun and entry file', async () => {
	expect(
		await tuiLaunchCommand({
			execPath: '/old/bun',
			cliPath: '/work/pappardelle/source/cli.tsx',
			args: ['--foo'],
			home: '/home/me',
			exists: async () => true,
		}),
	).toBe(
		"'/old/bun' '--no-env-file' '--config=/dev/null' '/work/pappardelle/source/cli.tsx' --foo",
	);
});

test('the release runs its executable itself when the shim is missing', async () => {
	const release = '/home/me/.pappardelle/repo/dist/pappardelle';
	expect(
		await tuiLaunchCommand({
			execPath: release,
			cliPath: release,
			args: [],
			home: '/home/me',
			exists: async () => false,
		}),
	).toBe(`'${release}'`);
});

test('a standalone restart invokes the executable once and installed releases use the shim', async () => {
	const binary = '/work/pappardelle/dist/pappardelle';
	expect(
		await tuiLaunchCommand({
			execPath: binary,
			cliPath: binary,
			args: ['--no-layout'],
			home: '/home/me',
			exists: async () => false,
		}),
	).toBe("'/work/pappardelle/dist/pappardelle' --no-layout");
	const installed = '/home/me/.pappardelle/repo/dist/pappardelle';
	expect(
		await tuiLaunchCommand({
			execPath: installed,
			cliPath: installed,
			args: [],
			home: '/home/me',
			exists: async () => true,
		}),
	).toBe("'/home/me/.local/bin/pappardelle'");
	const snapshot = '/home/me/.pappardelle/local/dist/pappardelle';
	expect(
		await tuiLaunchCommand({
			execPath: snapshot,
			cliPath: snapshot,
			args: [],
			home: '/home/me',
			exists: async () => true,
		}),
	).toBe("'/home/me/.local/bin/pappardelle'");
});

// ============================================================================
// A signal after the pane was respawned (pappardelle restart)
// ============================================================================

tmuxTest(
	'a pane counts as respawned only while another process runs in it',
	() => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-respawn-'));
		const tmux = (args: readonly string[]) =>
			tmuxResult(
				runProcessSync(
					'tmux',
					['-S', path.join(dir, 'outer'), '-f', '/dev/null', ...args],
					{env: {...process.env, TMUX: ''}, timeoutMs: 5000},
				),
			);

		teardown(() => {
			tmux(['kill-server']);
			fs.rmSync(dir, {recursive: true, force: true});
		});
		tmux(['new-session', '-d', '-s', 'fixture', 'sleep 60']);
		const read = (format: string) => {
			const args = ['display-message', '-p', '-t', '=fixture:', format];
			return tmuxStdout(args, tmux(args)).trim();
		};
		const paneId = read('#{pane_id}');
		const startedPid = read('#{pane_pid}');

		expect(paneRespawned(paneId, startedPid, tmux)).toBe(false);

		tmux(['respawn-pane', '-k', '-t', paneId, 'sleep 60']);
		expect(paneRespawned(paneId, startedPid, tmux)).toBe(true);

		tmux(['kill-session', '-t', '=fixture']);
		expect(paneRespawned(paneId, startedPid, tmux)).toBe(false);
	},
);
