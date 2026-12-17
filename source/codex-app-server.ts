// A client of the Codex app-server daemon a Codex TUI runs its threads in:
// JSON-RPC over a WebSocket on the daemon's control socket. A client that
// resumes a thread is sent the requests still pending on it, and may answer
// them in place of the TUI.

import {homedir} from 'node:os';
import path from 'node:path';
import type {Unavailable} from './backend-port.ts';
import {pathExists} from './path-exists.ts';

/** A request the daemon is waiting on an answer to, as sent to this client. */
export type ServerRequest = {
	/** Numbered per connection: only this connection's answer counts. */
	id: number | string;
	method: string;
	params: Record<string, unknown>;
};

export type ThreadConnection = {
	requests: ServerRequest[];
	/** Answers a request and waits for the daemon to call it resolved. */
	respond(
		request: ServerRequest,
		result: unknown,
	): Promise<'resolved' | Unavailable>;
	close(): void;
};

const WAITING_FLAGS = new Set(['waitingOnApproval', 'waitingOnUserInput']);

export function codexControlSocket(env: NodeJS.ProcessEnv): string {
	const home =
		env['CODEX_HOME'] || path.join(env['HOME'] || homedir(), '.codex');
	return path.join(home, 'app-server-control', 'app-server-control.sock');
}

type Frame = {
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: {message?: unknown};
};

class Rpc {
	private next = 1;
	private readonly calls = new Map<
		number,
		{resolve: (frame: Frame) => void; reject: (error: Error) => void}
	>();

	private readonly watchers = new Set<(frame: Frame) => void>();
	private failure: Error | undefined;
	readonly requests: ServerRequest[] = [];

	constructor(private readonly socket: WebSocket) {
		socket.addEventListener('message', event => {
			const frame = JSON.parse(String(event.data)) as Frame;
			if (frame.method === undefined && typeof frame.id === 'number') {
				this.calls.get(frame.id)?.resolve(frame);
				this.calls.delete(frame.id);
				return;
			}

			if (frame.method !== undefined && frame.id !== undefined)
				this.requests.push({
					id: frame.id,
					method: frame.method,
					params: frame.params ?? {},
				});
			for (const watch of this.watchers) watch(frame);
		});
		const fail = (error: Error) => {
			this.failure = error;
			for (const call of this.calls.values()) call.reject(error);
			this.calls.clear();
		};

		socket.addEventListener('close', () => {
			fail(new Error('the daemon closed the connection'));
		});
		socket.addEventListener('error', () => {
			fail(new Error("the daemon's socket failed"));
		});
	}

	async call(method: string, params: unknown, ms: number): Promise<unknown> {
		if (this.failure) throw this.failure;
		const id = this.next++;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const frame = await new Promise<Frame>((resolve, reject) => {
			this.calls.set(id, {resolve, reject});
			timer = setTimeout(() => {
				this.calls.delete(id);
				reject(new Error(`${method} took too long`));
			}, ms);
			this.socket.send(JSON.stringify({id, method, params}));
		}).finally(() => {
			clearTimeout(timer);
		});
		if (frame.error)
			throw new Error(`${method} failed: ${String(frame.error.message)}`);
		return frame.result;
	}

	notify(method: string) {
		this.socket.send(JSON.stringify({method}));
	}

	send(frame: Frame) {
		this.socket.send(JSON.stringify(frame));
	}

	/** Calls `watch` on every frame that isn't a reply, until it returns true. */
	async until(watch: (frame: Frame) => boolean, ms: number): Promise<boolean> {
		return new Promise(resolve => {
			const done = (met: boolean) => {
				clearTimeout(timer);
				this.watchers.delete(watcher);
				resolve(met);
			};

			const watcher = (frame: Frame) => {
				if (watch(frame)) done(true);
			};

			const timer = setTimeout(() => {
				done(false);
			}, ms);
			this.watchers.add(watcher);
		});
	}
}

async function opened(socketPath: string, ms: number): Promise<WebSocket> {
	const socket = new WebSocket(`ws+unix://${socketPath}:/`);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			socket.close();
			reject(new Error('the daemon took too long to accept'));
		}, ms);
		socket.addEventListener('open', () => {
			clearTimeout(timer);
			resolve(socket);
		});
		socket.addEventListener('error', () => {
			clearTimeout(timer);
			reject(new Error("the daemon's socket refused the connection"));
		});
	});
}

/**
 * Resumes the thread over a connection of its own and collects the requests
 * pending on it. A thread the daemon hasn't loaded is left alone: resuming
 * it would load it.
 */
export async function openThread(
	socketPath: string,
	threadId: string,
	{timeoutMs, replayMs}: {timeoutMs: number; replayMs: number},
): Promise<ThreadConnection | Unavailable> {
	if (!(await pathExists(socketPath)))
		return {
			kind: 'unavailable',
			reason: 'Codex runs without its app-server daemon',
		};
	let socket: WebSocket | undefined;
	try {
		socket = await opened(socketPath, timeoutMs);
		const rpc = new Rpc(socket);
		await rpc.call(
			'initialize',
			{
				clientInfo: {name: 'pappardelle', version: '0'},
				capabilities: {experimentalApi: true},
			},
			timeoutMs,
		);
		rpc.notify('initialized');
		const loaded = (await rpc.call('thread/loaded/list', {}, timeoutMs)) as {
			data?: unknown;
		};
		if (!Array.isArray(loaded.data) || !loaded.data.includes(threadId)) {
			socket.close();
			return {
				kind: 'unavailable',
				reason: "the Codex daemon hasn't loaded the space's thread",
			};
		}

		const resumed = (await rpc.call(
			'thread/resume',
			{threadId, excludeTurns: true},
			timeoutMs,
		)) as {thread?: {status?: {activeFlags?: unknown}}};
		const flags = resumed.thread?.status?.activeFlags;
		const waiting =
			Array.isArray(flags) &&
			flags.some(flag => WAITING_FLAGS.has(flag as string));
		// The pending requests follow the resume's reply.
		if (
			waiting &&
			rpc.requests.length === 0 &&
			!(await rpc.until(frame => frame.id !== undefined, replayMs))
		) {
			socket.close();
			return {
				kind: 'unavailable',
				reason: "the Codex daemon didn't send the request its thread waits on",
			};
		}

		const open = socket;
		return {
			requests: rpc.requests,
			async respond(request, result) {
				const resolved = rpc.until(
					frame =>
						frame.method === 'serverRequest/resolved' &&
						frame.params?.['requestId'] === request.id,
					timeoutMs,
				);
				rpc.send({id: request.id, result});
				return (await resolved)
					? 'resolved'
					: {
							kind: 'unavailable',
							reason: "the Codex daemon didn't confirm the answer",
						};
			},
			close() {
				open.close();
			},
		};
	} catch (error) {
		socket?.close();
		return {
			kind: 'unavailable',
			reason: `the Codex daemon couldn't be asked: ${(error as Error).message}`,
		};
	}
}
