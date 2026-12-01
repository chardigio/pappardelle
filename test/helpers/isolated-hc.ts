import net from 'node:net';
import path from 'node:path';
import {CoreConnection} from '../../source/herdr/client.ts';
import {runJsonCli} from '../../source/herdr/cli.ts';
import {describeFailure, succeeded} from '../../source/herdr/failure.ts';
import {teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';
import {until} from './wait.ts';

export type IsolatedCore = {
	socket: string;
	/** The env an `hc` command needs to reach this core and no other. */
	env: NodeJS.ProcessEnv;
	core: CoreConnection;
	/** `hc server stop`; the next call starts the core again. */
	restart: () => Promise<void>;
};

/**
 * A real herdr-core with its socket, session and state under the run tmpdir,
 * stopped when the test ends. Only for suites gated on `TEST_REAL_HC`: the
 * core outlives whatever started it, so one left running fails the run.
 */
export async function startIsolatedCore(): Promise<IsolatedCore> {
	const dir = tempDir('ihc-');
	const socket = path.join(dir, 'core.sock');
	const env = {
		...process.env,
		HC_SOCKET: socket,
		HC_SESSION: 'ppt',
		XDG_STATE_HOME: path.join(dir, 'state'),
	};
	const start = async () => {
		const started = await runJsonCli('hc', ['server', 'start', '--json'], {
			env,
		});
		return started.ok ? succeeded(undefined) : started;
	};

	const started = await start();
	if (!started.ok) throw new Error(describeFailure(started.failure));
	const core = new CoreConnection({socket, start});
	teardown(async () => {
		core.close();
		const stopped = await runJsonCli('hc', ['server', 'stop', '--json'], {
			env,
		});
		if (!stopped.ok) throw new Error(describeFailure(stopped.failure));
	});
	const restart = async () => {
		const stopped = await runJsonCli('hc', ['server', 'stop', '--json'], {
			env,
		});
		if (!stopped.ok) throw new Error(describeFailure(stopped.failure));
		// `hc server stop` answers while the core still accepts connections; a
		// request it takes then is closed unanswered.
		await until(async () => !(await accepts(socket)), {
			what: 'the stopped core to stop accepting connections',
		});
	};

	return {socket, env, core, restart};
}

async function accepts(socket: string): Promise<boolean> {
	return new Promise(resolve => {
		const connection = net.connect(socket);
		connection.once('connect', () => {
			connection.destroy();
			resolve(true);
		});
		connection.once('error', () => {
			resolve(false);
		});
	});
}
