// A pane frame between two tmux servers of its own in a temp directory, never
// the user's, attached to by a client whose terminal has 14x32 pixel cells.
import {spawnSync} from 'node:child_process';
import {closeSync, constants, openSync} from 'node:fs';
import path from 'node:path';
import {expect} from 'bun:test';
import {fileTeardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxStdoutOn, tmuxTest} from '../test/helpers/tmux-test.ts';
import {untilValue} from '../test/helpers/wait.ts';
import {internalEntryCommand} from './runtime.ts';
import {
	loadPty,
	openPty,
	resizePty,
	spawnOnPty,
	windowSize,
	type WindowSize,
} from './pty.ts';

await loadPty();

const cleanup = fileTeardown();
const dir = tempDir('fp-', cleanup);
const outer = path.join(dir, 'a');
const inner = path.join(dir, 'b');
const onOuter = tmuxStdoutOn(outer);
const onInner = tmuxStdoutOn(inner);
cleanup(() => {
	for (const socket of [outer, inner])
		spawnSync('tmux', ['-S', socket, 'kill-server']);
});

const cell = {width: 14, height: 32};
const terminal = (cols: number, rows: number): WindowSize => ({
	cols,
	rows,
	xPixels: cols * cell.width,
	yPixels: rows * cell.height,
});

function ttySize(tty: string): WindowSize | undefined {
	const fd = openSync(tty, constants.O_RDONLY | constants.O_NOCTTY);
	try {
		return windowSize(fd);
	} finally {
		closeSync(fd);
	}
}

async function innerPaneSize(xPixels: number): Promise<WindowSize | undefined> {
	return untilValue(
		() => ttySize(onInner('display-message', '-p', '-t', '=x:', '#{pane_tty}')),
		size => size?.xPixels === xPixels,
		{
			what: `the inner pane to be ${xPixels} pixels wide`,
			timeoutMs: 20_000,
			intervalMs: 50,
		},
	);
}

tmuxTest(
	"a program in a framed pane is told the pixel size of the terminal's cells",
	async () => {
		onInner(
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-s',
			'x',
			'-x',
			'90',
			'-y',
			'30',
			'sleep 30',
		);
		onInner('set', '-g', 'status', 'off');
		const frame = [
			...internalEntryCommand('--internal-pane-frame', 'pane-frame-cli'),
			'--title',
			'x',
			'--',
			'tmux',
			'-S',
			inner,
			'attach',
			'-t',
			'x',
		]
			.map(part => `'${part}'`)
			.join(' ');
		onOuter(
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-s',
			'y',
			'-x',
			'100',
			'-y',
			'40',
			frame,
		);
		onOuter('set', '-g', 'status', 'off');

		const client = openPty(terminal(42, 10));
		// A CI runner has no TERM, or 'dumb', which tmux won't attach to.
		const pid = spawnOnPty(client, [
			'env',
			'TERM=xterm-256color',
			'tmux',
			'-S',
			outer,
			'attach',
			'-t',
			'y',
		]);
		try {
			// The frame's border takes a column and a row on each side.
			expect(await innerPaneSize(40 * cell.width)).toStrictEqual(
				terminal(40, 8),
			);
			resizePty(client, terminal(62, 12));
			expect(await innerPaneSize(60 * cell.width)).toStrictEqual(
				terminal(60, 10),
			);
		} finally {
			process.kill(-pid, 'SIGKILL');
			closeSync(client.master);
			closeSync(client.slave);
		}
	},
	// The frame compiles its pty shim as it starts, which takes seconds on a
	// slow CI runner.
	30_000,
);
