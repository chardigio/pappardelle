import path from 'node:path';
import type {IsolatedRex} from './isolated-rex.ts';
import {teardown} from './teardown.ts';

type RexAppMessage = {
	type: string;
	id?: string;
	error?: {message?: string} | null;
	client?: {id: string; reconnect_token: string};
};

export type RexApp = {
	clientId: string;
	/** Claim a block as an app does when it opens the block or is clicked in it. */
	take(blockId: string): Promise<void>;
	/** Lose the connection without leaving the session. */
	drop(): void;
	/** The same client on a new connection, attached again. */
	reconnect(): Promise<RexApp>;
};

/**
 * An app attached to a session of an isolated Rex server, calling itself
 * `name`. The `rex` CLI can't give itself another name, so this speaks the
 * control protocol.
 */
export async function attachRexApp(
	rex: IsolatedRex,
	sessionId: string,
	name: string,
	reconnectToken?: string,
): Promise<RexApp> {
	const socket = new WebSocket(
		`ws+unix://${path.resolve(rex.socket)}:/api/control`,
		'rex.control.v1',
	) as WebSocket & {terminate(): void};
	teardown(() => {
		socket.close();
	});
	const waiting = new Map<string, PromiseWithResolvers<RexAppMessage>>();
	const expect = async (id: string) => {
		const reply = Promise.withResolvers<RexAppMessage>();
		waiting.set(id, reply);
		return reply.promise;
	};

	const opened = Promise.withResolvers<void>();
	socket.addEventListener('open', () => {
		opened.resolve();
	});
	socket.addEventListener('close', () => {
		const lost = new Error(`${name} lost its connection`);
		opened.reject(lost);
		for (const reply of waiting.values()) reply.reject(lost);
	});
	socket.addEventListener('message', event => {
		const message = JSON.parse(String(event.data)) as RexAppMessage;
		waiting.get(message.id ?? message.type)?.resolve(message);
	});

	const call = async (method: string, payload: Record<string, unknown>) => {
		const reply = expect(method);
		socket.send(JSON.stringify({type: 'request', id: method, method, payload}));
		const {error} = await reply;
		if (error) throw new Error(`${method}: ${error.message}`);
	};

	await opened.promise;
	const welcomed = expect('welcome');
	socket.send(
		JSON.stringify({
			type: 'hello',
			api_revision: 9,
			api_min_revision: 7,
			client: {kind: 'app', name},
			reconnect_token: reconnectToken,
		}),
	);
	const {client} = await welcomed;
	if (!client) throw new Error('Rex welcomed no client');
	await call('session.attach', {session_id: sessionId});

	return {
		clientId: client.id,
		async take(blockId) {
			await call('session.own_block', {
				session_id: sessionId,
				block_ids: [blockId],
				mode: 'take',
			});
		},
		drop() {
			socket.terminate();
		},
		reconnect: async () =>
			attachRexApp(rex, sessionId, name, client.reconnect_token),
	};
}
