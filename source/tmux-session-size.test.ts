// The size a space's sessions start at while no client shows them, on a real
// inner server with clients of other sizes attached, as the TUI's viewers are.
import path from 'node:path';
import {expect} from 'bun:test';
import {INPUTS, readySession} from '../test/helpers/host-contract.ts';
import {stopProcessesNaming} from '../test/helpers/processes.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxOn, tmuxTest} from '../test/helpers/tmux-test.ts';
import {REAL_TMUX_TIMEOUT_MS, untilValue} from '../test/helpers/wait.ts';
import type {StartPolicy} from './backend-port.ts';
import {PANE_FRAME_SIZE} from './pane-frame-options.ts';
import {sessionNamesFor} from './space-identity.ts';
import {tmuxLayoutHost} from './tmux-host.ts';
import {innerSendRunner} from './tmux-send.ts';
import {parseTmuxVersion} from './tmux-version.ts';
import {
	createCompanionSplit,
	ensureAgentSession,
	ensureCompanionSession,
	storedIdentity,
} from './tmux.ts';

const KEY = 'KEY-1';

async function servers() {
	const dir = tempDir('papp-size-');
	const inner = path.join(dir, 'inner');
	const outer = path.join(dir, 'outer');
	const state = await testTmuxState({innerSocket: inner, spaces: [KEY]});
	setTestEnv('TMUX', undefined);
	setTestEnv('SHELL', '/bin/sh');
	teardown(async () => stopProcessesNaming(state.stateDir, 0));
	const on = (socket: string) => {
		const tmux = tmuxOn(socket);
		teardown(() => tmux('kill-server'));
		return (...args: string[]) => {
			const {status, stdout, stderr} = tmux(...args);
			if (status !== 0) throw new Error(`tmux ${args[0]}: ${stderr}`);
			return stdout.trim();
		};
	};

	return {dir, state, outer, runInner: on(inner), runOuter: on(outer), inner};
}

const sizeOf = (tmux: (...args: string[]) => string, target: string) =>
	tmux(
		'display-message',
		'-p',
		'-t',
		target,
		'#{window_width}x#{window_height}',
	);

tmuxTest(
	"a space's sessions start at default-size while clients of other sizes are attached, and follow the first client that shows them",
	async () => {
		const {dir, state, runInner, runOuter, inner} = await servers();
		const {spaces} = state;
		runInner('new-session', '-d', '-s', 'other', 'sleep 600');
		const attach = (name: string, cols: number, rows: number, to: string) =>
			runOuter(
				'new-session',
				'-d',
				'-s',
				name,
				'-x',
				String(cols),
				'-y',
				String(rows),
				`env -u TMUX tmux -S ${inner} attach -t '=${to}:'`,
			);
		attach('narrow', 30, 40, 'other');
		attach('wide', 120, 60, 'other');
		await untilValue(
			() => runInner('list-clients', '-F', 'client').split('\n').length,
			count => count === 2,
			{what: 'both clients to attach', timeoutMs: REAL_TMUX_TIMEOUT_MS},
		);
		runInner('set-option', '-g', 'default-size', '73x21');

		const start: StartPolicy = {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: 'stty size; sleep 600',
					reportExit: false,
					cwd: dir,
					env: {},
				},
			}),
		};
		expect(await ensureAgentSession(spaces, KEY, start)).toEqual({
			kind: 'started',
		});
		expect(await ensureCompanionSession(spaces, KEY, start)).toEqual({
			kind: 'started',
		});
		const split = await createCompanionSplit(
			spaces,
			storedIdentity(spaces.daos.spaceIdentities, KEY)!,
			{name: 'side', command: 'sleep 600', split: 'down'},
			innerSendRunner(inner),
		);
		if (!split.ok) throw new Error(split.reason);

		const {agent, companion} = sessionNamesFor(KEY, state.repo);
		expect(
			[agent, companion, split.session].map(session =>
				sizeOf(runInner, `=${session}:`),
			),
		).toEqual(['73x21', '73x21', '73x21']);
		// The size the agent itself read when it started.
		await untilValue(
			() => runInner('capture-pane', '-p', '-t', `=${agent}:`),
			screen => /^21 73$/m.test(screen),
			{what: 'the agent to read its size', timeoutMs: REAL_TMUX_TIMEOUT_MS},
		);

		attach('viewer', 90, 31, agent);
		await untilValue(
			() => sizeOf(runInner, `=${agent}:`),
			size => size === '90x31',
			{
				what: "the agent to take its viewer's size",
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
			},
		);
	},
	REAL_TMUX_TIMEOUT_MS * 2,
);

async function laidOut() {
	const {state, outer, runInner, runOuter} = await servers();
	runOuter(
		'new-session',
		'-d',
		'-s',
		'fixture',
		'-x',
		'200',
		'-y',
		'50',
		';',
		'set-option',
		'-g',
		'status',
		'off',
	);
	const rail = runOuter('display-message', '-p', '#{pane_id}');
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
		runOuter('list-panes', '-t', rail, '-F', '#{pane_id}').split('\n');
	return {runInner, runOuter, rail, session, panes};
}

tmuxTest(
	"a later session starts at the agent viewer's size after only the border beside it moved, also once the layout was rebuilt",
	async () => {
		const {runInner, runOuter, session, panes} = await laidOut();
		teardown(
			session.watch({
				focus() {},
				resync() {},
			}),
		);
		const defaultSizeFollows = async (agentViewer: string) => {
			const [cols, rows] = runOuter(
				'display-message',
				'-p',
				'-t',
				agentViewer,
				'#{pane_width} #{pane_height}',
			)
				.split(' ')
				.map(Number);
			await untilValue(
				() => runInner('show-options', '-gv', 'default-size'),
				size =>
					size === `${cols! - PANE_FRAME_SIZE}x${rows! - PANE_FRAME_SIZE}`,
				{
					what: `default-size to follow ${agentViewer} at ${cols}x${rows}`,
					timeoutMs: 10_000,
					intervalMs: 50,
				},
			);
		};

		const [, agentViewer, companion] = panes();
		runOuter('resize-pane', '-t', companion!, '-x', '60');
		await defaultSizeFollows(agentViewer!);

		const kept = runInner('show-options', '-gv', 'default-size');
		runOuter('resize-pane', '-Z', '-t', agentViewer!);
		// tmux reports a change within a second.
		await Bun.sleep(1500);
		expect(runInner('show-options', '-gv', 'default-size')).toBe(kept);
		runOuter('resize-pane', '-Z', '-t', agentViewer!);

		// An agent started while its viewer is nearly shut would wrap there.
		runOuter('resize-pane', '-t', companion!, '-x', '150');
		await Bun.sleep(1500);
		expect(runInner('show-options', '-gv', 'default-size')).toBe(kept);

		runOuter('resize-window', '-t', 'fixture:', '-x', '80', '-y', '60');
		expect(await session.reconcile(false, INPUTS)).toMatchObject({
			rebuilt: true,
		});
		const [, rebuiltViewer] = panes();
		expect(rebuiltViewer).not.toBe(agentViewer);
		runOuter('resize-pane', '-t', rebuiltViewer!, '-y', '20');
		await defaultSizeFollows(rebuiltViewer!);
	},
	REAL_TMUX_TIMEOUT_MS,
);

tmuxTest('the dividers beside the frames are blank', async () => {
	const {runOuter, rail} = await laidOut();
	const option = (name: string) =>
		runOuter('show-options', '-wv', '-t', rail, name);
	const {major, minor} = parseTmuxVersion(
		runOuter('display-message', '-p', '#{version}'),
	)!;
	if (major > 3 || minor >= 6) {
		expect(option('pane-border-lines')).toBe('spaces');
	} else {
		expect(option('pane-border-style')).toBe('hidden');
		expect(option('pane-active-border-style')).toBe('hidden');
	}
});
