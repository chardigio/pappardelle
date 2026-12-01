// The runtime contract against a fake core, and against a real isolated core
// when the run found a real `hc`.
import path from 'node:path';
import {test} from 'bun:test';
import {
	connection,
	terminalCore,
} from '../../test/helpers/fake-terminal-core.ts';
import {startIsolatedCore} from '../../test/helpers/isolated-hc.ts';
import {runtimeContract} from '../../test/helpers/runtime-contract.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_HC} from '../../test/helpers/test-run-env.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import type {StartPolicy} from '../backend-port.ts';
import {createBackend, readBackendEnv} from '../backends.ts';
import type {Core} from './terminals.ts';

function herdrRuntimeOn(core: Core) {
	return createBackend('herdr', {
		env: readBackendEnv({}),
		identities: {
			get: () => unreachable('herdr names terminals by key'),
			list: () => unreachable('herdr names terminals by key'),
		},
		tmux: {
			inner: () => unreachable('herdr runs no tmux'),
			outer: () => unreachable('herdr runs no tmux'),
		},
		connectCore: () => core,
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	}).runtime;
}

function harness(core: Core) {
	const cwd = tempDir('hrt-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {argv: ['sleep', '600'], cwd, env: {}},
		}),
	};
	return {
		runtime: herdrRuntimeOn(core),
		// Nothing listens there, and starting a core there does nothing.
		down: herdrRuntimeOn(connection(path.join(tempDir('hcdown-'), 'c.sock'))),
		space: {repo: 'r', key: 'K-1'},
		start,
	};
}

runtimeContract('herdr-core (fake)', async () => {
	const {core} = await terminalCore();
	return harness(core);
});

runtimeContract(
	'herdr-core (isolated)',
	async () => {
		const {core} = await startIsolatedCore();
		return harness(core);
	},
	process.env[TEST_REAL_HC] ? test : test.skip,
);
