// Hook-event latency through the status daemon: the time from a sender
// starting to report until a subscribed client is told of the change.
//
//   HOME=$(mktemp -d) bun scripts/benchmarks/status-latency.ts [--events N]
//     [--warmup N] [--daemon ROOT] [--client ROOT]
//
// --daemon and --client name a checkout whose source/ to run, so two builds
// can be measured against each other, or one's daemon with the other's client.

import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {connectLineSocket} from '../../source/line-socket.ts';
import {pathExists} from '../../source/path-exists.ts';
import {processFailure, startProcess} from '../../source/subprocess.ts';

const here = path.resolve(import.meta.dir, '../..');
const {values} = parseArgs({
	options: {
		events: {type: 'string', default: '5000'},
		warmup: {type: 'string', default: '500'},
		daemon: {type: 'string', default: here},
		client: {type: 'string', default: here},
	},
});
const events = Number(values.events);
const warmup = Number(values.warmup);

if (!os.homedir().startsWith(os.tmpdir()))
	throw new Error('Run with a throwaway HOME: the daemon and client log there');

const dir = await mkdtemp(path.join(os.tmpdir(), 'papp-sl-'));
const socketPath = path.join(dir, 'status-1.sock');
const daemon = startProcess(
	process.execPath,
	[path.join(values.daemon, 'source/status-daemon-cli.ts'), socketPath],
	{stdin: 'inherit', stdout: 'inherit', stderr: 'inherit'},
);
if (daemon.kind !== 'started') throw new Error(processFailure(daemon));

try {
	type Client = {
		ready(): Promise<void>;
		onChange(listener: (change: {kind: string}) => void): () => void;
		send(message: unknown): Promise<string>;
		close(): void;
	};
	const {StatusClient} = (await import(
		path.join(values.client, 'source/status-client.ts')
	)) as {
		StatusClient: new (socketPath: string, options?: {repo?: string}) => Client;
	};

	const deadline = Date.now() + 10_000;
	while (!(await pathExists(socketPath))) {
		if (Date.now() > deadline) throw new Error('The daemon did not start');
		await Bun.sleep(10);
	}

	const rail = new StatusClient(socketPath, {repo: 'bench'});
	await rail.ready();
	let told: (() => void) | undefined;
	rail.onChange(() => {
		told?.();
	});
	const nextChange = async () =>
		new Promise<void>(resolve => {
			told = resolve;
		});

	/** The way a hook reports: connect, write one line, close. */
	async function hookEvent(index: number): Promise<void> {
		const line =
			JSON.stringify({
				type: 'hook',
				state: {
					sessionId: 'session',
					workspaceName: 'bench-A',
					status: 'processing',
					lastUpdate: index,
				},
			}) + '\n';
		const change = nextChange();
		const hook = await connectLineSocket(socketPath, () => ({
			line() {},
			closed() {},
		}));
		if (hook.kind !== 'connected') throw new Error(hook.message);
		hook.socket.write(line);
		await hook.socket.written();
		hook.socket.close();
		await change;
	}

	/** The way a pane monitor reports: a line on the connection it keeps. */
	const monitor = new StatusClient(socketPath);
	await monitor.ready();
	async function snapshotEvent(index: number): Promise<void> {
		const change = nextChange();
		const result = await monitor.send({
			type: 'snapshot',
			snapshot: {
				repo: 'bench',
				key: 'A',
				pane: {generation: 'g1'},
				updatedAt: index,
			},
		});
		if (result !== 'sent') throw new Error(`The snapshot was ${result}`);
		await change;
	}

	async function measure(event: (index: number) => Promise<void>) {
		for (let index = 0; index < warmup; index++) await event(index);
		const micros: number[] = [];
		for (let index = 0; index < events; index++) {
			const start = performance.now();
			await event(index);
			micros.push((performance.now() - start) * 1000);
		}

		micros.sort((a, b) => a - b);
		const at = (share: number) =>
			Math.round(micros[Math.min(events - 1, Math.floor(events * share))]!);
		return {
			p50: at(0.5),
			p90: at(0.9),
			p99: at(0.99),
			mean: Math.round(micros.reduce((sum, value) => sum + value, 0) / events),
		};
	}

	console.log(
		JSON.stringify({
			bun: Bun.version,
			events,
			hook: await measure(hookEvent),
			snapshot: await measure(snapshotEvent),
		}),
	);

	rail.close();
	monitor.close();
} finally {
	daemon.process.kill();
	await rm(dir, {recursive: true, force: true});
}
