import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {expect, test} from 'bun:test';
import {fakeWindow} from '../test/helpers/fake-herdr-window.ts';
import {
	terminalCore,
	type FakeTerminal,
} from '../test/helpers/fake-terminal-core.ts';
import {fakeHerdr} from '../test/helpers/fake-herdr.ts';
import {
	hostContract,
	INPUTS,
	readySession,
	type HostHarness,
} from '../test/helpers/host-contract.ts';
import {testTmuxSpaces} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import type {
	LayoutSession,
	ShowRequest,
	SpaceRef,
	StartPolicy,
	TerminalRuntime,
} from './backend-port.ts';
import {createBackend, readBackendEnv, type BackendDeps} from './backends.ts';
import {
	MAIN_PANE,
	MIN_MAIN_PANE,
	splitSessionName,
} from './companion-splits.ts';
import {getRepoName} from './config.ts';
import {showSpace} from './show-space.ts';
import type {AppCli} from './herdr/app.ts';
import {HERDR_GLANCE_INTERVAL_MS, herdrLayoutHost} from './herdr/herdr-host.ts';
import {failed} from './herdr/failure.ts';
import type {HerdrNode} from './herdr/layout.ts';
import type {HerdrRpc} from './herdr/rpc.ts';
import {terminalName, VIEWER_ROLE_LABEL, type Core} from './herdr/terminals.ts';
import type {Geometry} from './layout-plan.ts';
import {sessionNamesFor} from './space-identity.ts';
import {clearCurrentlyViewingSpace, type AsyncTmuxRunner} from './tmux.ts';
import {tmuxLayoutSession} from './tmux-host.ts';
import {tmuxRuntime} from './tmux-runtime.ts';
import type {TuiMarker} from './tui-marker.ts';
import {answering} from '../test/helpers/process-outcome.ts';

const space: SpaceRef = {repo: 'hcrepo', key: 'HC-1'};

function startingRequest(): ShowRequest {
	const cwd = tempDir('host-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd, env: {}},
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

/** A space whose programs cannot start, as with a profile that does not exist. */
function failingRequest(): ShowRequest {
	const refused: StartPolicy = {
		kind: 'start',
		prepare: async () => ({kind: 'failed', reason: 'no agent profile nosuch'}),
	};
	return {
		start: async () => ({
			agent: refused,
			companion: refused,
			title: () => 'agent · HC-2',
		}),
	};
}

/** A backend whose tmux, if anything reached it, fails the test. */
async function herdrDeps(
	core: Core,
	herdr: HerdrRpc,
	herdrApp: AppCli,
): Promise<BackendDeps> {
	return {
		env: await readBackendEnv({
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
		connectCore: () => ({
			call: async (method, params) => core.call(method, params),
			close() {},
			onNotification: () => unreachable('a host watches no reports'),
			onDrop: () => unreachable('a host watches no reports'),
		}),
		herdr,
		herdrApp,
	};
}

/**
 * The Herdr window's rail and the panes it splits come with terminals of
 * their own: the window's `t1` and the next ones it makes.
 */
async function windowCore() {
	return terminalCore(
		['rail', ...Array.from({length: 15}, (_, index) => `pane-${index}`)].map(
			name => ({
				name,
				cwd: '/',
				state: 'live' as const,
				labels: {},
			}),
		),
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
		await herdrDeps(core, herdr.rpc, async () =>
			unreachable('no Herdr window'),
		),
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
		await herdrDeps(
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
	// No client found by an earlier test's show, which would skip the start.
	clearCurrentlyViewingSpace();
	const state = await testTmuxSpaces(getRepoName(), [key]);
	const calls: string[][] = [];
	// Every session exists and both viewers have a client attached.
	const run: AsyncTmuxRunner = answering(async args => {
		calls.push(args);
		const read = args.indexOf('display-message');
		if (read !== -1)
			return args[read + 3] === '%1' ? '/dev/agent' : '/dev/companion';
		if (args.includes('list-clients')) return '/dev/agent\n/dev/companion\n';
		return '';
	});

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
				parkingSession: 'pappardelle_parked-1',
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
	const existing: StartPolicy = {
		kind: 'existing-only',
		because: 'invalid-config',
	};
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
		await herdrDeps(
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

test('herdr-app: a show the window dropped is sent again until the terminal is drawn', async () => {
	const {core} = await windowCore();
	const window = fakeWindow(new Set(), {droppedShows: 2});
	const backend = createBackend(
		'herdr-app',
		await herdrDeps(
			window.core(core),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	const session = await readySession(backend.layout);

	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(window.showing.size).toBe(2);
});

for (const name of ['herdr', 'herdr-app'] as const) {
	test(`${name}: a rail is laid out, shows, focuses, resizes and quits without tmux`, async () => {
		const {core} = name === 'herdr' ? await terminalCore() : await windowCore();
		const window = fakeWindow();
		const backend = createBackend(
			name,
			await herdrDeps(window.core(core), fakeHerdr().rpc, window.cli),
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

// Neither herdr host can rerun the rail in its pane, and an update that left
// the viewers up would leave them on a rail that is gone.
test('herdr: an update closes the viewers for the person to start the rail again', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());

	expect(await session.relaunch('pappardelle')).toEqual({kind: 'closed'});
	expect(herdr.railTab().map(pane => pane.label)).toEqual(['rail']);
});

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

// Typing into a viewer left on the space shown before would reach the wrong
// agent.
test('herdr: a space that cannot be shown leaves no viewer on the space shown before', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());

	const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
	const shown = await showSpace(session, other, failingRequest());
	expect(shown.kind).toBe('failed');

	expect(herdr.typed).toEqual([]);
	const tab = herdr.railTab();
	expect(tab.map(pane => pane.label)).toEqual(['rail', 'agent', 'companion']);
	expect(tab[1]!.command?.join(' ')).toContain('HC-2 could not be shown');
	expect(tab[1]!.command?.join(' ')).toContain('nosuch');
	expect(tab[2]!.command?.[0]).not.toBe('hc');
});

test('herdr-app: a space that cannot be shown leaves no viewer on the space shown before', async () => {
	const {core} = await windowCore();
	const window = fakeWindow();
	const backend = createBackend(
		'herdr-app',
		await herdrDeps(
			window.core(core),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const [, agent, companion] = window.panes();
	const before = [window.showing.get(agent!), window.showing.get(companion!)];

	const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
	const shown = await showSpace(session, other, failingRequest());
	expect(shown.kind).toBe('failed');

	const after = [window.showing.get(agent!), window.showing.get(companion!)];
	for (const [index, address] of after.entries()) {
		expect(address).toBeDefined();
		expect(address).not.toBe(before[index]);
		const shownThere = await core.call<{labels: Record<string, string>}>(
			'terminal.get',
			{terminal: address},
		);
		expect(shownThere.ok && shownThere.value.labels[VIEWER_ROLE_LABEL]).toBe(
			'message',
		);
	}

	// A space shown again ends the messages.
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	const messages = await core.call<{terminals: unknown[]}>('terminal.list', {
		labels: {[VIEWER_ROLE_LABEL]: 'message'},
	});
	expect(messages.ok && messages.value.terminals).toEqual([]);
});

/** A space whose agent starts and whose companion cannot. */
function agentOnlyRequest(): ShowRequest {
	const started = startingRequest();
	return {
		start: async () => ({
			...(await started.start()),
			companion: {
				kind: 'start',
				prepare: async () => ({kind: 'failed', reason: 'no companion here'}),
			},
		}),
	};
}

// Typing into a companion viewer left on the space shown before would reach
// that space's companion.
test('herdr: a space whose companion did not start leaves no companion viewer on the space shown before', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());

	const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
	expect(await session.show(other, agentOnlyRequest())).toEqual({
		kind: 'shown',
	});

	const companion = herdr.railTab().find(pane => pane.label === 'companion')!;
	expect(companion.command?.[0]).not.toBe('hc');
	expect(companion.command?.join(' ')).toContain(
		'HC-2 has no companion running',
	);
});

test('herdr-app: a space whose companion did not start leaves no companion viewer on the space shown before', async () => {
	const {core} = await windowCore();
	const window = fakeWindow();
	const backend = createBackend(
		'herdr-app',
		await herdrDeps(
			window.core(core),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const companion = window.panes()[2];

	const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
	expect(await session.show(other, agentOnlyRequest())).toEqual({
		kind: 'shown',
	});

	const shownThere = await core.call<{labels: Record<string, string>}>(
		'terminal.get',
		{terminal: window.showing.get(companion!)},
	);
	expect(shownThere.ok && shownThere.value.labels[VIEWER_ROLE_LABEL]).toBe(
		'message',
	);
});

test('herdr-app: a companion shown in its pane stays there when a later lookup of it fails', async () => {
	const {core} = await windowCore();
	const window = fakeWindow();
	const companionName = terminalName(
		sessionNamesFor(space.key, space.repo).companion,
	);
	const flaky: Core = {
		async call<T>(method: string, params: Record<string, unknown> = {}) {
			const answer = await core.call<T>(method, params);
			const address = answer.ok
				? (answer.value as {address?: string}).address
				: undefined;
			// Once the window shows the companion, asking hc for it fails.
			if (
				method === 'terminal.get' &&
				params['terminal'] === companionName &&
				address !== undefined &&
				[...window.showing.values()].includes(address)
			)
				return failed<T>({
					kind: 'transport',
					transport: 'timeout',
					source: 'core',
					call: method,
					message: 'timed out',
					hint: null,
				});
			return answer;
		},
	};
	const backend = createBackend(
		'herdr-app',
		await herdrDeps(
			window.core(flaky),
			async () => unreachable('no herdr'),
			window.cli,
		),
	);
	const session = await readySession(backend.layout);
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});

	const companion = window.panes()[2]!;
	const shownThere = await core.call<{labels: Record<string, string>}>(
		'terminal.get',
		{terminal: window.showing.get(companion)},
	);
	expect(shownThere.ok && shownThere.value.labels[VIEWER_ROLE_LABEL]).not.toBe(
		'message',
	);
	expect(shownThere.ok && shownThere.value.labels['pappardelle.kind']).toBe(
		'companion',
	);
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

/** A herdr rail laid out in the fake tab, looking at its tab every few ms. */
async function glancingSession() {
	const {core} = await terminalCore();
	const herdr = fakeHerdr();
	const backend = createBackend(
		'herdr',
		await herdrDeps(core, herdr.rpc, async () =>
			unreachable('no Herdr window'),
		),
	);
	const {herdr: place} = await readBackendEnv({
		HERDR_PANE_ID: 'h0',
		HERDR_TAB_ID: 'tab1',
		HERDR_WORKSPACE_ID: 'ws1',
	});
	const host = herdrLayoutHost({
		place,
		runtime: backend.runtime,
		rpc: herdr.rpc,
		core,
		tuiMarker: {read: () => unreachable('the rail is not entered')},
		startServer: async () => unreachable('the herdr server runs'),
		attachClient: () => unreachable('the rail is not entered'),
		cwd: '/',
		glanceIntervalMs: 5,
	});
	const session = await readySession(host);
	let relayouts = 0;
	const stop = session.watch({
		focus() {},
		resync() {},
		relayout() {
			relayouts++;
		},
	});
	teardown(stop);
	// Long enough for many glances.
	const relaid = async () => {
		const before = relayouts;
		await Bun.sleep(100);
		return relayouts > before;
	};

	return {herdr, session, relaid};
}

// herdr says nothing to the rail when the tab narrows by a column its own
// pane does not lose.
test('herdr: the tab narrowing past stacking lays the panes out again though the rail keeps its width', async () => {
	const {herdr, session, relaid} = await glancingSession();
	expect(await relaid()).toBe(false);

	herdr.resize(89, 50);
	expect(await relaid()).toBe(true);
	const reconciled = await session.reconcile(false, INPUTS);
	expect(reconciled.kind === 'reconciled' && reconciled.plan.stacked).toBe(
		true,
	);
});

test('herdr: a viewer that closed when its terminal ended is made again, and the space shown again', async () => {
	const {herdr, session, relaid} = await glancingSession();
	await session.show(space, startingRequest());
	const agent = herdr.railTab().find(pane => pane.label === 'agent')!;

	herdr.exit(agent.id);
	expect(await relaid()).toBe(true);
	const reconciled = await session.reconcile(false, INPUTS);
	expect(reconciled.kind === 'reconciled' && reconciled.rebuilt).toBe(true);
	expect(herdr.railTab().map(pane => pane.label)).toEqual([
		'rail',
		'agent',
		'companion',
	]);

	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(herdr.railTab()[1]!.command).toEqual(agent.command);
});

async function enteringHost(
	herdr: ReturnType<typeof fakeHerdr>,
	runtime: TerminalRuntime,
	marker: TuiMarker | null,
	env: NodeJS.ProcessEnv,
) {
	const {herdr: place} = await readBackendEnv(env);
	return herdrLayoutHost({
		place,
		runtime,
		rpc: herdr.rpc,
		core: {call: async () => unreachable('no space is shown')},
		tuiMarker: {read: () => marker},
		startServer: async () => unreachable('the herdr server runs'),
		attachClient: () => ({kind: 'exited', code: 0}),
		cwd: '/',
		glanceIntervalMs: HERDR_GLANCE_INTERVAL_MS,
	});
}

const LAUNCH = {
	command: 'pappardelle',
	cwd: '/',
	laidOut: true,
	resumeReport: null,
};

/** The pid of a process that has exited. */
function deadPid(): number {
	return Bun.spawnSync(['true']).pid;
}

test('herdr: entered from inside tmux, the rail is started in a herdr workspace', async () => {
	const {herdr, backend} = await herdrBackend();
	const host = await enteringHost(herdr, backend.runtime, null, {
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
	const revived = await enteringHost(
		dead.herdr,
		dead.backend.runtime,
		{
			pid: deadPid(),
			cliPath: '/',
			sha: 'x',
			paneId: 'h0',
			startedAt: 0,
			backendEnv: null,
		},
		{},
	);
	expect(await revived.enter({...LAUNCH, repo: 'repo'})).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	expect(dead.herdr.typed).toEqual([{pane: 'h0', method: 'pane.send_input'}]);
	expect(dead.herdr.workspaces).toHaveLength(1);

	const live = await herdrBackend();
	const running = await enteringHost(
		live.herdr,
		live.backend.runtime,
		{
			pid: process.pid,
			cliPath: '/',
			sha: 'x',
			paneId: 'h0',
			startedAt: 0,
			backendEnv: null,
		},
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
			await herdrDeps(
				core,
				async () => unreachable('no herdr'),
				fakeWindow().cli,
			),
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
		await herdrDeps(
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

/** What a host shows of a space's companion: what each of its panes attaches to, and how big it is. */
type SplitHost = {
	session: LayoutSession;
	runtime: TerminalRuntime;
	terminals: FakeTerminal[];
	/** The run the companion viewer shows. */
	companion: () => string | null;
	/** Each split viewer: the run it shows and its cells. */
	splits: () => Array<{address: string; cells: Geometry}>;
	/** The companion viewer's cells. */
	companionCells: () => Geometry | null;
	/** A new rail over the same screen, as after a restart. */
	relaunch: () => Promise<LayoutSession>;
	/** The companion viewer's program exited, as `hc attach` does when its run ends. */
	viewerExited: () => void;
};

/** Each pane's cells in a herdr tab `area` big: its share of the tab, less its border. */
function herdrCells(
	node: HerdrNode,
	area: Geometry,
	cells = new Map<string, Geometry>(),
): Map<string, Geometry> {
	if (node.type === 'pane') {
		cells.set(node.pane_id ?? '', {cols: area.cols - 3, rows: area.rows - 2});
		return cells;
	}

	const along = node.direction === 'right' ? 'cols' : 'rows';
	const first = Math.round(area[along] * node.ratio);
	herdrCells(node.first, {...area, [along]: first}, cells);
	herdrCells(node.second, {...area, [along]: area[along] - first}, cells);
	return cells;
}

const splitHosts = {
	async herdr(): Promise<SplitHost> {
		const {core, terminals} = await terminalCore();
		const herdr = fakeHerdr();
		const make = async () =>
			createBackend(
				'herdr',
				await herdrDeps(core, herdr.rpc, async () =>
					unreachable('no Herdr window'),
				),
			);
		const backend = await make();
		const root = () => herdr.tabs.find(tab => tab.id === 'tab1')!.root;
		const attached = (label: string) =>
			herdr
				.railTab()
				.filter(pane => pane.label === label && pane.command?.[0] === 'hc');
		return {
			session: await readySession(backend.layout),
			runtime: backend.runtime,
			terminals,
			companion: () => attached('companion')[0]?.command?.[2] ?? null,
			companionCells() {
				const pane = attached('companion')[0];
				return pane
					? (herdrCells(root(), {cols: 200, rows: 50}).get(pane.id) ?? null)
					: null;
			},
			splits() {
				const cells = herdrCells(root(), {cols: 200, rows: 50});
				return attached('split').map(pane => ({
					address: pane.command![2]!,
					cells: cells.get(pane.id)!,
				}));
			},
			async relaunch() {
				const {layout} = await make();
				return readySession(layout);
			},
			viewerExited() {
				herdr.exit(attached('companion')[0]!.id);
			},
		};
	},

	async 'herdr-app'(): Promise<SplitHost> {
		const {core, terminals} = await windowCore();
		const window = fakeWindow();
		const make = async () =>
			createBackend(
				'herdr-app',
				await herdrDeps(
					window.core(core),
					async () => unreachable('no herdr'),
					window.cli,
				),
			);
		const backend = await make();
		const role = (pane: string) =>
			terminals.find(terminal => terminal.address === window.ownTerminal(pane))
				?.labels[VIEWER_ROLE_LABEL];
		return {
			session: await readySession(backend.layout),
			runtime: backend.runtime,
			terminals,
			companion() {
				const pane = window.panes().find(id => role(id) === 'companion');
				return pane ? (window.showing.get(pane) ?? null) : null;
			},
			companionCells() {
				const pane = window.panes().find(id => role(id) === 'companion');
				return pane ? (window.cells().get(pane) ?? null) : null;
			},
			splits() {
				const cells = window.cells();
				return window
					.panes()
					.filter(pane => role(pane) === 'split')
					.map(pane => ({
						address: window.showing.get(pane) ?? '',
						cells: cells.get(pane)!,
					}));
			},
			async relaunch() {
				const {layout} = await make();
				return readySession(layout);
			},
			viewerExited() {},
		};
	},
};

/** The live run of `space`'s companion pane `name` (`main` for the companion itself). */
function liveRun(terminals: FakeTerminal[], name: string, of = space): string {
	const {companion} = sessionNamesFor(of.key, of.repo);
	const session =
		name === MAIN_PANE ? companion : splitSessionName(companion, name);
	return terminals.find(
		terminal =>
			terminal.name === terminalName(session) && terminal.state === 'live',
	)!.address;
}

async function syncedSplits(host: SplitHost, of = space) {
	return host.session.syncSplits(
		of,
		await host.runtime.companionPanes.list(of),
	);
}

for (const name of ['herdr', 'herdr-app'] as const) {
	test(`${name}: two splits show in two panes at their sizes, and a closed one leaves one`, async () => {
		const host = await splitHosts[name]();
		const {session, runtime, terminals} = host;
		await session.show(space, startingRequest());
		const panes = runtime.companionPanes;
		await panes.run(space, 'logs', {
			command: 'tail',
			split: 'down',
			size: 10,
			origin: 'request',
		});
		await panes.run(space, 'tests', {
			command: 'top',
			split: 'right',
			size: 20,
			origin: 'request',
		});

		expect(await syncedSplits(host)).toEqual({kind: 'applied'});
		const shown = host.splits();
		const of = (pane: string) =>
			shown.find(split => split.address === liveRun(terminals, pane))!;
		expect(shown).toHaveLength(2);
		expect(Math.abs(of('logs').cells.rows - 10)).toBeLessThanOrEqual(1);
		expect(Math.abs(of('tests').cells.cols - 20)).toBeLessThanOrEqual(1);

		await panes.close(space, 'logs');
		expect(await syncedSplits(host)).toEqual({kind: 'applied'});
		expect(host.splits().map(split => split.address)).toEqual([
			liveRun(terminals, 'tests'),
		]);
	});

	// Splits left up would stand beside another space's companion.
	test(`${name}: a show whose splits cannot be listed leaves none of the space shown before`, async () => {
		const host = await splitHosts[name]();
		const {session, runtime} = host;
		await session.show(space, startingRequest());
		await runtime.companionPanes.run(space, 'logs', {
			command: 'tail',
			split: 'down',
			origin: 'request',
		});
		expect(await syncedSplits(host)).toEqual({kind: 'applied'});
		expect(host.splits()).toHaveLength(1);

		runtime.companionPanes.list = async () => ({
			kind: 'unavailable',
			reason: 'the core did not answer',
		});
		const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
		expect(await session.show(other, startingRequest())).toEqual({
			kind: 'shown',
		});
		expect(host.splits()).toEqual([]);
	});

	// tmux keeps main this wide whatever the split asks for; the window's
	// frames around each pane must not take it below that.
	test(`${name}: a split bigger than the column leaves main as wide as tmux would`, async () => {
		const host = await splitHosts[name]();
		await host.session.show(space, startingRequest());
		await host.runtime.companionPanes.run(space, 'logs', {
			command: 'tail',
			split: 'right',
			size: 500,
			origin: 'request',
		});

		expect(await syncedSplits(host)).toEqual({kind: 'applied'});
		const main = host.companionCells()!.cols;
		expect(main).toBeGreaterThanOrEqual(MIN_MAIN_PANE.width);
		expect(main).toBeLessThanOrEqual(MIN_MAIN_PANE.width + 1);
	});

	test(`${name}: a restarted main and split are shown as they run anew`, async () => {
		const host = await splitHosts[name]();
		const {session, runtime, terminals} = host;
		await session.show(space, startingRequest());
		const panes = runtime.companionPanes;
		await panes.run(space, 'logs', {
			command: 'tail',
			split: 'down',
			origin: 'request',
		});
		await syncedSplits(host);
		const before = liveRun(terminals, MAIN_PANE);

		expect(
			await panes.run(space, MAIN_PANE, {
				command: 'top',
				split: 'down',
				origin: 'request',
			}),
		).toEqual({kind: 'restarted', replaced: true});
		expect(
			await panes.run(space, 'logs', {
				command: 'less',
				split: 'down',
				origin: 'request',
			}),
		).toEqual({kind: 'restarted', replaced: true});
		host.viewerExited();

		expect(await syncedSplits(host)).toEqual({kind: 'applied'});
		expect(host.companion()).not.toBe(before);
		expect(host.companion()).toBe(liveRun(terminals, MAIN_PANE));
		expect(host.splits().map(split => split.address)).toEqual([
			liveRun(terminals, 'logs'),
		]);
	});

	test(`${name}: switching spaces shows the splits of the space shown`, async () => {
		const host = await splitHosts[name]();
		const {session, runtime, terminals} = host;
		const other: SpaceRef = {repo: space.repo, key: 'HC-2'};
		await session.show(other, startingRequest());
		await session.show(space, startingRequest());
		await runtime.companionPanes.run(space, 'logs', {
			command: 'tail',
			split: 'down',
			origin: 'request',
		});
		await syncedSplits(host);

		await session.show(other, startingRequest());
		expect(host.splits()).toEqual([]);
		await session.show(space, startingRequest());
		expect(host.splits().map(split => split.address)).toEqual([
			liveRun(terminals, 'logs'),
		]);
	});

	test(`${name}: a new rail closes the split viewers an earlier one left`, async () => {
		const host = await splitHosts[name]();
		await host.session.show(space, startingRequest());
		await host.runtime.companionPanes.run(space, 'logs', {
			command: 'tail',
			split: 'down',
			origin: 'request',
		});
		await syncedSplits(host);
		expect(host.splits()).toHaveLength(1);

		await host.relaunch();
		expect(host.splits()).toEqual([]);
	});
}

test('herdr: a tab narrowed past the stacking width is laid out again, rail over agent', async () => {
	const {herdr, backend} = await herdrBackend();
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const direction = () => {
		const {root} = herdr.tabs.find(tab => tab.id === 'tab1')!;
		return root.type === 'split' ? root.direction : null;
	};
	expect(direction()).toBe('right');

	herdr.resize(80, 50);
	const reconciled = await session.reconcile(false, INPUTS);

	expect(reconciled.kind === 'reconciled' && reconciled.rebuilt).toBe(true);
	expect(direction()).toBe('down');
	expect(herdr.railTab().map(pane => pane.label)).toEqual(['rail', 'agent']);
});
