import {execFile} from 'node:child_process';
import {existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect} from 'bun:test';
import {INPUTS} from '../test/helpers/host-contract.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {KEY, laidOut} from '../test/helpers/tmux-layout.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {REAL_TMUX_TIMEOUT_MS, until} from '../test/helpers/wait.ts';
import type {StartPolicy} from './backend-port.ts';
import {sessionNamesFor} from './space-identity.ts';
import {rebuildLayout, type AsyncTmuxRunner, tmuxViewer} from './tmux.ts';
import {tmuxLayoutSession} from './tmux-host.ts';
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
		const bin = tempDir('tmux-host-bin-');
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
			{mode: 0o755},
		);
		setTestEnv('PATH', `${bin}:${process.env['PATH']}`);
		const {runOuter, rail, session, panes} = await laidOut();
		const before = panes();
		runOuter('respawn-pane', '-k', '-t', rail, 'sleep 600');
		// Longer than the tmux above takes to answer a pid lookup.
		await Bun.sleep(700);

		await session.close();
		expect(before).toHaveLength(3);
		expect(panes()).toEqual(before);
	},
	REAL_TMUX_TIMEOUT_MS,
);

tmuxTest(
	'an agent session replaced from outside is attached again, once what the user runs there ends and with the focus where it was, and one that only ended is not',
	async () => {
		const {dir, state, runInner, runOuter, session, panes} = await laidOut();
		const start: StartPolicy = {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {command: 'sleep 600', reportExit: false, cwd: dir, env: {}},
			}),
		};
		const show = async (signal?: AbortSignal) =>
			session.show(
				{repo: state.repo, key: KEY},
				{
					label: KEY,
					start: async () => ({
						agent: start,
						companion: start,
						title: () => KEY,
					}),
					signal,
				},
			);
		let replaced = 0;
		teardown(
			session.watch({
				focus() {},
				resync() {},
				agentReplaced() {
					replaced++;
				},
			}),
		);
		expect(await show()).toEqual({kind: 'shown'});
		const {agent} = sessionNamesFor(KEY, state.repo);
		const viewers = () =>
			runInner('list-clients', '-F', '#{session_name}').split('\n');
		expect(viewers()).toContain(agent);
		const [, agentViewer, companion] = panes() as [string, string, string];
		runOuter('select-pane', '-t', companion);

		runInner('kill-session', '-t', `=${agent}:`);
		// tmux reports a change within a second.
		await Bun.sleep(1500);
		expect(replaced).toBe(0);

		// As a launcher makes it: held at its gate until its monitor runs.
		const gate = [
			'set-option',
			'-t',
			`=${agent}:`,
			'@pappardelle_startup_gate',
		];
		runInner(
			'new-session',
			'-d',
			'-s',
			agent,
			'sleep 600',
			';',
			...gate,
			'held',
		);
		await Bun.sleep(1500);
		expect(replaced).toBe(0);

		// Ended again while the user's program runs: nothing to attach to.
		runOuter('send-keys', '-t', agentViewer, 'sleep 3', 'Enter');
		runInner(...gate, '');
		await Bun.sleep(1500);
		runInner('kill-session', '-t', `=${agent}:`);
		await Bun.sleep(3000);
		expect(replaced).toBe(0);

		runInner(
			'new-session',
			'-d',
			'-s',
			agent,
			'sleep 600',
			';',
			...gate,
			'held',
		);
		const finished = path.join(dir, 'finished');
		runOuter(
			'send-keys',
			'-t',
			agentViewer,
			`sleep 4; touch '${finished}'`,
			'Enter',
		);
		runInner(...gate, '');
		await until(() => replaced > 0, {
			what: 'the replaced agent to be noticed',
			timeoutMs: 10_000,
		});
		expect(existsSync(finished)).toBe(true);
		const newer = new AbortController();
		const cutShort = show(newer.signal);
		setTimeout(() => {
			newer.abort();
		}, 0);
		expect(await cutShort).toEqual({kind: 'cancelled'});
		expect(await show()).toEqual({kind: 'shown'});
		expect(viewers()).toContain(agent);
		await Bun.sleep(1500);
		expect(replaced).toBe(1);
		expect(
			runOuter('display-message', '-p', '-t', 'fixture:', '#{pane_id}'),
		).toBe(companion);
	},
	REAL_TMUX_TIMEOUT_MS,
);
