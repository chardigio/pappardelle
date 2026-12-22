import {spawnSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {sessionNamesFor} from './space-identity.ts';
import {expect, beforeAll, afterAll} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {ensureCompanionSession} from './tmux.ts';
import {companionStartPolicy} from '../test/helpers/tmux-attach.ts';
import {
	testTmuxState,
	TEST_REPO,
	type TestTmuxState,
} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {killProcessesNaming, stopPids} from '../test/helpers/processes.ts';

const stateTeardowns: Array<() => unknown> = [];
let state: TestTmuxState;
beforeAll(async () => {
	state = await testTmuxState({
		cleanup: fn => stateTeardowns.push(fn),
		repo: TEST_REPO,
		spaces: ['KEEP-1', 'KEEP-2', 'HASH-1', 'EMPTY-1', 'EMPTY-2'],
	});
});
afterAll(async () => {
	for (const step of stateTeardowns.reverse()) await step();
});

/**
 * A private inner server for one test: HOME (whose .tmux.conf the server
 * loads) and PAPPARDELLE_TMUX_SOCKET point into a temp dir.
 */
function privateInnerServer(tmuxConf = '') {
	const root = tempDir('inner-options-');
	const socket = path.join(root, 's');
	writeFileSync(path.join(root, '.tmux.conf'), tmuxConf);
	const saved = {
		HOME: process.env['HOME'],
		XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
		PAPPARDELLE_TMUX_SOCKET: process.env['PAPPARDELLE_TMUX_SOCKET'],
	};
	process.env['HOME'] = root;
	delete process.env['XDG_CONFIG_HOME'];
	process.env['PAPPARDELLE_TMUX_SOCKET'] = socket;
	teardown(async () => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}

		// Each pane's first process is a companion's graphics proxy, which logs
		// the hangup it passes on under this HOME.
		const proxies = spawnSync(
			'tmux',
			['-S', socket, 'list-panes', '-a', '-F', '#{pane_pid}'],
			{encoding: 'utf8'},
		)
			.stdout.split('\n')
			.map(Number)
			.filter(pid => pid > 0);
		spawnSync('tmux', ['-S', socket, 'kill-server']);
		// The companions' resume monitors run Bun with this HOME, and one still
		// starting would make HOME/.bun after the directory is removed.
		killProcessesNaming(socket);
		await stopPids(proxies);
	});
	const tmux = (...args: string[]) =>
		spawnSync('tmux', ['-S', socket, ...args], {encoding: 'utf8'});
	return {root, tmux};
}

tmuxTest(
	'space sessions survive a tmux.conf that destroys unattached sessions and exits the unattached server',
	async () => {
		const {root, tmux} = privateInnerServer(
			'set -g destroy-unattached on\nset -g exit-unattached on\n',
		);

		expect(
			await ensureCompanionSession(
				state.spaces,
				'KEEP-1',
				companionStartPolicy(state.spaces, 'KEEP-1', {
					worktreePath: root,
					command: '',
				}),
			),
		).toEqual({kind: 'started'});
		expect(
			await ensureCompanionSession(
				state.spaces,
				'KEEP-2',
				companionStartPolicy(state.spaces, 'KEEP-2', {
					worktreePath: root,
					command: '',
				}),
			),
		).toEqual({kind: 'started'});

		const sessions = tmux('list-sessions', '-F', '#{session_name}');
		expect(sessions.stdout.trim().split('\n').sort()).toStrictEqual([
			sessionNamesFor('KEEP-1', TEST_REPO).companion,
			sessionNamesFor('KEEP-2', TEST_REPO).companion,
		]);
	},
);

tmuxTest(
	'a space whose worktree path reads as a tmux format starts in that worktree',
	async () => {
		const {root, tmux} = privateInnerServer();
		const worktree = path.join(root, 'pasta#S');
		mkdirSync(worktree);

		expect(
			await ensureCompanionSession(
				state.spaces,
				'HASH-1',
				companionStartPolicy(state.spaces, 'HASH-1', {
					worktreePath: worktree,
					command: '',
				}),
			),
		).toEqual({kind: 'started'});

		const shown = tmux(
			'display-message',
			'-p',
			'-t',
			`=${sessionNamesFor('HASH-1', TEST_REPO).companion}:`,
			'#{session_path}',
		);
		expect(shown.stdout.trim()).toBe(worktree);
	},
);

// A space started while the server exits over the last one closing would fail
// with "server exited unexpectedly".
tmuxTest(
	'the inner server outlives its last session, and the next space starts on it',
	async () => {
		const {root, tmux} = privateInnerServer();
		expect(
			await ensureCompanionSession(
				state.spaces,
				'EMPTY-1',
				companionStartPolicy(state.spaces, 'EMPTY-1', {
					worktreePath: root,
					command: '',
				}),
			),
		).toEqual({kind: 'started'});
		const pid = tmux('display-message', '-p', '#{pid}').stdout.trim();

		const killed = tmux(
			'kill-session',
			'-t',
			`=${sessionNamesFor('EMPTY-1', TEST_REPO).companion}:`,
		);
		expect(killed.status, killed.stderr).toBe(0);

		const listed = tmux('list-sessions');
		expect(listed.status, listed.stderr).toBe(0);
		expect(listed.stdout).toBe('');
		expect(
			await ensureCompanionSession(
				state.spaces,
				'EMPTY-2',
				companionStartPolicy(state.spaces, 'EMPTY-2', {
					worktreePath: root,
					command: '',
				}),
			),
		).toEqual({kind: 'started'});
		expect(tmux('display-message', '-p', '#{pid}').stdout.trim()).toBe(pid);
	},
);
