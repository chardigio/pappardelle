// The runtime contract against a tmux server of the test's own, on a socket
// under the run's tmpdir.
import {spawnSync} from 'node:child_process';
import {expect, test} from 'bun:test';
import path from 'node:path';
import {companionPanesContract} from '../test/helpers/companion-panes-contract.ts';
import {NOT_FOUND} from '../test/helpers/process-outcome.ts';
import {stopProcessesNaming} from '../test/helpers/processes.ts';
import {runtimeContract} from '../test/helpers/runtime-contract.ts';
import {
	recordIdentities,
	testState,
	testTmuxState,
	TEST_REPO,
	spacesNamedBy,
} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {REAL_TMUX_TIMEOUT_MS} from '../test/helpers/wait.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import type {SpaceRef, StartPolicy} from './backend-port.ts';
import {createBackend, readSettings, type BackendDeps} from './backends.ts';
import {runStatusTmux} from './program-status-monitor.ts';
import {
	defaultInnerTmuxRunner,
	defaultOuterTmuxRunner,
	type AsyncTmuxRunner,
} from './tmux.ts';
import {tmuxRuntime} from './tmux-runtime.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';

/** tmux as it fails when it is not installed. */
const missingTmux: AsyncTmuxRunner = async () => tmuxResult(NOT_FOUND);

async function tmuxHarness() {
	const root = tempDir('tmux-runtime-');
	const socket = path.join(root, 's');
	setTestEnv('PAPPARDELLE_TMUX_SOCKET', socket);
	const state = await testTmuxState({repo: TEST_REPO});
	// The panes' monitors write to the state and start a status daemon of
	// their own when the state's goes, so they end first. kill-server returns
	// before they have.
	teardown(async () => {
		spawnSync('tmux', ['-S', socket, 'kill-server']);
		await stopProcessesNaming(state.stateDir);
	});
	const space = {repo: state.repo, key: 'RT-1'};
	await recordIdentities(state, [space.key]);
	const deps = async (
		tmux: Omit<BackendDeps['tmux'], 'status'>,
		env: NodeJS.ProcessEnv = {},
	): Promise<BackendDeps> => ({
		settings: await readSettings({PAPPARDELLE_TMUX_SOCKET: socket, ...env}),
		checkout: {repoName: state.repo},
		spaces: state.spaces,
		tmux: {
			...tmux,
			status: {
				snapshots: {
					read: async () => null,
					monitor: () => unreachable('only the rail monitors panes'),
					monitored: () => unreachable('only the rail monitors panes'),
					watch: () => unreachable('no report is watched'),
				},
				monitors: 'read',
				run: runStatusTmux,
			},
		},
		connectCore: () => unreachable('tmux reaches no core'),
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd: root, env: {}},
		}),
	};
	return {
		runtime: createBackend(
			'tmux',
			await deps({
				inner: defaultInnerTmuxRunner,
				outer: defaultOuterTmuxRunner,
			}),
		).runtime,
		down: createBackend(
			'tmux',
			await deps({
				inner: () => tmuxResult(NOT_FOUND),
				outer: () => tmuxResult(NOT_FOUND),
				run: missingTmux,
			}),
		).runtime,
		space,
		start,
		cwd: root,
		async inside(inSpace: SpaceRef) {
			const lookup = state.daos.spaceIdentities.get(inSpace.key);
			if (lookup.kind !== 'identity') throw new Error('no stored names');
			const read = [
				'display-message',
				'-p',
				'-t',
				`=${lookup.identity.tmux.agentSession}:`,
				'#{pane_id}',
			];
			const pane = tmuxStdout(read, defaultInnerTmuxRunner(read)).trim();
			return createBackend(
				'tmux',
				await deps(
					{inner: defaultInnerTmuxRunner, outer: defaultOuterTmuxRunner},
					{TMUX: `${socket},1,0`, TMUX_PANE: pane},
				),
			).runtime;
		},
	};
}

runtimeContract('tmux', tmuxHarness, tmuxTest);

companionPanesContract(
	'tmux',
	async () => {
		// A split's shell must not read the user's own rc files.
		setTestEnv('SHELL', '/bin/sh');
		return {
			...(await tmuxHarness()),
			replaces: false,
			timeoutMs: REAL_TMUX_TIMEOUT_MS,
		};
	},
	tmuxTest,
);

test("inside a space's agent, companion or still-unrenamed claude session, the current space is that space", async () => {
	const state = await testState({repo: TEST_REPO});
	await recordIdentities(state, ['RT-2']);
	const lookup = state.daos.spaceIdentities.get('RT-2');
	if (lookup.kind !== 'identity') throw new Error('no stored names');
	const {agentSession, companionSession} = lookup.identity.tmux;
	const inSession = (session: string) =>
		tmuxRuntime({
			spaces: spacesNamedBy(state.daos.spaceIdentities),
			runners: {
				inner: args =>
					args[0] === 'display-message' && args[3] === '%7'
						? {status: 0, stdout: `${session}\n`}
						: {status: 1, stdout: ''},
				outer: () => unreachable('only the inner server is asked'),
			},
			place: {...OUTSIDE_TMUX, pane: '%7', onInner: true},
			status: readStatus(),
		}).currentSpace(TEST_REPO);

	expect(await inSession(agentSession)).toEqual({
		kind: 'space',
		key: 'RT-2',
		role: 'agent',
	});
	expect(await inSession(agentSession.replace(/^agent-/, 'claude-'))).toEqual({
		kind: 'space',
		key: 'RT-2',
		role: 'agent',
	});
	expect(await inSession(companionSession)).toEqual({
		kind: 'space',
		key: 'RT-2',
		role: 'companion',
	});
	expect(await inSession('pappardelle-elsewhere')).toEqual({kind: 'none'});
});
