import {execFile} from 'node:child_process';
import {chmodSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect} from 'bun:test';
import {INPUTS, readySession} from '../test/helpers/host-contract.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxOn, tmuxTest} from '../test/helpers/tmux-test.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {rebuildLayout, type AsyncTmuxRunner, tmuxViewer} from './tmux.ts';
import {tmuxLayoutHost, tmuxLayoutSession} from './tmux-host.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcess} from './subprocess.ts';

const exec = promisify(execFile);

async function wideSession() {
	const socket = path.join(tempDir('tmux-host-'), 'outer');
	const tmuxRun: AsyncTmuxRunner = async args =>
		tmuxResult(
			await runProcess('tmux', ['-S', socket, ...args], {
				env: {...process.env, TMUX: ''},
				timeoutMs: 5000,
			}),
		);
	const run = async (args: string[]) => tmuxStdout(args, await tmuxRun(args));

	const state = await testTmuxState();
	const viewer = tmuxViewer(state.spaces);
	teardown(async () => {
		await exec('tmux', ['-S', socket, 'kill-server']).catch(() => undefined);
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
	const shown = await run(['display-message', '-p', '#{pane_id}']);
	const pane = shown.trim();
	const built = await rebuildLayout(viewer, pane, '', '', tmuxRun);
	if (!built) throw new Error('no layout was built');

	const session = tmuxLayoutSession(built.layout, {
		viewer,
		repo: state.repo,
		closeLayout: {
			currentSession: () => unreachable('the layout is not closed'),
			killSession: () => unreachable('the layout is not closed'),
			layoutTmux: () => unreachable('the layout is not closed'),
			splitPanes: () => [],
			parkingSession: 'pappardelle_parked-1',
		},
		relaunch: {
			tmux: () => unreachable('the rail is not rerun'),
			repoStateRoot: tempDir('tmux-host-state-'),
			print: () => unreachable('the rail is not rerun'),
			waitForKey: () => unreachable('the rail is not rerun'),
		},
		railPid: undefined,
		socket: null,
		run: tmuxRun,
	});
	return {run, session, layout: built.layout};
}

tmuxTest(
	'the first reconcile after the window narrowed since setup reports the viewers made anew',
	async () => {
		const {run, session} = await wideSession();
		await run(['resize-window', '-x', '80', '-y', '40']);

		const narrowed = await session.reconcile(false, INPUTS);
		expect(narrowed).toMatchObject({kind: 'reconciled', rebuilt: true});
		expect(narrowed.kind === 'reconciled' && narrowed.plan.stacked).toBe(true);
		const again = await session.reconcile(false, INPUTS);
		expect(again).toMatchObject({kind: 'reconciled', rebuilt: false});
	},
);

tmuxTest(
	'a closed companion pane is reported as no companion, though the plan has room for one',
	async () => {
		const {run, session, layout} = await wideSession();
		await run(['kill-pane', '-t', layout.companionViewerPaneId]);

		const reconciled = await session.reconcile(false, INPUTS);
		expect(reconciled).toMatchObject({
			kind: 'reconciled',
			plan: {stacked: false, hasCompanion: false},
			companionColumns: null,
		});
	},
);

tmuxTest(
	'reconcile applies a stored spaceCompanionWidth before show() and restores it after the window grows',
	async () => {
		const {run, session} = await wideSession();
		const stored = {...INPUTS, spaceCompanionWidth: 138};

		// Before show() has run (the startup order in App), reconcile must still
		// honor inputs.spaceCompanionWidth rather than dropping it.
		const initial = await session.reconcile(false, stored);
		expect(initial).toMatchObject({
			kind: 'reconciled',
			companionColumns: 138,
		});

		// Narrowing the window clamps the stored width to fit.
		await run(['resize-window', '-x', '100', '-y', '40']);
		const clamped = await session.reconcile(false, stored);
		expect(clamped.kind).toBe('reconciled');
		if (clamped.kind === 'reconciled') {
			expect(clamped.companionColumns).toBeLessThan(138);
		}

		// Growing the window back restores the full stored width.
		await run(['resize-window', '-x', '220', '-y', '50']);
		const restored = await session.reconcile(false, stored);
		expect(restored).toMatchObject({
			kind: 'reconciled',
			companionColumns: 138,
		});
	},
);

tmuxTest(
	"a TUI hung up by a restart leaves its replacement's panes alone, however slowly tmux named its own pid",
	async () => {
		const dir = tempDir('tmux-host-');
		const outer = path.join(dir, 'outer');
		const state = await testTmuxState({innerSocket: path.join(dir, 'inner')});
		const bin = path.join(dir, 'bin');
		mkdirSync(bin);
		writeFileSync(
			path.join(bin, 'tmux'),
			`#!/bin/sh
for arg do
	case "$arg" in
	-C) exit 1 ;;
	'#{pane_pid}') sleep 0.5 ;;
	esac
done
exec '${Bun.which('tmux')}' "$@"
`,
		);
		chmodSync(path.join(bin, 'tmux'), 0o755);
		const tmux = tmuxOn(outer);
		teardown(() => tmuxOn(state.spaces.innerSocket)('kill-server'));
		teardown(() => tmux('kill-server'));
		tmux('new-session', '-d', '-s', 'fixture', '-x', '200', '-y', '50');
		const rail = tmux('display-message', '-p', '#{pane_id}').stdout.trim();
		setTestEnv('PATH', `${bin}:${process.env['PATH']}`);
		setTestEnv('TMUX', `${outer},0,0`);
		setTestEnv('TMUX_PANE', rail);
		const session = await readySession(
			tmuxLayoutHost({
				spaces: state.spaces,
				place: {
					socket: outer,
					pane: rail,
					tmpdir: null,
					onDefault: false,
					onInner: false,
				},
				tuiMarker: {read: () => null},
				repo: state.repo,
			}),
		);
		const panes = () =>
			tmux('list-panes', '-t', 'fixture:', '-F', '#{pane_id}').stdout;
		const laidOut = panes();
		tmux('respawn-pane', '-k', '-t', rail, 'sleep 600');
		// Long enough for a lookup still under way to be answered.
		await Bun.sleep(700);

		await session.close();
		expect(laidOut.trim().split('\n')).toHaveLength(3);
		expect(panes()).toBe(laidOut);
	},
);
