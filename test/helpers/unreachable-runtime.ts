import path from 'node:path';
import {CoreConnection, coreStarter} from '../../source/herdr/client.ts';
import {herdrRuntime} from '../../source/herdr/runtime.ts';
import type {TerminalRuntime} from '../../source/backend-port.ts';
import {teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';

/**
 * A herdr-core runtime with no core at its socket and no `hc` to start one,
 * as on a machine where hc was never installed.
 */
export function unreachableHerdrRuntime(): TerminalRuntime {
	const dir = tempDir('nohc-');
	const socket = path.join(dir, 'core.sock');
	const core = new CoreConnection({
		socket,
		start: coreStarter(socket, {
			executable: path.join(dir, 'hc'),
			env: {PATH: process.env['PATH']},
		}),
	});
	teardown(() => {
		core.close();
	});
	return herdrRuntime({
		core,
		address: {socket, session: 'test', stateHome: dir},
		terminalId: null,
		launch: {backend: 'herdr', mainRepoRoot: () => undefined},
		events: () => core,
	});
}
