// `pappardelle companion` against a real tmux server. The server runs on its
// own socket in a short temp directory, never the user's servers, and is
// killed through that socket only.
import {expect, beforeAll} from 'bun:test';
import {
	hasTmux,
	syncTmuxRunnerOn,
	tmuxStdoutOn,
	tmuxTest,
} from '../test/helpers/tmux-test.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import type {CompanionPanes} from './backend-port.ts';
import {
	closeCompanionPane,
	CompanionError,
	listCompanion,
	readCompanionPane,
	resizeCompanionPane,
	runInCompanion,
	sendCompanionKeys,
} from './companion.ts';
import {tmuxCompanionPanes} from './tmux-companion-panes.ts';
import {testTmuxState} from '../test/helpers/state.ts';
import {killProcessesNaming} from '../test/helpers/processes.ts';
import {fileTeardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {REAL_TMUX_TIMEOUT_MS, until} from '../test/helpers/wait.ts';

const cleanup = fileTeardown();
const dir = tempDir('pc-', cleanup);
const socket = `${dir}/s`;
const runner = syncTmuxRunnerOn(socket);
const tmux = tmuxStdoutOn(socket);
cleanup(() => {
	runner(['kill-server']);
	killProcessesNaming(socket);
});

// The launch wrapper starts $SHELL -ic; keep it from sourcing the user's zshrc.
process.env['SHELL'] = '/bin/sh';

const SPACE = {repo: 'itest', key: 'KEY-1'};
const COMPANION = 'companion-itest-KEY-1';
const AGENT = 'agent-itest-KEY-1';

const panesOf = (session: string) =>
	tmux('list-panes', '-s', '-t', `=${session}:`, '-F', '#{pane_id}').split(
		'\n',
	);

beforeAll(() => {
	if (!hasTmux) return;
	tmux(
		'new-session',
		'-d',
		'-s',
		COMPANION,
		'-x',
		'120',
		'-y',
		'40',
		'-c',
		dir,
		'cat',
	);
	tmux('new-session', '-d', '-s', AGENT, '-c', dir, 'sleep 600');
});

let panes: CompanionPanes;
beforeAll(async () => {
	const state = await testTmuxState({
		cleanup,
		repo: 'itest',
		spaces: ['KEY-1'],
	});
	panes = tmuxCompanionPanes({
		spaces: state.spaces,
		run: runner,
	});
});

const sessions = () =>
	tmux('list-sessions', '-F', '#{session_name}').split('\n');
const SIDE = `${COMPANION}~side`;

tmuxTest('companion verbs on a real tmux server', async () => {
	const agentPanes = panesOf(AGENT);
	const agentPid = () =>
		tmux('display-message', '-p', '-t', `=${AGENT}:`, '#{pane_pid}');
	const agentPidBefore = agentPid();

	expect(
		await runInCompanion(panes, SPACE, {
			pane: 'side',
			split: 'down',
			size: '30%',
			command: 'sleep 600',
		}),
	).toStrictEqual({kind: 'created'});
	expect(sessions().includes(SIDE)).toBe(true);
	expect(panesOf(COMPANION).length).toBe(1);

	// Running the same pane again replaces it instead of adding a split.
	const again = await runInCompanion(panes, SPACE, {
		pane: 'side',
		split: 'right',
		command: 'sleep 601',
	});
	expect(again).toStrictEqual({kind: 'restarted', replaced: false});
	expect(sessions().filter(name => name.startsWith(COMPANION)).length).toBe(2);
	const side = async () => {
		const listed = await listCompanion(panes, SPACE);
		return listed.find(p => p.name === 'side')!;
	};
	expect(await side()).toMatchObject({split: 'down', size: '30%'});
	let sideCommand = '';
	await until(
		async () => {
			const pane = await side();
			sideCommand = pane.startCommand;
			return sideCommand.includes('sleep 601');
		},
		{frame: () => sideCommand, timeoutMs: REAL_TMUX_TIMEOUT_MS},
	);
	expect(
		tmux('display-message', '-p', '-t', `=${SIDE}:`, '#{pane_current_path}'),
	).toBe(dir);

	await sendCompanionKeys(panes, SPACE, {
		pane: 'main',
		text: 'hello-companion',
		keys: [],
		enter: true,
	});
	let mainText = '';
	await until(
		async () => {
			mainText = await readCompanionPane(panes, SPACE, {
				pane: 'main',
				lines: 20,
			});
			return mainText.includes('hello-companion');
		},
		{frame: () => mainText, timeoutMs: REAL_TMUX_TIMEOUT_MS},
	);

	await resizeCompanionPane(panes, SPACE, {pane: 'side', size: 5});
	const resized = await side();
	expect(resized.size).toBe(5);

	await rejectionOf(closeCompanionPane(panes, SPACE, 'main'), CompanionError);
	await closeCompanionPane(panes, SPACE, 'side');
	expect(sessions().includes(SIDE)).toBe(false);
	expect(panesOf(COMPANION).length).toBe(1);

	expect(panesOf(AGENT)).toStrictEqual(agentPanes);
	expect(agentPid(), "the agent's process was left running").toBe(
		agentPidBefore,
	);
});
