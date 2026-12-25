import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {rexCliClient, type RexClient} from '../../source/rex/client.ts';
import {teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';
import {until} from './wait.ts';
import {readStateSettings} from '../../source/state-env.ts';

export type IsolatedRex = {
	server: string;
	socket: string;
	configPath: string;
	dir: string;
	env: NodeJS.ProcessEnv;
	client: RexClient;
	stop: () => Promise<void>;
	/** Stop the server, which saves its sessions, and start it again. */
	restart: () => Promise<void>;
};

async function ended(proc: ChildProcess): Promise<void> {
	if (proc.exitCode !== null || proc.signalCode !== null) return;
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

/**
 * Start a real isolated `rex server run` listening on a Unix socket under
 * `tempDir()`, stopped cleanly when the test ends. Only for suites gated on
 * `TEST_REAL_REX`. `restore`: the server saves its sessions when it stops
 * and brings them back when it starts, as a user's does.
 */
export async function startIsolatedRex(
	options: {restore?: boolean} = {},
): Promise<IsolatedRex> {
	const dir = tempDir('irex-');
	const socket = path.join(dir, 'rex.sock');
	const stateDir = path.join(dir, 'state');
	const configPath = path.join(dir, 'init.lua');
	const server = `unix://${socket}`;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		REX_SERVER: server,
	};
	const client = rexCliClient({
		server,
		env,
		stateDb: readStateSettings(process.env).dbPath,
	});

	const run = async (): Promise<ChildProcess> => {
		const proc = spawn(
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
				`--restore=${options.restore ?? false}`,
				'--log-level=error',
			],
			{
				env: {...process.env},
				stdio: 'ignore',
			},
		);
		await until(() => fs.existsSync(socket), {
			what: `isolated Rex server socket ${socket}`,
			timeoutMs: 10_000,
		});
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
		return proc;
	};

	let proc = await run();
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		await ended(proc);
	};

	teardown(stop);

	const restart = async () => {
		await ended(proc);
		await until(() => !fs.existsSync(socket), {
			what: `isolated Rex server socket ${socket} to go`,
			timeoutMs: 10_000,
		});
		proc = await run();
	};

	return {server, socket, configPath, dir, env, client, stop, restart};
}
