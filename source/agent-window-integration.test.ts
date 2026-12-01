// Reading a space's agent against a real tmux server. The servers run on their
// own sockets in a short temp directory, never the user's servers, and are
// killed through those sockets only.
import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {expect, afterAll, beforeEach} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {captureAgentScreen} from './agent-state.ts';
import {READ_WINDOW, tmuxRuntime} from './tmux-runtime.ts';
import {idowIdentities} from '../test/helpers/state.ts';
import {REAL_TMUX_TIMEOUT_MS, until} from '../test/helpers/wait.ts';
import type {OuterTmuxRunner} from './tmux.ts';

const dir = realpathSync(mkdtempSync(`${tmpdir()}/pw-`));
const inner = `${dir}/i`;
const viewer = `${dir}/o`;
const env = {...process.env};

const on =
	(socket: string): OuterTmuxRunner =>
	args => {
		const r = spawnSync('tmux', ['-S', socket, ...args], {
			encoding: 'utf8',
			env,
			timeout: 5000,
		});
		return {
			error: r.error,
			status: r.status,
			stdout: r.stdout,
			stderr: r.stderr,
		};
	};

const runner = on(inner);
const runtime = tmuxRuntime({
	identities: idowIdentities('itest', () => ['KEY-1']),
	runners: {inner: runner, outer: on(viewer)},
	place: OUTSIDE_TMUX,
	status: readStatus(),
	sleep: delay,
});
const space = {repo: 'itest', key: 'KEY-1'};
const AGENT = 'agent-itest-KEY-1';
const sizeOf = () =>
	runner([
		'display-message',
		'-p',
		'-t',
		`=${AGENT}:`,
		'#{window_width}x#{window_height}',
	]).stdout.trim();

// Redraws its terminal's size the way an agent redraws its dialog.
const SHOW_SIZE = String.raw`while :; do printf '\033[H\033[2J%s\n' "$(stty size)"; sleep 0.05; done`;

afterAll(() => {
	runner(['kill-server']);
	on(viewer)(['kill-server']);
	rmSync(dir, {recursive: true, force: true});
});

beforeEach(() => {
	runner(['kill-server']);
	on(viewer)(['kill-server']);
	runner(['-f', '/dev/null', 'new-session', '-d', '-s', AGENT, SHOW_SIZE]);
});

tmuxTest(
	'a window no client shows grows before it is read, then follows the next client',
	async () => {
		expect(sizeOf()).toBe('80x24');
		const screen = await captureAgentScreen(space, 60, runtime);
		expect(sizeOf()).toBe(`${READ_WINDOW.columns}x${READ_WINDOW.rows}`);
		expect(screen ?? '').toMatch(
			new RegExp(`^${READ_WINDOW.rows} ${READ_WINDOW.columns}$`, 'm'),
		);

		on(viewer)([
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-x',
			'70',
			'-y',
			'20',
			`env -u TMUX tmux -S ${inner} attach -t '=${AGENT}'`,
		]);
		// The viewer's status line takes a row of its 20.
		await until(() => sizeOf() === '70x19', {
			frame: sizeOf,
			timeoutMs: REAL_TMUX_TIMEOUT_MS,
		});
	},
);

tmuxTest('a window a client shows keeps its size', async () => {
	on(viewer)([
		'-f',
		'/dev/null',
		'new-session',
		'-d',
		'-x',
		'61',
		'-y',
		'22',
		`env -u TMUX tmux -S ${inner} attach -t '=${AGENT}'`,
	]);
	await until(() => sizeOf() === '61x21', {
		frame: sizeOf,
		timeoutMs: REAL_TMUX_TIMEOUT_MS,
	});
	await captureAgentScreen(space, 60, runtime);
	expect(sizeOf()).toBe('61x21');
});
