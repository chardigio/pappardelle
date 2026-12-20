// Per-space companion widths in a relayout, on an isolated tmux server.
// tmux.ts keeps its overrides in module state, so the steps run in order in
// one test.
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {
	dropDraggedWidths,
	rebuildLayout,
	reconcilePaneLayout,
	setSpaceCompanionDragHandler,
	setSpaceCompanionWidth,
	type AsyncTmuxRunner,
} from './tmux.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {answering} from '../test/helpers/process-outcome.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcess} from './subprocess.ts';

const exec = promisify(execFile);

const paneWidth = async (
	paneId: string,
	run: (args: string[]) => Promise<string>,
) =>
	Number(await run(['display-message', '-p', '-t', paneId, '#{pane_width}']));

tmuxTest(
	'a space width applies while set, takes drags for its own space, and leaves the global drag override alone',
	async () => {
		const dir = fs.mkdtempSync(`${tmpdir()}/psw-`);
		const socket = path.join(dir, 's');
		const tmuxRun: AsyncTmuxRunner = async args =>
			tmuxResult(
				await runProcess('tmux', ['-S', socket, ...args], {
					env: {...process.env, TMUX: ''},
					timeoutMs: 5000,
				}),
			);
		const run = async (args: string[]) => tmuxStdout(args, await tmuxRun(args));

		await testTmuxState();
		teardown(async () => {
			setSpaceCompanionDragHandler(null);
			setSpaceCompanionWidth(null);
			dropDraggedWidths();
			try {
				await exec('tmux', ['-S', socket, 'kill-server']);
			} catch {}

			fs.rmSync(dir, {recursive: true, force: true});
		});

		await run([
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-s',
			'fixture',
			'-x',
			'220',
			'-y',
			'50',
		]);
		await run(['set-option', '-g', 'status', 'off']);
		const paneOutput = await run(['display-message', '-p', '#{pane_id}']);
		const pane = paneOutput.trim();
		const rebuilt = await rebuildLayout(pane, '', '', tmuxRun);
		const layout = rebuilt?.layout;
		if (!layout) {
			expect.unreachable('layout');
			return;
		}

		const companion = layout.companionViewerPaneId;
		const width = async () => paneWidth(companion, run);
		const drags: Array<[string, number]> = [];
		setSpaceCompanionDragHandler((key, columns) => drags.push([key, columns]));

		await reconcilePaneLayout(layout, false, tmuxRun);
		const derived = await width();

		setSpaceCompanionWidth({key: 'A', width: 50});
		await reconcilePaneLayout(layout, false, tmuxRun);
		expect(await width()).toBe(50);

		setSpaceCompanionWidth(null);
		await reconcilePaneLayout(layout, false, tmuxRun);
		expect(await width()).toBe(derived);

		// A drag on A is A's even when the selection moves to B before the
		// relayout that notices it finishes.
		setSpaceCompanionWidth({key: 'A', width: 50});
		await reconcilePaneLayout(layout, false, tmuxRun);
		await run(['resize-pane', '-t', companion, '-x', '70']);
		let switched = false;
		const switching = async (args: string[]) => {
			if (!switched) {
				switched = true;
				setSpaceCompanionWidth({key: 'B', width: 40});
			}

			return run(args);
		};

		await reconcilePaneLayout(layout, false, answering(switching));
		expect(drags).toStrictEqual([['A', 70]]);
		expect(await width()).toBe(40);

		// With no space width, a drag is the session-wide override, as before.
		setSpaceCompanionWidth(null);
		await reconcilePaneLayout(layout, false, tmuxRun);
		await run(['resize-pane', '-t', companion, '-x', '64']);
		await reconcilePaneLayout(layout, false, tmuxRun);
		await reconcilePaneLayout(layout, false, tmuxRun);
		expect(await width()).toBe(64);
		expect(drags).toStrictEqual([['A', 70]]);

		// A pane_widths edit replaces the drag.
		dropDraggedWidths();
		await reconcilePaneLayout(layout, false, tmuxRun);
		expect(await width()).toBe(derived);
	},
);
