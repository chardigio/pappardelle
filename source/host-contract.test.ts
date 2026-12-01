import {expect, test} from 'bun:test';
import {fakeWindow} from '../test/helpers/fake-herdr-window.ts';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {
	fakeHerdr,
	hostContract,
	INPUTS,
	readySession,
	type HostHarness,
} from '../test/helpers/host-contract.ts';
import {testTmuxSpaces} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import type {ShowRequest, SpaceRef, StartPolicy} from './backend-port.ts';
import {createBackend, readBackendEnv, type BackendDeps} from './backends.ts';
import {getRepoName} from './config.ts';
import type {AppCli} from './herdr/app.ts';
import type {HerdrCli} from './herdr/layout.ts';
import type {Core} from './herdr/terminals.ts';
import type {AsyncTmuxRunner} from './tmux.ts';
import {tmuxLayoutSession} from './tmux-host.ts';
import {tmuxRuntime} from './tmux-runtime.ts';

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
function herdrDeps(core: Core, herdr: HerdrCli, herdrApp: AppCli): BackendDeps {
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

const isAttach = (call: readonly string[]) =>
	call[0] === 'pane' &&
	call[1] === 'run' &&
	Boolean(call[3]?.startsWith('hc attach'));

hostContract('herdr', async (): Promise<HostHarness> => {
	const {core} = await terminalCore();
	const herdr = fakeHerdr();
	const backend = createBackend(
		'herdr',
		herdrDeps(core, herdr.cli, async () => unreachable('no Herdr window')),
	);
	return {
		session: await readySession(backend.layout),
		runtime: backend.runtime,
		space,
		request: startingRequest(),
		viewerTargets: () => herdr.calls.filter(call => isAttach(call)).length,
	};
});

hostContract('herdr-app', async (): Promise<HostHarness> => {
	const {core} = await windowCore();
	const window = fakeWindow();
	const backend = createBackend(
		'herdr-app',
		herdrDeps(core, async () => unreachable('no herdr'), window.cli),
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
			configuredCompanion: null,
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
		herdrDeps(core, async () => unreachable('no herdr'), window.cli),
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
		const backend = createBackend(
			name,
			herdrDeps(core, fakeHerdr().cli, fakeWindow().cli),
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
