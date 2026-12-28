// Reading a space's agent against a real tmux server. The servers run on their
// own sockets in a short temp directory, never the user's servers, and are
// killed through those sockets only.
import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {expect, beforeEach} from 'bun:test';
import {fileTeardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {
	syncTmuxRunnerOn,
	tmuxStdoutOn,
	tmuxTest,
} from '../test/helpers/tmux-test.ts';
import {READ_WINDOW, tmuxRuntime} from './tmux-runtime.ts';
import {idowIdentities, spacesNamedBy} from '../test/helpers/state.ts';
import {REAL_TMUX_TIMEOUT_MS, until} from '../test/helpers/wait.ts';

const cleanup = fileTeardown();
const dir = tempDir('pw-', cleanup);
const inner = `${dir}/i`;
const viewer = `${dir}/o`;
const onInner = syncTmuxRunnerOn(inner);
const onViewer = syncTmuxRunnerOn(viewer);
const killServers = () => {
	onInner(['kill-server']);
	onViewer(['kill-server']);
};

cleanup(killServers);
const runtime = tmuxRuntime({
	spaces: spacesNamedBy(idowIdentities('itest', () => ['KEY-1'])),
	runners: {inner: onInner, outer: onViewer},
	place: OUTSIDE_TMUX,
	status: readStatus(),
	sleep: delay,
});
const space = {repo: 'itest', key: 'KEY-1'};
const AGENT = 'agent-itest-KEY-1';
const innerStdout = tmuxStdoutOn(inner);
const sizeOf = () =>
	innerStdout(
		'display-message',
		'-p',
		'-t',
		`=${AGENT}:`,
		'#{window_width}x#{window_height}',
	);

// Redraws its terminal's size the way an agent redraws its dialog.
const SHOW_SIZE = String.raw`while :; do printf '\033[H\033[2J%s\n' "$(stty size)"; sleep 0.05; done`;

beforeEach(() => {
	killServers();
	onInner(['-f', '/dev/null', 'new-session', '-d', '-s', AGENT, SHOW_SIZE]);
});

tmuxTest(
	'a window no client shows grows before it is read, then follows the next client',
	async () => {
		expect(sizeOf()).toBe('80x24');
		const screen = await runtime.capture(space, 60);
		expect(sizeOf()).toBe(`${READ_WINDOW.columns}x${READ_WINDOW.rows}`);
		expect(screen.kind === 'screen' ? screen.text : '').toMatch(
			new RegExp(`^${READ_WINDOW.rows} ${READ_WINDOW.columns}$`, 'm'),
		);

		onViewer([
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
	onViewer([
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
	await runtime.capture(space, 60);
	expect(sizeOf()).toBe('61x21');
});
