import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {rexCliClient, type RexClient} from '../../source/rex/client.ts';
import {teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';
import {until} from './wait.ts';

export type IsolatedRex = {
	server: string;
	socket: string;
	configPath: string;
	dir: string;
	env: NodeJS.ProcessEnv;
	client: RexClient;
	stop: () => Promise<void>;
};

/**
 * Start a real isolated `rex server run` listening on a Unix socket under
 * `tempDir()`, stopped cleanly when the test ends. Only for suites gated on
 * `TEST_REAL_REX`.
 */
export async function startIsolatedRex(): Promise<IsolatedRex> {
	const dir = tempDir('irex-');
	const socket = path.join(dir, 'rex.sock');
	const stateDir = path.join(dir, 'state');
	const configPath = path.join(dir, 'init.lua');
	const server = `unix://${socket}`;

	const proc: ChildProcess = spawn(
		'rex',
		[
			'server',
			'run',
			'--listen',
			server,
			'--config',
			configPath,
			'--state-dir',
			stateDir,
			'--restore=false',
			'--log-level=error',
		],
		{
			env: {...process.env},
			stdio: 'ignore',
		},
	);

	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		if (proc.exitCode === null && proc.signalCode === null) {
			proc.kill('SIGTERM');
			await new Promise<void>(resolve => {
				const timer = setTimeout(() => {
					try {
						proc.kill('SIGKILL');
					} catch {}

					resolve();
				}, 5000);
				proc.once('exit', () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	};

	teardown(stop);

	await until(() => fs.existsSync(socket), {
		what: `isolated Rex server socket ${socket}`,
		timeoutMs: 10_000,
	});

	const env: NodeJS.ProcessEnv = {
		...process.env,
		REX_SERVER: server,
	};
	const client = rexCliClient({server, env});

	// Wait until the server answers `server.version`.
	await until(
		async () => {
			const res = await client.call('server.version');
			return res.ok;
		},
		{
			what: 'isolated Rex server to accept API calls',
			timeoutMs: 10_000,
		},
	);

	return {server, socket, configPath, dir, env, client, stop};
}
