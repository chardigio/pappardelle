import fs from 'node:fs';
import net from 'node:net';
import {teardown} from './teardown.ts';

export type FakeCoreAnswer =
	| {result: unknown}
	| {error: {kind: string; message: string; hint?: string}}
	/** Never answers, as a core busy past the client's deadline. */
	| {silent: true};

export type FakeCoreHandler = (
	method: string,
	params: Record<string, unknown>,
) => FakeCoreAnswer | Promise<FakeCoreAnswer>;

export type FakeCore = {
	/** Ends every client connection, as a core that went away would. */
	dropClients(): void;
	/** Sends a notification to every client subscribed with `events.subscribe`. */
	notify(method: string, params: unknown): void;
	/** How many clients hold a subscription open. */
	subscriberCount(): number;
	stop(): Promise<void>;
};

/**
 * A herdr-core stand-in on `socket`: line-delimited JSON-RPC, many requests
 * per connection, answers shaped like hc's. Stopped when the test ends.
 */
export async function startFakeCore(
	socket: string,
	handler: FakeCoreHandler,
): Promise<FakeCore> {
	const clients = new Set<net.Socket>();
	const subscribers = new Set<net.Socket>();
	const server = net.createServer(client => {
		clients.add(client);
		client.setEncoding('utf8');
		client.on('close', () => {
			clients.delete(client);
			subscribers.delete(client);
		});
		client.on('error', () => undefined);
		let buffer = '';
		client.on('data', (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const index = buffer.indexOf('\n');
				if (index === -1) return;
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				void answer(client, line);
			}
		});
	});

	async function answer(client: net.Socket, line: string): Promise<void> {
		const request = JSON.parse(line) as {
			id: string;
			method: string;
			params?: Record<string, unknown>;
		};
		const reply = await handler(request.method, request.params ?? {});
		if ('silent' in reply || client.destroyed) return;
		if (request.method === 'events.subscribe' && 'result' in reply) {
			subscribers.add(client);
		}

		const body =
			'result' in reply
				? {id: request.id, jsonrpc: '2.0', result: reply.result}
				: {
						id: request.id,
						jsonrpc: '2.0',
						error: {
							code: -32_000,
							message: reply.error.message,
							data: {kind: reply.error.kind, hint: reply.error.hint},
						},
					};
		client.write(`${JSON.stringify(body)}\n`);
	}

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(socket, () => {
			server.off('error', reject);
			resolve();
		});
	});

	let stopped = false;
	const fake: FakeCore = {
		dropClients() {
			for (const client of clients) client.destroy();
		},
		notify(method, params) {
			for (const client of subscribers) {
				client.write(`${JSON.stringify({jsonrpc: '2.0', method, params})}\n`);
			}
		},
		subscriberCount: () => subscribers.size,
		async stop() {
			if (stopped) return;
			stopped = true;
			fake.dropClients();
			await new Promise<void>(resolve => {
				server.close(() => {
					resolve();
				});
			});
			fs.rmSync(socket, {force: true});
		},
	};
	teardown(async () => fake.stop());
	return fake;
}
