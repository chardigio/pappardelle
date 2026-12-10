// JSON-RPC client for herdr-core ("hc"), the terminal runtime that keeps
// programs alive in terminals of its own: run, send, keys, read, kill, labels.
// One message per line, JSON-RPC 2.0, generation 1.

import {
	connectLineSocket,
	type LineConnect,
	type LineEvents,
	type LineSocket,
} from '../line-socket.ts';
import {runJsonCli} from './cli.ts';
import {serverEnv} from './launch.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	transportFailure,
	type HerdrResult,
} from './failure.ts';

// Above the 60 s a person's unfinished draft holds a send, plus the few
// seconds hc waits for quiet before typing and for the program to start.
export const HC_SEND_TIMEOUT_MS = 90_000;
export const HC_CALL_TIMEOUT_MS = 15_000;

/** Starts the core that serves `socket`. A raw socket client never starts one. */
export type CoreStarter = () => Promise<HerdrResult<void>>;

export function coreStarter(
	socket: string,
	{executable = 'hc', env}: {executable?: string; env: NodeJS.ProcessEnv},
): CoreStarter {
	return async () => {
		const started = await runJsonCli('hc', ['server', 'start', '--json'], {
			env: {...serverEnv(env), HC_SOCKET: socket},
			executable,
		});
		return started.ok ? succeeded(undefined) : started;
	};
}

export type CoreConnectionOptions = {
	socket: string;
	start: CoreStarter;
	sendTimeoutMs?: number;
	callTimeoutMs?: number;
};

/** A message from the core that answers no call: an event or a heartbeat. */
export type CoreNotification = {method: string; params: unknown};

/** A connection that also hears the core's notifications, for a subscription. */
export type CoreEvents = Pick<
	CoreConnection,
	'call' | 'close' | 'onNotification' | 'onDrop'
>;

type Pending = {
	method: string;
	resolve: (result: HerdrResult<unknown>) => void;
	timer: ReturnType<typeof setTimeout>;
};

// Calls that wait on the program rather than only on the core.
const SLOW_METHODS = new Set(['terminal.send']);

/**
 * A line-delimited JSON-RPC connection. Answers are matched by id. A dropped
 * connection fails what is in flight and is forgotten, so the next call dials
 * again: a restarted core is picked up without restarting the rail.
 */
export class CoreConnection {
	private socket: LineSocket | null = null;
	private dialing: Promise<HerdrResult<LineSocket>> | null = null;
	private nextId = 1;
	private readonly pending = new Map<string, Pending>();
	private readonly notificationListeners = new Set<
		(notification: CoreNotification) => void
	>();

	private readonly dropListeners = new Set<() => void>();
	private readonly sendTimeoutMs: number;
	private readonly callTimeoutMs: number;

	constructor(private readonly options: CoreConnectionOptions) {
		this.sendTimeoutMs = options.sendTimeoutMs ?? HC_SEND_TIMEOUT_MS;
		this.callTimeoutMs = options.callTimeoutMs ?? HC_CALL_TIMEOUT_MS;
	}

	async call<T = Record<string, unknown>>(
		method: string,
		params: Record<string, unknown> = {},
	): Promise<HerdrResult<T>> {
		const connected = await this.connected(method);
		if (!connected.ok) return connected;

		const id = `ppd-${this.nextId++}`;
		const timeoutMs = SLOW_METHODS.has(method)
			? this.sendTimeoutMs
			: this.callTimeoutMs;
		const answer = new Promise<HerdrResult<unknown>>(resolve => {
			// The core has no deadline of its own and finishes the call anyway,
			// so a send that timed out here may still be typed.
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve(
					failed(
						transportFailure(
							'core',
							method,
							'timeout',
							`no answer within ${timeoutMs}ms`,
						),
					),
				);
			}, timeoutMs);
			this.pending.set(id, {method, resolve, timer});
		});

		connected.value.write(`${JSON.stringify({id, method, params})}\n`);
		return answer as Promise<HerdrResult<T>>;
	}

	/** Returns the function that stops listening. */
	onNotification(
		listener: (notification: CoreNotification) => void,
	): () => void {
		this.notificationListeners.add(listener);
		return () => this.notificationListeners.delete(listener);
	}

	/**
	 * Called when the connection goes, taking any subscription on it along.
	 * Returns the function that stops listening.
	 */
	onDrop(listener: () => void): () => void {
		this.dropListeners.add(listener);
		return () => this.dropListeners.delete(listener);
	}

	/** Hang up. A later call dials again. */
	close(): void {
		const {socket} = this;
		if (socket) this.drop(socket, 'closed by the caller');
		socket?.close();
	}

	private async connected(method: string): Promise<HerdrResult<LineSocket>> {
		if (this.socket) return succeeded(this.socket);
		this.dialing ??= this.dialOrStart(method).finally(() => {
			this.dialing = null;
		});
		return this.dialing;
	}

	private async dialOrStart(method: string): Promise<HerdrResult<LineSocket>> {
		const first = await this.dial();
		if (first.kind === 'connected') return succeeded(first.socket);
		if (first.kind === 'failed') {
			return failed(transportFailure('core', method, 'connect', first.message));
		}

		const started = await this.options.start();
		if (!started.ok) return started;

		const second = await this.dial();
		if (second.kind === 'connected') return succeeded(second.socket);
		return failed(
			reportedFailure({
				source: 'core',
				call: method,
				code: 'server_not_running',
				message: `no core at ${this.options.socket} after starting it: ${second.message}`,
			}),
		);
	}

	private async dial(): Promise<LineConnect> {
		return connectLineSocket(this.options.socket, socket => this.adopt(socket));
	}

	private adopt(socket: LineSocket): LineEvents {
		this.socket = socket;
		// A CLI verb that read the core ends when its work does; a call in
		// flight is held open by its timer.
		socket.unref();
		return {
			line: line => {
				if (line.trim()) this.dispatch(line);
			},
			closed: () => {
				this.drop(socket, `${this.options.socket} closed`);
			},
		};
	}

	private drop(socket: LineSocket, message: string): void {
		if (this.socket !== socket) return;
		this.socket = null;
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.resolve(
				failed(transportFailure('core', pending.method, 'closed', message)),
			);
		}

		this.pending.clear();
		for (const listener of this.dropListeners) listener();
	}

	private dispatch(line: string): void {
		let message: {
			id?: string;
			method?: string;
			params?: unknown;
			result?: unknown;
			error?: {
				message?: string;
				data?: {kind?: string; hint?: string};
			};
		};

		try {
			message = JSON.parse(line) as typeof message;
		} catch {
			return;
		}

		if (message.id === undefined) {
			if (message.method === undefined) return;
			for (const listener of this.notificationListeners) {
				listener({method: message.method, params: message.params});
			}

			return;
		}

		const pending = this.pending.get(message.id);
		if (!pending) return;

		this.pending.delete(message.id);
		clearTimeout(pending.timer);

		if (message.error) {
			pending.resolve(
				failed(
					reportedFailure({
						source: 'core',
						call: pending.method,
						code: message.error.data?.kind ?? null,
						message: message.error.message ?? 'unknown error',
						hint: message.error.data?.hint ?? null,
					}),
				),
			);
			return;
		}

		pending.resolve(succeeded(message.result));
	}
}
