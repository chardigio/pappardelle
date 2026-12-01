import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {expect, test} from 'bun:test';
import {fakeWindow} from '../test/helpers/fake-herdr-window.ts';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {fakeHerdr} from '../test/helpers/fake-herdr.ts';
import {
	hostContract,
	INPUTS,
	readySession,
	type HostHarness,
} from '../test/helpers/host-contract.ts';
import {testTmuxSpaces} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import type {
	ShowRequest,
	SpaceRef,
	StartPolicy,
	TerminalRuntime,
} from './backend-port.ts';
import {createBackend, readBackendEnv, type BackendDeps} from './backends.ts';
import {getRepoName} from './config.ts';
import type {AppCli} from './herdr/app.ts';
import {herdrLayoutHost} from './herdr/herdr-host.ts';
import type {HerdrRpc} from './herdr/rpc.ts';
import type {Core} from './herdr/terminals.ts';
import type {AsyncTmuxRunner} from './tmux.ts';
import {tmuxLayoutSession} from './tmux-host.ts';
import {tmuxRuntime} from './tmux-runtime.ts';
import type {TuiMarker} from './tui-marker.ts';

const space: SpaceRef = {repo: 'hcrepo', key: 'HC-1'};

function startingRequest(): ShowRequest {
	const cwd = tempDir('host-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {argv: ['sleep', '600'], cwd, env: {}},
		}),
	};
	return {
		label: 'agent · HC-1',
		start: async () => ({
			agent: start,
			companion: start,
			title: () => 'agent · HC-1',
		}),
	};
}

/** A backend whose tmux, if anything reached it, fails the test. */
function herdrDeps(core: Core, herdr: HerdrRpc, herdrApp: AppCli): BackendDeps {
	return {
		env: readBackendEnv({
			HERDR_PANE_ID: 'h0',
			HERDR_TAB_ID: 'tab1',
			HERDR_WORKSPACE_ID: 'ws1',
			HC_TERMINAL_ID: 't1',
		}),
		identities: {
			get: () => unreachable('herdr names terminals by key'),
			list: () => unreachable('herdr names terminals by key'),
		},
		tuiMarker: {read: () => unreachable('the rail is not entered')},
		tmux: {
			inner: () => unreachable('herdr runs no tmux'),
			outer: () => unreachable('herdr runs no tmux'),
			run: async () => unreachable('herdr runs no tmux'),
			status: readStatus(),
		},
		connectCore: () => core,
		herdr,
		herdrApp,
	};
}

/** The Herdr window's rail and the two panes it splits come with terminals of their own. */
async function windowCore() {
	return terminalCore(
		['rail', 'pane-a', 'pane-b'].map(name => ({
			name,
			cwd: '/',
			state: 'live' as const,
			labels: {},
		})),
	);
}

/** How many viewers were made running `hc attach`. */
const attaches = (herdr: ReturnType<typeof fakeHerdr>) =>
	herdr.calls.filter(
		call =>
			call.method === 'layout.apply' &&
			(call.params['root'] as {command?: string[]}).command?.[0] === 'hc',
	).length;

async function herdrBackend() {
	const {core} = await terminalCore();
	const herdr = fakeHerdr();
	const backend = createBackend(
		'herdr',
		herdrDeps(core, herdr.rpc, async () => unreachable('no Herdr window')),
	);
	return {herdr, backend};
}

hostContract('herdr', async (): Promise<HostHarness> => {
	const {herdr, backend} = await herdrBackend();
	return {
		session: await readySession(backend.layout),
		runtime: backend.runtime,
		space,
		request: startingRequest(),
		viewerTargets: () => attaches(herdr),
	};
});

hostContract('herdr-app', async (): Promise<HostHarness> => {
	const {core} = await windowCore();
	const window = fakeWindow();
	const backend = createBackend(
		'herdr-app',
		herdrDeps(
			window.core(core),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	return {
		session: await readySession(backend.layout),
		runtime: backend.runtime,
		space,
		request: startingRequest(),
		viewerTargets: () =>
			window.commands.filter(command => command[0] === 'terminal.show').length,
	};
});

hostContract('tmux', async (): Promise<HostHarness> => {
	const key = 'HC-TMUX';
	const state = await testTmuxSpaces(getRepoName(), [key]);
	const calls: string[][] = [];
	// Every session exists and both viewers have a client attached.
	const run: AsyncTmuxRunner = async args => {
		calls.push(args);
		const read = args.indexOf('display-message');
		if (read !== -1)
			return args[read + 3] === '%1' ? '/dev/agent' : '/dev/companion';
		if (args.includes('list-clients')) return '/dev/agent\n/dev/companion\n';
		return '';
	};

	const runtime = tmuxRuntime({
		identities: state.daos.spaceIdentities,
		runners: {
			inner: () => unreachable('the inner server is reached through run'),
			outer: () => unreachable('no outer server is asked'),
			run,
		},
		place: OUTSIDE_TMUX,
		status: readStatus(),
	});
	const session = tmuxLayoutSession(
		{listPaneId: '%0', agentViewerPaneId: '%1', companionViewerPaneId: '%2'},
		{
			repo: state.repo,
			closeLayout: {
				currentSession: () => unreachable('the layout is not closed'),
				killSession: () => unreachable('the layout is not closed'),
				layoutTmux: () => unreachable('the layout is not closed'),
				splitPanes: () => [],
			},
			relaunch: {
				tmux: () => unreachable('the rail is not rerun'),
				repoStateRoot: tempDir('host-state-'),
				print: () => unreachable('the rail is not rerun'),
				waitForKey: () => unreachable('the rail is not rerun'),
			},
			railPid: () => undefined,
			socket: null,
			run,
		},
	);
	const existing: StartPolicy = {kind: 'existing-only'};
	return {
		session,
		runtime,
		space: {repo: state.repo, key},
		request: {
			label: `agent · ${key}`,
			start: async () => ({
				agent: existing,
				companion: existing,
				title: () => `agent · ${key}`,
			}),
		},
		viewerTargets: () =>
			calls
				.flat()
				.filter(arg => ['switch-client', 'respawn-pane'].includes(arg)).length,
	};
});

test('herdr-app: a space the window refused to show is not shown, and the next show tries again', async () => {
	const {core} = await windowCore();
	const refuse = new Set(['terminal.show']);
	const window = fakeWindow(refuse);
	const backend = createBackend(
		'herdr-app',
		herdrDeps(
			window.core(core),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	const session = await readySession(backend.layout);
	const request = startingRequest();

	const refused = await session.show(space, request);
	expect(refused.kind).toBe('failed');
	refuse.delete('terminal.show');
	expect(await session.show(space, request)).toEqual({kind: 'shown'});
	const shows = window.commands.filter(
		command => command[0] === 'terminal.show',
	);
	// The refused agent, then the agent and the companion.
	expect(shows.length).toBe(3);
});

for (const name of ['herdr', 'herdr-app'] as const) {
	test(`${name}: a rail is laid out, shows, focuses, resizes and quits without tmux`, async () => {
		const {core} = name === 'herdr' ? await terminalCore() : await windowCore();
		const window = fakeWindow();
		const backend = createBackend(
			name,
			herdrDeps(window.core(core), fakeHerdr().rpc, window.cli),
		);
		const session = await readySession(backend.layout);

		expect(await session.show(space, startingRequest())).toEqual({
			kind: 'shown',
		});
		expect(await session.focus('agent')).toEqual({kind: 'done'});
		const reconciled = await session.reconcile(false, INPUTS);
		expect(reconciled.kind).toBe('reconciled');
		expect(await session.close()).toEqual({kind: 'done'});
	});
}

test('herdr: focus puts the keyboard in the pane asked for', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const agent = herdr.railTab().find(pane => pane.label === 'agent')!.id;

	expect(await session.focus('agent')).toEqual({kind: 'done'});
	expect(herdr.focused()).toBe(agent);
	expect(await session.focus('rail')).toEqual({kind: 'done'});
	expect(herdr.focused()).toBe('h0');
});

test('herdr: switching spaces fast and showing a message types into no pane', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
	for (let shown = 0; shown < 20; shown++) {
		const outcome = await session.show(
			shown % 2 === 0 ? space : other,
			startingRequest(),
		);
		expect(outcome).toEqual({kind: 'shown'});
	}

	expect(await session.showMessage('agent', 'No spaces')).toEqual({
		kind: 'done',
	});

	expect(herdr.typed).toEqual([]);
	const tab = herdr.railTab();
	expect(tab.map(pane => pane.label)).toEqual(['rail', 'agent', 'companion']);
	expect(tab[1]!.command).toContain('No spaces');
	expect(tab[2]!.command?.slice(0, 2)).toEqual(['hc', 'attach']);
});

test('herdr: a viewer whose program exited is made again at the next show', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const agent = herdr.railTab().find(pane => pane.label === 'agent')!;

	herdr.exit(agent.id);
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});

	const tab = herdr.railTab();
	expect(tab.map(pane => pane.label)).toEqual(['rail', 'agent', 'companion']);
	expect(tab[1]!.command).toEqual(agent.command);
});

test('herdr: the rail is sized to the plan, and a replaced viewer keeps its slot', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	const sized = herdr.tabs.find(tab => tab.id === 'tab1')!.root;
	const ratios = (node: typeof sized): number[] =>
		node.type === 'split' ? [node.ratio, ...ratios(node.second)] : [];
	const laidOut = ratios(sized);
	expect(laidOut).toHaveLength(2);
	expect(laidOut.every(ratio => ratio > 0 && ratio < 1)).toBe(true);

	await session.show(space, startingRequest());
	expect(ratios(herdr.tabs.find(tab => tab.id === 'tab1')!.root)).toEqual(
		laidOut,
	);
});

function enteringHost(
	herdr: ReturnType<typeof fakeHerdr>,
	runtime: TerminalRuntime,
	marker: TuiMarker | null,
	env: NodeJS.ProcessEnv,
) {
	return herdrLayoutHost({
		env: readBackendEnv(env),
		runtime,
		rpc: herdr.rpc,
		tuiMarker: {read: () => marker},
		startServer: async () => unreachable('the herdr server runs'),
		attachClient: () => ({kind: 'exited', code: 0}),
		cwd: '/',
	});
}

const LAUNCH = {command: 'pappardelle', cwd: '/', laidOut: true};

/** The pid of a process that has exited. */
function deadPid(): number {
	return Bun.spawnSync(['true']).pid;
}

test('herdr: entered from inside tmux, the rail is started in a herdr workspace', async () => {
	const {herdr, backend} = await herdrBackend();
	const host = enteringHost(herdr, backend.runtime, null, {
		TMUX: '/tmp/tmux-1/default,1,0',
	});

	expect(await host.enter({...LAUNCH, repo: 'elsewhere'})).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	const created = herdr.workspaces.find(
		workspace => workspace.label === 'pappardelle:elsewhere',
	);
	expect(created).toBeDefined();
	const rail = herdr.tabs.find(tab => tab.workspace === created!.workspace_id);
	expect(rail?.root.type === 'pane' && rail.root.command?.at(-1)).toContain(
		'pappardelle',
	);
});

test('herdr: a workspace whose TUI died gets the TUI again in its rail pane, and one whose TUI runs is left alone', async () => {
	const dead = await herdrBackend();
	const revived = enteringHost(
		dead.herdr,
		dead.backend.runtime,
		{pid: deadPid(), cliPath: '/', sha: 'x', paneId: 'h0', startedAt: 0},
		{},
	);
	expect(await revived.enter({...LAUNCH, repo: 'repo'})).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	expect(dead.herdr.typed).toEqual([{pane: 'h0', method: 'pane.send_input'}]);
	expect(dead.herdr.workspaces).toHaveLength(1);

	const live = await herdrBackend();
	const running = enteringHost(
		live.herdr,
		live.backend.runtime,
		{pid: process.pid, cliPath: '/', sha: 'x', paneId: 'h0', startedAt: 0},
		{},
	);
	expect(await running.enter({...LAUNCH, repo: 'repo'})).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	expect(live.herdr.calls.map(call => call.method)).toEqual([
		'workspace.list',
		'workspace.focus',
	]);
});

test('herdr-app: only a pane of the Herdr window enters', async () => {
	for (const [labels, entered] of [
		[{'herdr.space': 'sp1'}, 'refused'],
		[{'herdr.space': 'sp1', 'herdr.tab': 'tb1'}, 'inside'],
	] as const) {
		const {core} = await terminalCore([
			{name: 'rail', cwd: '/', state: 'live', labels: {...labels}},
		]);
		const backend = createBackend(
			'herdr-app',
			herdrDeps(core, async () => unreachable('no herdr'), fakeWindow().cli),
		);
		const outcome = await backend.layout.enter({...LAUNCH, repo: 'repo'});
		expect(outcome.kind).toBe(entered);
	}
});

test('herdr-app: showing spaces and reconciling leave the columns alone and give the rail the keys back', async () => {
	const {core} = await windowCore();
	const window = fakeWindow();
	const backend = createBackend(
		'herdr-app',
		herdrDeps(
			window.core(core),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	const session = await readySession(backend.layout);
	const before = window.commands.length;

	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	// A drag the person made sticks: the window was sized once, at setup.
	const reconciled = await session.reconcile(false, INPUTS);
	expect(reconciled.kind).toBe('reconciled');

	const shows = window.commands.slice(before);
	expect(shows.filter(command => command[0] === 'layout.resize')).toEqual([]);
	// Both viewers draw the space: neither show was lost to the next.
	expect(window.showing.size).toBe(2);
	expect(window.focused()).toBe('p1');
});
