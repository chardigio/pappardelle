// With claude and companion widths configured, the claude width sizes the rail. Selecting a space with its own
// companion width drops the claude width, so the rail must stay where it was.
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {
	rebuildLayout,
	reconcilePaneLayout,
	setSpaceCompanionWidth,
	type AsyncTmuxRunner,
	tmuxViewer,
} from './tmux.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcess} from './subprocess.ts';

const exec = promisify(execFile);

const paneWidth = async (
	paneId: string,
	run: (args: string[]) => Promise<string>,
) =>
	Number(await run(['display-message', '-p', '-t', paneId, '#{pane_width}']));

tmuxTest(
	'a space width keeps the rail that a configured claude width gave it',
	async () => {
		const dir = fs.mkdtempSync(`${tmpdir()}/psc-`);
		const socket = path.join(dir, 's');
		const tmuxRun: AsyncTmuxRunner = async args =>
			tmuxResult(
				await runProcess('tmux', ['-S', socket, ...args], {
					env: {...process.env, TMUX: ''},
					timeoutMs: 5000,
				}),
			);
		const run = async (args: string[]) => tmuxStdout(args, await tmuxRun(args));

		const {spaces} = await testTmuxState({
			config: {
				version: 1,
				profiles: {},
				layout: {claude_width: 90, companion_width: 50},
			},
		});
		const viewer = tmuxViewer(spaces);
		teardown(async () => {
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
		const rebuilt = await rebuildLayout(viewer, pane, '', '', tmuxRun);
		const layout = rebuilt?.layout;
		if (!layout) {
			expect.unreachable('layout');
			return;
		}

		const cols = async (id: string) => paneWidth(id, run);

		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		const rail = await cols(pane);

		setSpaceCompanionWidth(viewer, {key: 'A', width: 30});
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(await cols(layout.companionViewerPaneId)).toBe(30);
		expect(await cols(pane)).toBe(rail);
	},
);
