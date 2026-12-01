// The runtime contract against a tmux server of the test's own, on a socket
// under the run's tmpdir.
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {runtimeContract} from '../test/helpers/runtime-contract.ts';
import {recordIdentities, testTmuxState} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import type {StartPolicy} from './backend-port.ts';
import {createBackend, readBackendEnv, type BackendDeps} from './backends.ts';
import {getRepoName} from './config.ts';
import {
	defaultInnerTmuxRunner,
	defaultOuterTmuxRunner,
	type AsyncTmuxRunner,
} from './tmux.ts';

/** tmux as it fails when it is not installed. */
const missingTmux: AsyncTmuxRunner = async () => {
	throw Object.assign(new Error('spawn tmux ENOENT'), {code: 'ENOENT'});
};

async function tmuxHarness() {
	const root = tempDir('tmux-runtime-');
	const socket = path.join(root, 's');
	setTestEnv('PAPPARDELLE_TMUX_SOCKET', socket);
	teardown(() => {
		spawnSync('tmux', ['-S', socket, 'kill-server']);
	});
	const state = testTmuxState({repo: getRepoName()});
	const space = {repo: state.repo, key: 'RT-1'};
	await recordIdentities(state, [space.key]);
	const deps = (tmux: BackendDeps['tmux']): BackendDeps => ({
		env: readBackendEnv({}),
		identities: state.daos.spaceIdentities,
		tmux,
		connectCore: () => unreachable('tmux reaches no core'),
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {argv: ['sleep', '600'], cwd: root, env: {}},
		}),
	};
	return {
		runtime: createBackend(
			'tmux',
			deps({inner: defaultInnerTmuxRunner, outer: defaultOuterTmuxRunner}),
		).runtime,
		down: createBackend(
			'tmux',
			deps({
				inner: () => ({error: new Error('ENOENT'), status: null, stdout: ''}),
				outer: () => ({error: new Error('ENOENT'), status: null, stdout: ''}),
				run: missingTmux,
			}),
		).runtime,
		space,
		start,
	};
}

runtimeContract('tmux', tmuxHarness, tmuxTest);
