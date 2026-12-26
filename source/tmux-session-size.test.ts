// The size a space's sessions start at while no client shows them, on a real
// inner server with clients of other sizes attached, as the TUI's viewers are.
import {expect} from 'bun:test';
import {INPUTS} from '../test/helpers/host-contract.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {KEY, laidOut, servers} from '../test/helpers/tmux-layout.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {REAL_TMUX_TIMEOUT_MS, untilValue} from '../test/helpers/wait.ts';
import type {StartPolicy} from './backend-port.ts';
import {PANE_FRAME_SIZE} from './pane-frame-options.ts';
import {sessionNamesFor} from './space-identity.ts';
import {innerSendRunner} from './tmux-send.ts';
import {parseTmuxVersion} from './tmux-version.ts';
import {
	createCompanionSplit,
	ensureAgentSession,
	ensureCompanionSession,
	storedIdentity,
} from './tmux.ts';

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
