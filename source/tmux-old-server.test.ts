// What the TUI does without a control client, on servers that say they are
// tmux 3.6a under a newer binary, whatever tmux runs them.
import fs from 'node:fs';
import path from 'node:path';
import {expect} from 'bun:test';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {laidOut} from '../test/helpers/tmux-layout.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {REAL_TMUX_TIMEOUT_MS, untilValue} from '../test/helpers/wait.ts';
import {PANE_FRAME_SIZE} from './pane-frame-options.ts';
import {shellQuote} from './shell-quote.ts';

tmuxTest(
	'a tmux older than 3.7, which a connecting control client can crash, gets none, and default-size still follows a dragged border',
	async () => {
		const bin = tempDir('papp-old-tmux-');
		const connected = path.join(bin, 'connected');
		fs.writeFileSync(
			path.join(bin, 'tmux'),
			[
				'#!/bin/sh',
				'for arg do [ "$arg" = "#{version}" ] && echo 3.6a && exit; done',
				'[ "$1" = -V ] && echo tmux 3.8 && exit',
				`for arg do [ "$arg" = -C ] && : > ${shellQuote(connected)}; done`,
				`exec ${shellQuote(Bun.which('tmux')!)} "$@"`,
			].join('\n'),
			{mode: 0o755},
		);
		setTestEnv('PATH', `${bin}:${process.env['PATH']}`);
		const {runInner, runOuter, session, panes} = await laidOut();
		teardown(session.watch({focus() {}, resync() {}}));

		const [, agentViewer, companion] = panes();
		for (const width of ['60', '50']) {
			runOuter('resize-pane', '-t', companion!, '-x', width);
			const cols = Number(
				runOuter('display-message', '-p', '-t', agentViewer!, '#{pane_width}'),
			);
			await untilValue(
				() => runInner('show-options', '-gv', 'default-size').split('x')[0],
				inside => inside === String(cols - PANE_FRAME_SIZE),
				{
					what: `default-size to follow the agent viewer at ${cols} columns`,
					timeoutMs: 10_000,
				},
			);
		}

		expect(fs.existsSync(connected)).toBe(false);
	},
	REAL_TMUX_TIMEOUT_MS,
);
