// The status daemon: one process per user that holds every repo's hook status
// and program status in memory and pushes each change to the rails.

import {Buffer} from 'node:buffer';
import {chmod, rm} from 'node:fs/promises';
import {describeLockNotTaken, withFileLock} from './file-lock.ts';
import {
	connectLineSocket,
	listenLineSockets,
	type LineEvents,
	type LineListener,
	type LineSocket,
} from './line-socket.ts';
import {createLogger} from './logger.ts';
import {StatusHub, type Delivery} from './status-hub.ts';
import {
	backgroundTimers,
	encodeMessage,
	parseClientMessage,
	type DaemonMessage,
	type StatusTimers,
} from './status-protocol.ts';

const log = createLogger('status-daemon');

/**
 * How long the daemon stays after its last connection closes. Pane monitors
 * stay connected for as long as their agents run, so the daemon lasts as long
 * as any agent does and across a restart of the TUI.
 */
export const IDLE_EXIT_MS = 10_000;

/**
 * A subscriber with more than this waiting to be read, beyond the latest
 * state it was sent, is disconnected, and gets a fresh state when it
 * reconnects. The state alone may be larger, and a subscriber that never gets
 * one never subscribes. A stopped TUI process would
 * otherwise have the daemon keep 40 monitors' output for it without bound.
 */
export const MAX_SUBSCRIBER_BACKLOG_BYTES = 8 * 1024 * 1024;

const SOCKET_MODE = 0o600;
const LOGGED_LINE_LENGTH = 200;

export type StatusDaemon = {
	/** Settles once the daemon has stopped listening, whatever stopped it. */
	closed: Promise<void>;
	close(): Promise<void>;
};

export type StatusDaemonStart =
	| {kind: 'serving'; daemon: StatusDaemon}
	/** Another daemon answers on the socket. */
	| {kind: 'already-served'}
	/** The socket cannot be listened on. The reason is logged. */
	| {kind: 'failed'};

export type StatusDaemonOptions = {
	timers?: StatusTimers;
	/** Runs between finding no daemon on the socket and listening on it. */
	beforeListen?: () => Promise<void>;
};

async function answers(socketPath: string): Promise<boolean> {
	const probe = await connectLineSocket(socketPath, () => ({
		line() {},
		closed() {},
	}));
	if (probe.kind !== 'connected') return false;
	probe.socket.close();
	return true;
}

export type StatusServer = {
	/** Throws when `socketPath` cannot be listened on. */
	listen(socketPath: string): void;
	/** Stops listening and removes the socket. Connections stay open. */
	close(): void;
	connections: ReadonlySet<LineSocket>;
	disconnectAll(): void;
};

/**
 * A server, not yet listening, that keeps one hub: each line a connection
 * sends is applied to it, and what the hub returns is written to its
 * subscribers.
 */
export function createStatusServer(
	on: {opened?: () => void; closed?: () => void} = {},
): StatusServer {
	const hub = new StatusHub<LineSocket>(crypto.randomUUID());
	const connections = new Set<LineSocket>();
	let listener: LineListener | undefined;

	const disconnect = (connection: LineSocket) => {
		hub.disconnect(connection);
		connection.close();
	};

	const stateBytes = new WeakMap<LineSocket, number>();

	const send = (deliveries: Array<Delivery<LineSocket>>) => {
		let encoded: {message: DaemonMessage; line: string} | undefined;
		for (const {to, message} of deliveries) {
			if (encoded?.message !== message)
				encoded = {message, line: encodeMessage(message)};
			if (message.type === 'state')
				stateBytes.set(to, Buffer.byteLength(encoded.line));
			to.write(encoded.line);
			if (
				to.pendingBytes >
				MAX_SUBSCRIBER_BACKLOG_BYTES + (stateBytes.get(to) ?? 0)
			) {
				log.warn('Disconnected a subscriber that stopped reading');
				disconnect(to);
			}
		}
	};

	const accept = (connection: LineSocket): LineEvents => {
		connections.add(connection);
		on.opened?.();
		let invalidLogged = false;
		return {
			line(line) {
				const parsed = parseClientMessage(line);
				if (parsed.kind === 'message') {
					send(hub.receive(connection, parsed.message));
				} else if (!invalidLogged) {
					invalidLogged = true;
					log.warn(
						`Ignored a line that is not a status message: ${line.slice(0, LOGGED_LINE_LENGTH)}`,
					);
				}
			},
			closed(error) {
				if (error) log.debug(`Connection failed: ${error.message}`);
				connections.delete(connection);
				hub.disconnect(connection);
				on.closed?.();
			},
		};
	};

	return {
		listen(socketPath) {
			listener = listenLineSockets(socketPath, accept);
		},
		close() {
			listener?.close();
		},
		connections,
		disconnectAll() {
			for (const connection of connections) disconnect(connection);
		},
	};
}

/**
 * Serve status on `socketPath` unless a daemon already does. Every step that
 * creates or removes the socket file runs under the same file lock, which is
 * what keeps two daemons started together from each replacing the other's
 * socket.
 */
export async function serveStatusDaemon(
	socketPath: string,
	options: StatusDaemonOptions = {},
): Promise<StatusDaemonStart> {
	const timers = options.timers ?? backgroundTimers;
	let arrivals = 0;
	let stopped = false;
	let cancelIdleExit: (() => void) | undefined;
	let markClosed!: () => void;
	const closed = new Promise<void>(resolve => {
		markClosed = resolve;
	});

	const stop = () => {
		if (stopped) return;
		stopped = true;
		cancelIdleExit?.();
		server.close();
		disconnectAll();
		markClosed();
	};

	const exitIfIdle = async () => {
		const seen = arrivals;
		try {
			const locked = await withFileLock(socketPath, () => {
				// A connection that came and went while this waited for the lock
				// has started the idle wait again.
				if (connections.size === 0 && arrivals === seen) stop();
			});
			if (locked.kind === 'acquired') return;
			log.warn(
				`Cannot take the lock to stop when idle: ${describeLockNotTaken(locked)}`,
			);
		} catch (error) {
			log.warn('Cannot stop when idle', error as Error);
		}

		if (!stopped) armIdleExit();
	};

	const armIdleExit = () => {
		cancelIdleExit = timers.after(IDLE_EXIT_MS, () => {
			void exitIfIdle();
		});
	};

	const server = createStatusServer({
		opened() {
			arrivals++;
			cancelIdleExit?.();
		},
		closed() {
			if (connections.size === 0 && !stopped) armIdleExit();
		},
	});
	const {connections, disconnectAll} = server;

	try {
		const locked = await withFileLock(
			socketPath,
			async (): Promise<StatusDaemonStart> => {
				if (await answers(socketPath)) return {kind: 'already-served'};
				await options.beforeListen?.();
				await rm(socketPath, {force: true});
				server.listen(socketPath);
				await chmod(socketPath, SOCKET_MODE);
				armIdleExit();
				return {
					kind: 'serving',
					daemon: {
						closed,
						async close() {
							const closing = await withFileLock(socketPath, stop);
							if (closing.kind !== 'acquired')
								throw new Error(describeLockNotTaken(closing));
						},
					},
				};
			},
		);
		if (locked.kind === 'acquired') return locked.value;
		log.error(
			`Cannot listen on ${socketPath}: ${describeLockNotTaken(locked)}`,
		);
		return {kind: 'failed'};
	} catch (error) {
		log.error(`Cannot listen on ${socketPath}`, error as Error);
		return {kind: 'failed'};
	}
}
