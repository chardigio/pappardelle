import {execFile, spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {untilValue} from '../test/helpers/wait.ts';
import {PANE_FRAME_SIZE, PANE_TITLE_OPTION} from './pane-frame-options.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {
	defaultOuterTmuxRunner,
	focusHookIndex,
	readTerminalFocus,
	SYNC_TERMINAL_FEATURE,
	reconcilePaneLayout,
	setupPappardellLayout,
	statusResyncChannel,
	terminalFocusChannel,
	watchStatusResync,
	type AsyncTmuxRunner,
	tmuxViewer,
} from './tmux.ts';
import {closeTuiLayout} from './tui-sessions.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcess} from './subprocess.ts';
import {INNER_SOCKET} from './program-status-monitor.ts';

const exec = promisify(execFile);

// The setup runs tmux through the process environment, as the TUI does from
// inside its pane, so each case points that environment at a server of its own.
async function isolatedPane(width: number) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-setup-'));
	const socket = path.join(dir, 'outer');
	const tmuxRun: AsyncTmuxRunner = async args =>
		tmuxResult(
			await runProcess('tmux', ['-S', socket, ...args], {
				env: {...process.env, TMUX: ''},
				timeoutMs: 5000,
			}),
		);
	const run = async (args: string[]) =>
		tmuxStdout(args, await tmuxRun(args)).trim();
	const saved = {
		TMUX: process.env['TMUX'],
		TMUX_PANE: process.env['TMUX_PANE'],
		TMUX_TMPDIR: process.env['TMUX_TMPDIR'],
	};
	const {spaces} = await testTmuxState();
	teardown(async () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) Reflect.deleteProperty(process.env, name);
			else process.env[name] = value;
		}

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
		String(width),
		'-y',
		'50',
		';',
		'set-option',
		'-g',
		'status',
		'off',
	]);
	const listPaneId = await run(['display-message', '-p', '#{pane_id}']);
	process.env['TMUX'] = `${socket},0,0`;
	process.env['TMUX_PANE'] = listPaneId;
	// The inner socket is addressed by name, which resolves under this directory.
	process.env['TMUX_TMPDIR'] = dir;
	return {
		viewer: tmuxViewer(spaces),
		run,
		tmuxRun,
		listPaneId,
		tmuxTmpdir: dir,
	};
}

// Unit tests run without the TUI's control clients, which start the inner
// server, so a held session stands in for them.
async function innerServer(tmuxTmpdir: string) {
	// A socket name resolves under TMUX_TMPDIR. Left to the environment, a
	// missing one would make this the developer's live inner server, which the
	// teardown kills.
	const env = {...process.env, TMUX: '', TMUX_TMPDIR: tmuxTmpdir};
	const run = async (args: string[]) => {
		const {stdout} = await exec('tmux', ['-L', INNER_SOCKET, ...args], {
			env,
			timeout: 5000,
		});
		return stdout.trim();
	};
	teardown(async () => {
		try {
			await run(['kill-server']);
		} catch {}
	});
	await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'held']);
	// Created detached, as idow's start-agent-session.sh creates a space's
	// sessions for a space nobody is viewing.
	const sizeOfNewSession = async (name: string) => {
		await run(['new-session', '-d', '-s', name]);
		return run([
			'display-message',
			'-p',
			'-t',
			`=${name}:`,
			'#{window_width}x#{window_height}',
		]);
	};
	return sizeOfNewSession;
}

async function viewerInnerSize(
	run: (args: string[]) => Promise<string>,
	paneId: string,
) {
	const size = await run([
		'display-message',
		'-p',
		'-t',
		paneId,
		'#{pane_width} #{pane_height}',
	]);
	const [cols, rows] = size.split(' ').map(Number);
	return `${cols! - PANE_FRAME_SIZE}x${rows! - PANE_FRAME_SIZE}`;
}

tmuxTest(
	'a wide window is split into rail, agent and companion from left to right',
	async () => {
		const {viewer, run, listPaneId} = await isolatedPane(200);
		const layout = await setupPappardellLayout(viewer);
		expect(layout).toBeTruthy();
		const {agentViewerPaneId, companionViewerPaneId} = layout!;
		const panes = await run([
			'list-panes',
			'-t',
			listPaneId,
			'-F',
			`#{pane_id} #{pane_width} #{pane_active} #{${PANE_TITLE_OPTION}}`,
		]);
		const rows = panes.split('\n').map(line => line.split(' '));
		expect(
			rows.map(([id, , active, title]) => [id, active, title]),
		).toStrictEqual([
			[listPaneId, '1', 'rail'],
			[agentViewerPaneId, '0', 'agent'],
			[companionViewerPaneId, '0', 'companion'],
		]);
		// Two dividers separate the three panes.
		expect(rows.reduce((total, [, width]) => total + Number(width), 0)).toBe(
			198,
		);
		expect(
			await run([
				'show-options',
				'-wv',
				'-t',
				listPaneId,
				'pane-border-status',
			]),
		).toBe('off');
		expect(await run(['show-options', '-gv', 'focus-events'])).toBe('on');
		const features = await run(['show-options', '-gqv', 'terminal-features']);
		expect(features.split('\n').includes(SYNC_TERMINAL_FEATURE)).toBe(true);
	},
);

tmuxTest(
	"the rail's passthrough and hooks are set with the layout, a client arriving asks for a resync, and both are cleared when it closes in the user's session",
	async () => {
		const {viewer, run, tmuxRun, listPaneId} = await isolatedPane(200);
		const layout = await setupPappardellLayout(viewer);
		expect(layout).toBeTruthy();
		const passthrough = async () =>
			run(['show-options', '-pqv', '-t', listPaneId, 'allow-passthrough']);
		const railHooks = async () => {
			const hooks = await run(['show-hooks', '-t', listPaneId]);
			// An unset hook is still listed, by name alone.
			return hooks
				.split('\n')
				.filter(line => line.includes(`[${focusHookIndex(listPaneId)}] `))
				.sort();
		};
		expect(await passthrough()).toBe('all');
		// tmux quotes the % in the channel name when it lists a hook.
		const index = focusHookIndex(listPaneId);
		const focus = `wait-for -S ${terminalFocusChannel(listPaneId)}`;
		const arrived = `${focus} ; wait-for -S ${statusResyncChannel(listPaneId)}`;
		const hooks = await railHooks();
		expect(hooks.map(line => line.replaceAll('"', ''))).toStrictEqual([
			`client-focus-in[${index}] ${focus}`,
			`client-focus-out[${index}] ${focus}`,
			`client-session-changed[${index}] ${arrived}`,
		]);
		let resyncs = 0;
		teardown(
			watchStatusResync(listPaneId, () => {
				resyncs++;
			}),
		);
		// The TUI's own control-mode client is there, with no terminal to focus.
		const control = spawn(
			'tmux',
			[
				'-S',
				process.env['TMUX']!.split(',')[0]!,
				'-C',
				'attach',
				'-t',
				listPaneId,
			],
			{stdio: ['pipe', 'ignore', 'ignore']},
		);
		teardown(() => {
			control.kill();
		});
		await untilValue(
			async () => run(['list-clients', '-F', '#{client_flags}']),
			clients => clients.includes('control-mode'),
			{what: 'the control-mode client to attach', intervalMs: 50},
		);

		expect(await readTerminalFocus(listPaneId, tmuxRun)).toBe(false);
		await untilValue(
			() => resyncs,
			count => count > 0,
			{what: 'the attaching client to ask for a resync', intervalMs: 50},
		);

		closeTuiLayout('fixture', layout!, {
			currentSession: () => 'fixture',
			killSession() {
				throw new Error("the user's own session is not killed");
			},
			layoutTmux: defaultOuterTmuxRunner,
			splitPanes: () => [],
			parkingSession: 'pappardelle_parked-1',
		});
		expect(await passthrough()).toBe('');
		expect(await railHooks()).toStrictEqual([]);
	},
);

tmuxTest(
	'a client that arrives before the watcher waits still leaves it a resync',
	async () => {
		const {viewer, run, listPaneId} = await isolatedPane(200);
		expect(await setupPappardellLayout(viewer)).toBeTruthy();
		const control = spawn(
			'tmux',
			[
				'-S',
				process.env['TMUX']!.split(',')[0]!,
				'-C',
				'attach',
				'-t',
				listPaneId,
			],
			{stdio: ['pipe', 'ignore', 'ignore']},
		);
		teardown(() => {
			control.kill();
		});
		await untilValue(
			async () => run(['list-clients', '-F', '#{client_flags}']),
			clients => clients.includes('control-mode'),
			{what: 'the control-mode client to attach', intervalMs: 50},
		);

		// tmux keeps one signal for a waiter yet to come, and a second clears it.
		const waiter = spawnSync(
			'tmux',
			[
				'-S',
				process.env['TMUX']!.split(',')[0]!,
				'wait-for',
				statusResyncChannel(listPaneId),
			],
			{timeout: 3000},
		);
		expect(waiter.error).toBeUndefined();
		expect(waiter.status).toBe(0);
	},
);

tmuxTest(
	'a narrow window puts the agent below the rail with no companion',
	async () => {
		const {viewer, run, listPaneId} = await isolatedPane(80);
		const layout = await setupPappardellLayout(viewer);
		expect(layout?.companionViewerPaneId).toBe('');
		const panes = await run([
			'list-panes',
			'-t',
			listPaneId,
			'-F',
			`#{pane_id} #{pane_width} #{pane_active} #{${PANE_TITLE_OPTION}}`,
		]);
		expect(panes.split('\n')).toStrictEqual([
			`${listPaneId} 80 1 rail`,
			`${layout!.agentViewerPaneId} 80 0 agent`,
		]);
	},
);

tmuxTest(
	"a session created after layout while not viewed starts at the agent viewer's inner size",
	async () => {
		const {viewer, run, tmuxTmpdir} = await isolatedPane(200);
		const sizeOfNewSession = await innerServer(tmuxTmpdir);
		const layout = await setupPappardellLayout(viewer);
		expect(await sizeOfNewSession('unviewed')).toBe(
			await viewerInnerSize(run, layout!.agentViewerPaneId),
		);
	},
);

tmuxTest('a relayout moves later sessions to the new viewer size', async () => {
	const {viewer, run, tmuxTmpdir} = await isolatedPane(200);
	const sizeOfNewSession = await innerServer(tmuxTmpdir);
	const layout = await setupPappardellLayout(viewer);
	const before = await viewerInnerSize(run, layout!.agentViewerPaneId);
	await run(['resize-window', '-t', 'fixture', '-x', '240', '-y', '60']);
	await reconcilePaneLayout(viewer, layout!, false);
	const after = await viewerInnerSize(run, layout!.agentViewerPaneId);
	expect(after).not.toBe(before);
	expect(await sizeOfNewSession('unviewed')).toBe(after);
});
