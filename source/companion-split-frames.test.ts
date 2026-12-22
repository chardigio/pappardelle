// Companion splits shown as framed outer panes, on isolated tmux servers.
// Both servers run on sockets in a temp directory and are killed through
// those sockets only.
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {sessionNamesFor} from './space-identity.ts';
import {expect, afterAll} from 'bun:test';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {LatestTask} from './latest-task.ts';
import {stopProcessesNaming} from '../test/helpers/processes.ts';
import {companionLayout} from './companion-splits.ts';
import {testTmuxState, TEST_REPO} from '../test/helpers/state.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {REAL_TMUX_TIMEOUT_MS, until} from '../test/helpers/wait.ts';
import {
	companionSplitPaneIds,
	createCompanionSplit,
	parkedFramePaneIds,
	parkingSession,
	removeStaleParking,
	storedIdentity,
	measureCompanionColumnWidth,
	rebuildLayout,
	reconcilePaneLayout,
	syncCompanionSplits,
	takePendingSplitSync,
	type AsyncTmuxRunner,
	tmuxViewer,
	type TmuxViewer,
} from './tmux.ts';
import {defaultInnerSendRunner} from './tmux-send.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';
import {runProcess} from './subprocess.ts';

const dir = fs.realpathSync(fs.mkdtempSync(`${tmpdir()}/pcs-`));
const outer = `${dir}/o`;
const inner = `${dir}/i`;
const env = {...process.env, SHELL: '/bin/sh', PAPPARDELLE_TMUX_SOCKET: inner};
Object.assign(process.env, {SHELL: '/bin/sh', PAPPARDELLE_TMUX_SOCKET: inner});

// Inner calls already carry `-S inner` from innerTmuxArgs, which wins over
// the leading `-S outer`.
const tmuxRun: AsyncTmuxRunner = async args =>
	tmuxResult(
		await runProcess('tmux', ['-S', outer, ...args], {
			env,
			timeoutMs: 10_000,
		}),
	);
const run = async (args: string[]) => tmuxStdout(args, await tmuxRun(args));

const out = async (...args: string[]) => {
	const stdout = await run(args);
	return stdout.trim();
};

const innerTmux = async (...args: string[]) => out('-S', inner, ...args);

const display = async (paneId: string, format: string) =>
	out('display-message', '-p', '-t', paneId, format);

/** The panes of the TUI's own window, without the frames parked elsewhere. */
async function outerPanes(): Promise<string[]> {
	const panes = await out(
		'list-panes',
		'-s',
		'-t',
		'=fixture:',
		'-F',
		'#{pane_id}',
	);
	return panes.split('\n');
}

async function paneCount(): Promise<number> {
	const panes = await outerPanes();
	return panes.length;
}

async function paneSize(paneId: string): Promise<{w: number; h: number}> {
	const size = await display(paneId, '#{pane_width} #{pane_height}');
	const [w, h] = size.split(' ').map(Number);
	return {w: w!, h: h!};
}

/** Which split session each split pane's nested client is showing. */
async function clientSessions(): Promise<string[]> {
	const clients = await innerTmux(
		'list-clients',
		'-F',
		'#{client_tty} #{session_name}',
	);
	return clients
		.split('\n')
		.map(line => line.split(' ')[1]!)
		.filter(name => name.includes('~'))
		.sort();
}

let viewer: TmuxViewer;

async function startSpace(
	key: string,
	splits: Array<{name: string; split: 'right' | 'down'; size?: `${number}%`}>,
) {
	const {companion} = sessionNamesFor(key, TEST_REPO);
	await innerTmux('new-session', '-d', '-s', companion, '-c', dir, 'sleep 600');
	for (const split of splits) {
		const created = await createCompanionSplit(
			viewer.spaces,
			storedIdentity(viewer.spaces.daos.spaceIdentities, key)!,
			{...split, command: 'sleep 600'},
			defaultInnerSendRunner,
		);
		if (!created.ok) throw new Error(created.reason);
		// Creation order is by the millisecond.
		await delay(5);
	}
}

const option = async (session: string, name: string) =>
	innerTmux('show-options', '-qv', '-t', `=${session}:`, name);

afterAll(() => {
	for (const socket of [outer, inner])
		spawnSync('tmux', ['-S', socket, 'kill-server'], {env});
	fs.rmSync(dir, {recursive: true, force: true});
});

tmuxTest(
	'splits show in framed panes of their own, move between spaces and keep a dragged size',
	async () => {
		const state = await testTmuxState({
			repo: TEST_REPO,
			spaces: ['KEY-A', 'KEY-B', 'KEY-C'],
		});
		viewer = tmuxViewer(state.spaces);
		// The panes' monitors outlive the test on the file's server and write
		// to the state, so they end before it is removed.
		teardown(async () => stopProcessesNaming(state.stateDir, 0));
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
		await innerTmux(
			'-f',
			'/dev/null',
			'start-server',
			';',
			'set',
			'-g',
			'exit-empty',
			'off',
		);
		const pane = await out('display-message', '-p', '#{pane_id}');
		const built = await rebuildLayout(viewer, pane, '', '', tmuxRun);
		const layout = built?.layout;
		if (!layout?.companionViewerPaneId) {
			expect.unreachable('no companion pane');
			return;
		}

		const [a, b, c] = ['KEY-A', 'KEY-B', 'KEY-C'];
		await startSpace(a, [
			{name: 'tests', split: 'down', size: '30%'},
			{name: 'logs', split: 'right'},
		]);
		await startSpace(b, [
			{name: 'tests', split: 'down', size: '30%'},
			{name: 'logs', split: 'right'},
		]);
		await startSpace(c, []);
		const session = (key: string, name: string) =>
			`${sessionNamesFor(key, TEST_REPO).companion}~${name}`;

		expect(await syncCompanionSplits(viewer, layout, a, {run: tmuxRun})).toBe(
			'applied',
		);
		const splitPanes = companionSplitPaneIds(viewer);
		expect(splitPanes.length).toBe(2);
		expect(await paneCount()).toBe(5);
		await until(
			async () => {
				const screens = await Promise.all(
					splitPanes.map(async id => run(['capture-pane', '-p', '-t', id])),
				);
				return (
					screens.every(screen => screen.includes('╭')) &&
					screens[0]!.includes('tests') &&
					screens[1]!.includes('logs')
				);
			},
			{
				what: 'each split pane to draw its own titled frame',
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
			},
		);
		expect(await clientSessions()).toStrictEqual([
			session(a, 'logs'),
			session(a, 'tests'),
		]);
		const column = await measureCompanionColumnWidth(layout, tmuxRun);
		expect(column).toBeTruthy();
		const tests = await paneSize(splitPanes[0]!);
		expect(tests.h, '30% of the column height').toBe(
			Math.floor((50 * 30) / 100),
		);

		// Same splits: the clients move, the panes stay.
		expect(await syncCompanionSplits(viewer, layout, b, {run: tmuxRun})).toBe(
			'applied',
		);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(splitPanes);
		expect(await clientSessions()).toStrictEqual([
			session(b, 'logs'),
			session(b, 'tests'),
		]);

		// A drag while B shows belongs to B's tests split, and is the size its
		// resume record brings it back at.
		const testsPane = {kind: 'split', name: 'tests'} as const;
		const {resumeRecords} = state.daos;
		await resumeRecords.save(
			b,
			testsPane,
			resumeRecords.launchHash(b, testsPane)!,
			{
				records: [
					{
						pid: 1,
						started: 'a',
						uid: process.getuid!(),
						depth: 1,
						time: 1,
						argv: ['vim'],
						cwdSource: 'report',
					},
				],
				times: {},
			},
		);
		await run(['resize-pane', '-t', splitPanes[0]!, '-y', '8']);
		expect(await syncCompanionSplits(viewer, layout, c, {run: tmuxRun})).toBe(
			'applied',
		);
		expect(await option(session(b, 'tests'), '@pappa_size')).toBe('8');
		await until(() => resumeRecords.storedSplits(b)[0]?.size === 8, {
			what: "the drag kept as the tests split's resume arrangement",
			frame: () => JSON.stringify(resumeRecords.storedSplits(b)),
		});
		expect(companionSplitPaneIds(viewer)).toStrictEqual([]);
		expect(await paneCount()).toBe(3);
		// With no splits to show, the frames wait parked, their clients on the
		// placeholder, for the next space that has some.
		expect(parkedFramePaneIds(viewer)).toStrictEqual(splitPanes);
		expect(await clientSessions()).toStrictEqual([]);

		// A parked frame that exited is not reused: its tty may already be
		// another terminal's.
		const exited = splitPanes.at(-1)!;
		await run(['kill-pane', '-t', exited]);
		expect(await syncCompanionSplits(viewer, layout, b, {run: tmuxRun})).toBe(
			'applied',
		);
		const reopened = companionSplitPaneIds(viewer);
		expect(reopened.slice(0, -1)).toStrictEqual(splitPanes.slice(0, -1));
		expect(reopened).toHaveLength(splitPanes.length);
		expect(reopened).not.toContain(exited);
		expect(parkedFramePaneIds(viewer)).toStrictEqual([]);
		const dragged = await paneSize(reopened[0]!);
		expect(dragged.h).toBe(8);

		// A size set after a drag (companion resize) wins over the drag.
		await run(['resize-pane', '-t', reopened[0]!, '-y', '10']);
		await innerTmux(
			'set-option',
			'-t',
			`=${session(b, 'tests')}:`,
			'@pappa_size',
			'12',
		);
		expect(await syncCompanionSplits(viewer, layout, b, {run: tmuxRun})).toBe(
			'applied',
		);
		expect(await option(session(b, 'tests'), '@pappa_size')).toBe('12');
		const resized = await paneSize(companionSplitPaneIds(viewer)[0]!);
		expect(resized.h).toBe(12);
		await innerTmux(
			'set-option',
			'-t',
			`=${session(b, 'tests')}:`,
			'@pappa_size',
			'8',
		);
		expect(await syncCompanionSplits(viewer, layout, b, {run: tmuxRun})).toBe(
			'applied',
		);
		const reopened2 = companionSplitPaneIds(viewer);

		// The rail and the column keep their widths with a split beside main,
		// and neither writes a split size.
		await run(['resize-pane', '-t', pane, '-x', '44']);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		const rail = await paneSize(pane);
		expect(rail.w).toBe(44);
		expect(await measureCompanionColumnWidth(layout, tmuxRun)).toBe(column);
		expect(await option(session(b, 'logs'), '@pappa_size')).toBe('');
		expect(companionSplitPaneIds(viewer)).toStrictEqual(reopened2);

		// A size that a resize in place can reach keeps the panes and clients.
		await innerTmux(
			'set-option',
			'-t',
			`=${session(b, 'tests')}:`,
			'@pappa_size',
			'30%',
		);
		expect(await syncCompanionSplits(viewer, layout, b, {run: tmuxRun})).toBe(
			'applied',
		);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(reopened2);
		const grown = await paneSize(reopened2[0]!);
		expect(grown.h).toBe(15);
		await run(['resize-window', '-t', pane, '-y', '40']);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(reopened2);
		const shorter = await paneSize(reopened2[0]!);
		expect(shorter.h).toBe(12);
		await run(['resize-window', '-t', pane, '-y', '50']);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(reopened2);

		// Dragging the agent pane's border resizes the whole column: the right
		// split keeps no size of its own, and goes back to half of main.
		const agent = await paneSize(layout.agentViewerPaneId);
		await run([
			'resize-pane',
			'-t',
			layout.agentViewerPaneId,
			'-x',
			String(agent.w - 12),
		]);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(await option(session(b, 'logs'), '@pappa_size')).toBe('');
		const wider = (await measureCompanionColumnWidth(layout, tmuxRun))!;
		expect(wider).toBe(column! + 12);
		const logs = await paneSize(companionSplitPaneIds(viewer)[1]!);
		expect(logs.w).toBe(Math.floor((wider - 1) / 2));
		await run([
			'resize-pane',
			'-t',
			layout.agentViewerPaneId,
			'-x',
			String(agent.w),
		]);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		const settled = companionSplitPaneIds(viewer);

		// A split client that left gets a new frame; the others are moved.
		const logsTty = await display(settled[1]!, '#{@pappardelle_client_tty}');
		const logsClientPid = Number(
			await innerTmux(
				'list-clients',
				'-f',
				`#{==:#{client_tty},${logsTty}}`,
				'-F',
				'#{client_pid}',
			),
		);
		expect(logsClientPid).toBeGreaterThan(0);
		// tmux 3.6 to 3.8 crash the server when a client that is detaching gets a
		// resize (tmux issue 5723), and this pane's frame may still be forwarding a
		// resize to its client. A killed client never detaches.
		process.kill(logsClientPid, 'SIGKILL');
		// Until the server reads the closed connection, switch-client still finds it.
		await until(
			async () => {
				const ttys = await innerTmux('list-clients', '-F', '#{client_tty}');
				return !ttys.split('\n').includes(logsTty);
			},
			{
				what: 'the inner server to drop the killed client',
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
			},
		);
		expect(await syncCompanionSplits(viewer, layout, a, {run: tmuxRun})).toBe(
			'applied',
		);
		const rebuilt = companionSplitPaneIds(viewer);
		expect(rebuilt.length).toBe(2);
		expect(rebuilt[0]).toBe(settled[0]);
		expect(settled.includes(rebuilt[1]!)).toBe(false);
		const panes = await outerPanes();
		expect(panes.includes(layout.agentViewerPaneId)).toBe(true);
		expect(panes.includes(layout.companionViewerPaneId)).toBe(true);
		// Each frame publishes its tty just before its client attaches.
		const rebuiltClients = [session(a, 'logs'), session(a, 'tests')];
		let clients: string[] = [];
		await until(
			async () => {
				clients = await clientSessions();
				return clients.join(' ') === rebuiltClients.join(' ');
			},
			{frame: () => clients.join(' '), timeoutMs: REAL_TMUX_TIMEOUT_MS},
		);

		// An open dialog zooms the rail; splitting would unzoom it.
		const dev = await createCompanionSplit(
			viewer.spaces,
			storedIdentity(viewer.spaces.daos.spaceIdentities, a)!,
			{name: 'dev', split: 'down', command: 'sleep 600'},
			defaultInnerSendRunner,
		);
		expect(dev.ok).toBe(true);
		await run(['resize-pane', '-Z', '-t', pane]);
		expect(await syncCompanionSplits(viewer, layout, a, {run: tmuxRun})).toBe(
			'deferred',
		);
		expect(await display(pane, '#{window_zoomed_flag}')).toBe('1');
		expect(companionSplitPaneIds(viewer)).toStrictEqual(rebuilt);
		await run(['resize-pane', '-Z', '-t', pane]);
		expect(takePendingSplitSync(viewer)).toBe(true);
		expect(takePendingSplitSync(viewer)).toBe(false);

		// Two syncs queued together still end with one set of panes.
		const queue = new LatestTask();
		await Promise.all([
			queue.exclusive(async () =>
				syncCompanionSplits(viewer, layout, a, {run: tmuxRun}),
			),
			queue.exclusive(async () =>
				syncCompanionSplits(viewer, layout, a, {run: tmuxRun}),
			),
		]);
		expect(companionSplitPaneIds(viewer).length).toBe(3);
		expect(await paneCount()).toBe(6);

		// A split whose session ends takes its frame with it.
		await innerTmux('kill-session', '-t', `=${session(a, 'dev')}:`);
		await until(async () => (await paneCount()) === 5, {
			what: "the dev split's frame to close",
			timeoutMs: REAL_TMUX_TIMEOUT_MS,
		});
		// Its rows went to a neighbour, which is no drag of that neighbour.
		expect(await syncCompanionSplits(viewer, layout, a, {run: tmuxRun})).toBe(
			'applied',
		);
		expect(await option(session(a, 'tests'), '@pappa_size')).toBe('30%');
		expect(await option(session(a, 'logs'), '@pappa_size')).toBe('');

		// Splits with no size share the column with main as a grid of even
		// cells, main the first of them.
		for (const name of ['g1', 'g2', 'g3', 'g4', 'g5']) {
			const cell = await createCompanionSplit(
				viewer.spaces,
				storedIdentity(viewer.spaces.daos.spaceIdentities, c)!,
				{name, split: 'right', command: 'sleep 600'},
				defaultInnerSendRunner,
			);
			expect(cell.ok).toBe(true);
			// Creation order is by the millisecond.
			await delay(5);
		}

		expect(await syncCompanionSplits(viewer, layout, c, {run: tmuxRun})).toBe(
			'applied',
		);
		const gridPanes = companionSplitPaneIds(viewer);
		expect(gridPanes.length).toBe(5);
		const {grid} = companionLayout(
			Array.from({length: 5}, () => ({split: 'right' as const, size: null})),
			{width: column!, height: 50},
		);
		expect(grid.length).toBeGreaterThan(1);
		expect(
			await Promise.all(
				[layout.companionViewerPaneId, ...gridPanes].map(async id =>
					paneSize(id),
				),
			),
		).toStrictEqual(
			grid.flatMap(row => row.widths.map(w => ({w, h: row.height}))),
		);

		// A new column width or window height resizes the grid's panes in
		// place, every cell at its new size.
		// A grid that comes out with other columns moves its frames into them.
		const gridAt = async (height: number) => {
			const width = (await measureCompanionColumnWidth(layout, tmuxRun))!;
			return companionLayout(
				Array.from({length: 5}, () => ({split: 'right' as const, size: null})),
				{width, height},
			).grid.flatMap(row => row.widths.map(w => ({w, h: row.height})));
		};
		const gridSizes2 = async (panes: string[]) =>
			Promise.all(
				[layout.companionViewerPaneId, ...panes].map(async id => paneSize(id)),
			);
		const gridSizes = async () =>
			Promise.all(
				[layout.companionViewerPaneId, ...gridPanes].map(async id =>
					paneSize(id),
				),
			);
		const {w: agentWidth} = await paneSize(layout.agentViewerPaneId);
		await run([
			'resize-pane',
			'-t',
			layout.agentViewerPaneId,
			'-x',
			String(agentWidth - 17),
		]);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(gridPanes);
		expect(await gridSizes()).toStrictEqual(await gridAt(50));
		await run(['resize-window', '-t', pane, '-y', '37']);
		await reconcilePaneLayout(viewer, layout, false, tmuxRun);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(gridPanes);
		expect(await gridSizes()).toStrictEqual(await gridAt(37));

		// Another space's splits move the frames already running into their
		// arrangement, each frame showing its new split, and close the rest.
		const windows = async () =>
			out('list-windows', '-t', '=fixture:', '-F', '#{window_id}').then(
				listed => listed.split('\n'),
			);
		const windowsBefore = await windows();
		expect(await syncCompanionSplits(viewer, layout, a, {run: tmuxRun})).toBe(
			'applied',
		);
		const moved = companionSplitPaneIds(viewer);
		expect(moved).toStrictEqual(gridPanes.slice(0, 2));
		expect(await paneCount()).toBe(5);
		expect(parkedFramePaneIds(viewer)).toStrictEqual(gridPanes.slice(2));
		expect(await windows()).toStrictEqual(windowsBefore);
		expect(await clientSessions()).toStrictEqual([
			session(a, 'logs'),
			session(a, 'tests'),
		]);
		await until(
			async () =>
				run(['capture-pane', '-p', '-t', moved[0]!]).then(screen =>
					screen.includes('tests'),
				),
			{
				what: "a moved frame to draw its new split's title",
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
			},
		);
		const {h: movedHeight} = await paneSize(moved[0]!);
		expect(movedHeight).toBe(Math.floor((37 * 30) / 100));

		// More splits than shown frames: the parked frames come back too.
		expect(await syncCompanionSplits(viewer, layout, c, {run: tmuxRun})).toBe(
			'applied',
		);
		const refilled = companionSplitPaneIds(viewer);
		expect([...refilled].sort()).toStrictEqual([...gridPanes].sort());
		expect(parkedFramePaneIds(viewer)).toStrictEqual([]);
		expect(refilled.length).toBe(5);
		expect(await windows()).toStrictEqual(windowsBefore);
		expect(await gridSizes2(refilled)).toStrictEqual(
			companionLayout(
				Array.from({length: 5}, () => ({split: 'right' as const, size: null})),
				{
					width: (await measureCompanionColumnWidth(layout, tmuxRun))!,
					height: 37,
				},
			).grid.flatMap(row => row.widths.map(w => ({w, h: row.height}))),
		);

		// A split closing frees no other frame: the rest stay, none is parked
		// and none starts, even before the closed one's frame has exited.
		await innerTmux('kill-session', '-t', `=${session(c, 'g2')}:`);
		expect(await syncCompanionSplits(viewer, layout, c, {run: tmuxRun})).toBe(
			'applied',
		);
		expect(companionSplitPaneIds(viewer)).toStrictEqual(
			refilled.filter((_, index) => index !== 1),
		);
		expect(parkedFramePaneIds(viewer)).toStrictEqual([]);

		// A TUI that's gone leaves its parked frames; the next one removes them.
		await run([
			'new-session',
			'-d',
			'-s',
			'pappardelle_parked-999999',
			'sleep 600',
		]);
		// A repo whose name starts like a parking session keeps its TUI.
		await run(['new-session', '-d', '-s', 'pappardelle-parked-x', 'sleep 600']);
		await removeStaleParking(tmuxRun);
		const sessions = await out('list-sessions', '-F', '#{session_name}');
		const parkingSessions = sessions
			.split('\n')
			.filter(name => name.includes('parked-'));
		expect(parkingSessions.sort()).toStrictEqual(
			['pappardelle-parked-x', parkingSession].sort(),
		);

		// The companion pane closes when the shell left in it exits, and its
		// splits close with it.
		await run(['kill-pane', '-t', layout.companionViewerPaneId]);
		expect(await syncCompanionSplits(viewer, layout, a, {run: tmuxRun})).toBe(
			'no-pane',
		);
		expect(companionSplitPaneIds(viewer)).toStrictEqual([]);
		expect(await paneCount()).toBe(2);
	},
);
