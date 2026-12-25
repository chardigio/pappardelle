import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {layoutInputs} from './layout-plan.ts';
import {
	rebuildLayout,
	reconcilePaneLayout,
	type AsyncTmuxRunner,
	tmuxViewer,
} from './tmux.ts';
import {
	testTmuxState,
	spacesNamedBy,
	idowIdentities,
} from '../test/helpers/state.ts';
import {answering} from '../test/helpers/process-outcome.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcess} from './subprocess.ts';

const exec = promisify(execFile);

async function getPaneDimensions(
	pane: string,
	run: (args: string[]) => Promise<string>,
) {
	const output = await run([
		'display-message',
		'-p',
		'-t',
		pane,
		'#{pane_width} #{pane_height}',
	]);
	const [cols, rows] = output.trim().split(' ').map(Number);
	return {cols, rows};
}

test('zoom reconciliation waits for geometry without blocking other work or toggling an already zoomed pane', async () => {
	let release = () => {};
	const pending = new Promise<void>(resolve => {
		release = resolve;
	});
	let zoomed = false;
	let finished = false;
	const mutations: string[][] = [];
	const run = async (args: string[]) => {
		await pending;
		if (args[0] === 'resize-pane') {
			zoomed = !zoomed;
			mutations.push(args);
		}
		return `%fixture ${zoomed ? 160 : 30} 50 160 50 ${Number(zoomed)} ${zoomed ? 159 : 29}`;
	};
	const layout = {
		listPaneId: '%fixture',
		agentViewerPaneId: '%agent',
		companionViewerPaneId: '',
	};
	const inputs = layoutInputs(null, 0);
	const viewer = tmuxViewer(spacesNamedBy(idowIdentities('repo', () => [])));
	const reconciling = reconcilePaneLayout(
		viewer,
		layout,
		true,
		answering(run),
		inputs,
	).then(result => {
		finished = true;
		return result;
	});
	await nextTurn();
	expect(finished).toBe(false);
	expect(zoomed).toBe(false);
	release();
	const result = await reconciling;
	expect(result.dimensions).toStrictEqual({cols: 160, rows: 50});
	expect(result.plan.stacked).toBe(false);
	await reconcilePaneLayout(viewer, layout, true, answering(run), inputs);
	expect(mutations).toStrictEqual([['resize-pane', '-Z', '-t', '%fixture']]);
});

async function paneWidth(
	pane: string,
	run: (args: string[]) => Promise<string>,
) {
	const {cols} = await getPaneDimensions(pane, run);
	if (cols === undefined) throw new Error(`tmux reported no width for ${pane}`);
	return cols;
}

tmuxTest(
	'isolated tmux preserves rail and companion drags, focus and inner sessions across zoom and orientation changes',
	async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-layout-'));
		const socket = path.join(dir, 'outer');
		const inner = path.join(dir, 'inner');
		const tmuxRun: AsyncTmuxRunner = async args =>
			tmuxResult(
				await runProcess('tmux', ['-S', socket, ...args], {
					env: {...process.env, TMUX: ''},
					timeoutMs: 5000,
				}),
			);
		const run = async (args: string[]) => tmuxStdout(args, await tmuxRun(args));
		const {daos, spaces} = await testTmuxState();
		const viewer = tmuxViewer(spaces);
		teardown(async () => {
			for (const target of [socket, inner]) {
				try {
					await exec('tmux', ['-S', target, 'kill-server']);
				} catch {}
			}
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
		const initial = await rebuildLayout(viewer, pane, '', '', tmuxRun);
		expect(initial).toBeTruthy();
		if (!initial) return;
		let {layout} = initial;
		expect((await paneWidth(pane, run)) < 220).toBe(true);
		await run(['resize-pane', '-t', pane, '-x', '44']);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(await paneWidth(pane, run)).toBe(44);
		// A companion drag raises no resize in the list pane, so it is only seen
		// by the next relayout from some other cause, which must keep it.
		await run(['resize-pane', '-t', layout.companionViewerPaneId, '-x', '60']);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(await paneWidth(layout.companionViewerPaneId, run)).toBe(60);
		expect(await paneWidth(pane, run)).toBe(44);
		const createdWindow = await run([
			'new-window',
			'-d',
			'-n',
			'other',
			'-P',
			'-F',
			'#{window_id}',
		]);
		const otherWindow = createdWindow.trim();
		await run(['resize-window', '-t', otherWindow, '-x', '400', '-y', '60']);
		await run(['select-window', '-t', otherWindow]);
		const reconciled: string[][] = [];
		expect(
			await reconcilePaneLayout(
				viewer,
				layout,
				false,
				answering(async args => {
					reconciled.push(args);
					return run(args);
				}),
			),
		).toBeTruthy();
		expect(await paneWidth(pane, run)).toBe(44);
		expect(await paneWidth(layout.companionViewerPaneId, run)).toBe(60);
		expect(reconciled.some(args => args[0] === 'resize-pane')).toBe(false);
		expect(reconciled.filter(args => args[0] === 'list-panes').length).toBe(1);
		const zoomed = await reconcilePaneLayout(viewer, layout, true, tmuxRun);
		expect(zoomed.dimensions).toStrictEqual({cols: 220, rows: 50});
		const restored = await reconcilePaneLayout(
			viewer,
			zoomed.layout,
			false,
			tmuxRun,
		);
		expect(restored.dimensions).toStrictEqual({cols: 44, rows: 50});
		expect(await paneWidth(layout.companionViewerPaneId, run)).toBe(60);
		await run(['select-window', '-t', pane]);

		await reconcilePaneLayout(viewer, layout, true, tmuxRun);
		expect(await getPaneDimensions(pane, run)).toStrictEqual({
			cols: 220,
			rows: 50,
		});
		await reconcilePaneLayout(viewer, layout, true, tmuxRun);
		expect(await paneWidth(pane, run)).toBe(220);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(await paneWidth(pane, run)).toBe(44);
		await exec('tmux', [
			'-S',
			inner,
			'-f',
			'/dev/null',
			'new-session',
			'-d',
			'-s',
			'work',
			'sleep 60',
		]);
		const {stdout: originalSession} = await exec('tmux', [
			'-S',
			inner,
			'list-sessions',
			'-F',
			'#{session_id}:#{session_created}',
		]);
		await run([
			'respawn-pane',
			'-k',
			'-t',
			layout.agentViewerPaneId,
			`env -u TMUX tmux -S '${inner}' attach-session -t work`,
		]);
		await run(['resize-window', '-x', '80', '-y', '40']);
		let plan: {stacked: boolean};
		({layout, plan} = await reconcilePaneLayout(
			viewer,
			layout,
			false,
			tmuxRun,
		));
		expect(plan.stacked).toBe(true);
		expect(layout).toBeTruthy();
		if (!layout) return;
		expect(layout.companionViewerPaneId).toBe('');
		expect(await paneWidth(pane, run)).toBe(80);
		await Promise.all(
			Array.from({length: 8}, async (_, i) => daos.registry.add(`TEST-${i}`)),
		);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		const narrowDimensions = await getPaneDimensions(pane, run);
		expect(narrowDimensions.rows).toBe(9);
		const activePane = await run(['display-message', '-p', '#{pane_id}']);
		expect(activePane.trim()).toBe(pane);
		await run(['resize-window', '-x', '220', '-y', '50']);
		const wide = await rebuildLayout(
			viewer,
			pane,
			layout.agentViewerPaneId,
			'',
			tmuxRun,
		);
		expect(wide).toBeTruthy();
		if (!wide) return;
		layout = wide.layout;
		expect(layout.companionViewerPaneId).toBeTruthy();
		expect(await paneWidth(pane, run)).toBe(44);
		expect(await paneWidth(layout!.companionViewerPaneId, run)).toBe(60);
		const {stdout: survivingSession} = await exec('tmux', [
			'-S',
			inner,
			'list-sessions',
			'-F',
			'#{session_id}:#{session_created}',
		]);
		expect(survivingSession).toBe(originalSession);
	},
);

tmuxTest(
	'a layout pass still sizes the rail after the companion pane has closed',
	async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-layout-'));
		const socket = path.join(dir, 'outer');
		const tmuxRun: AsyncTmuxRunner = async args =>
			tmuxResult(
				await runProcess('tmux', ['-S', socket, ...args], {
					env: {...process.env, TMUX: ''},
					timeoutMs: 5000,
				}),
			);
		const run = async (args: string[]) => tmuxStdout(args, await tmuxRun(args));

		const {spaces} = await testTmuxState();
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
		const initial = await rebuildLayout(viewer, pane, '', '', tmuxRun);
		expect(initial).toBeTruthy();
		if (!initial) return;
		const railWidth = await paneWidth(pane, run);

		await run(['kill-pane', '-t', initial.layout.companionViewerPaneId]);
		await run(['resize-pane', '-t', pane, '-x', String(railWidth + 20)]);
		await reconcilePaneLayout(viewer, initial.layout, false, tmuxRun);
		await reconcilePaneLayout(viewer, initial.layout, false, tmuxRun);
		expect(await paneWidth(pane, run)).toBe(railWidth + 20);
	},
);

test('failed geometry discovery leaves existing panes untouched', async () => {
	const commands: string[] = [];
	const viewer = tmuxViewer(spacesNamedBy(idowIdentities('repo', () => [])));
	const result = await rebuildLayout(
		viewer,
		'%list',
		'%claude',
		'%companion',
		async args => {
			commands.push(args[0]!);
			throw new Error('fixture tmux unavailable');
		},
	);
	expect(result).toBe(null);
	expect(commands).toStrictEqual(['list-panes']);
});
