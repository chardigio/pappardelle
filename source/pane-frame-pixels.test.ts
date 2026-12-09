// A pane frame between two tmux servers of its own in a temp directory, never
// the user's, attached to by a client whose terminal has 14x32 pixel cells.
import {spawnSync} from 'node:child_process';
import {
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {afterAll, expect, test} from 'bun:test';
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

const tmuxTest = spawnSync('tmux', ['-V']).status === 0 ? test : test.skip;
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'fp-')));
const outer = path.join(dir, 'a');
const inner = path.join(dir, 'b');

function tmux(socket: string, ...args: string[]): string {
	const r = spawnSync('tmux', ['-S', socket, ...args], {
		encoding: 'utf8',
		timeout: 5000,
	});
	if (r.status !== 0) throw new Error(`tmux ${args.join(' ')}: ${r.stderr}`);
	return r.stdout.trim();
}

afterAll(() => {
	for (const socket of [outer, inner])
		spawnSync('tmux', ['-S', socket, 'kill-server']);
	rmSync(dir, {recursive: true, force: true});
});

const cell = {width: 14, height: 32};
const terminal = (cols: number, rows: number): WindowSize => ({
	cols,
	rows,
	xPixels: cols * cell.width,
	yPixels: rows * cell.height,
});

function ttySize(tty: string): WindowSize | undefined {
	// eslint-disable-next-line no-bitwise
	const fd = openSync(tty, constants.O_RDONLY | constants.O_NOCTTY);
	try {
		return windowSize(fd);
	} finally {
		closeSync(fd);
	}
}

async function innerPaneSize(xPixels: number): Promise<WindowSize | undefined> {
	let size: WindowSize | undefined;
	for (let attempt = 0; attempt < 400 && size?.xPixels !== xPixels; attempt++) {
		await delay(50);
		size = ttySize(
			tmux(inner, 'display-message', '-p', '-t', '=x:', '#{pane_tty}'),
		);
	}

	return size;
}

tmuxTest(
	"a program in a framed pane is told the pixel size of the terminal's cells",
	async () => {
		tmux(
			inner,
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
		tmux(inner, 'set', '-g', 'status', 'off');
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
		tmux(
			outer,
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
		tmux(outer, 'set', '-g', 'status', 'off');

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
