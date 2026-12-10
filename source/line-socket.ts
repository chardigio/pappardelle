// Lines of text over a Unix socket, on Bun's sockets. A Bun socket writes what
// the kernel has room for and leaves the rest with the caller, and hands over
// bytes as they arrive, so a connection here keeps what is not yet written and
// puts the lines back together.

import type {Socket, SocketHandler} from 'bun';

export type LineEvents = {
	line(line: string): void;
	/**
	 * Once, however the connection ended, with the error when one ended it.
	 * Never inside a call made on the socket: Bun reports a close from inside
	 * the call that caused it, where the caller is still in the middle of its
	 * own work on the connection.
	 */
	closed(error?: Error): void;
};

export type LineSocket = {
	/** The bytes written here that the kernel has not taken yet. */
	readonly pendingBytes: number;
	/** Lost if the connection ends before the kernel has taken it. */
	write(text: string): void;
	/**
	 * Whether the kernel took everything written so far: false when the
	 * connection ended first.
	 */
	written(): Promise<boolean>;
	/** Drops what the kernel has not taken. */
	close(): void;
	ref(): void;
	unref(): void;
};

export type LineConnect =
	| {kind: 'connected'; socket: LineSocket}
	/** No socket at the path, or one that nothing listens on. */
	| {kind: 'nobody-listening'; message: string}
	| {kind: 'failed'; message: string};

export type LineListener = {
	/** Removes the socket file. Open connections stay open. */
	close(): void;
};

type Open = (socket: LineSocket) => LineEvents;

export class LineReader {
	private partial = '';

	feed(text: string): string[] {
		const lines = (this.partial + text).split('\n');
		this.partial = lines.pop()!;
		return lines;
	}
}

const encoder = new TextEncoder();

class Connection implements LineSocket {
	// A chunk can end inside a character, which only a decoder that keeps the
	// bytes for the next chunk puts back together.
	private readonly decoder = new TextDecoder();
	private readonly reader = new LineReader();
	private events!: LineEvents;
	private unwritten: Uint8Array[] = [];
	private unwrittenBytes = 0;
	private over = false;
	private waiting: Array<(written: boolean) => void> = [];

	private constructor(
		private readonly socket: Socket<Connection | undefined>,
	) {}

	static attach(
		socket: Socket<Connection | undefined>,
		open: Open,
	): Connection {
		const connection = new Connection(socket);
		// Before `open` runs, so that a caller that closes the socket there
		// is still told `closed`.
		socket.data = connection;
		connection.events = open(connection);
		return connection;
	}

	get pendingBytes(): number {
		return this.unwrittenBytes;
	}

	write(text: string): void {
		if (this.over) return;
		const bytes = encoder.encode(text);
		const taken = this.unwritten.length === 0 ? this.socket.write(bytes) : 0;
		if (taken < 0) {
			this.socket.terminate();
			return;
		}

		if (taken === bytes.length) return;
		this.unwritten.push(bytes.subarray(taken));
		this.unwrittenBytes += bytes.length - taken;
	}

	async written(): Promise<boolean> {
		if (this.over) return false;
		if (this.unwritten.length === 0) return true;
		return new Promise(resolve => {
			this.waiting.push(resolve);
		});
	}

	close(): void {
		this.socket.terminate();
	}

	ref(): void {
		this.socket.ref();
	}

	unref(): void {
		this.socket.unref();
	}

	received(bytes: Uint8Array): void {
		const text = this.decoder.decode(bytes, {stream: true});
		for (const line of this.reader.feed(text)) this.events.line(line);
	}

	writable(): void {
		let sent = 0;
		while (sent < this.unwritten.length) {
			const bytes = this.unwritten[sent]!;
			const taken = this.socket.write(bytes);
			if (taken < 0) {
				this.socket.terminate();
				return;
			}

			this.unwrittenBytes -= taken;
			if (taken < bytes.length) {
				this.unwritten[sent] = bytes.subarray(taken);
				break;
			}

			sent++;
		}

		this.unwritten.splice(0, sent);
		if (this.unwritten.length === 0) this.settle(true);
	}

	ended(error?: Error): void {
		this.over = true;
		this.unwritten = [];
		this.unwrittenBytes = 0;
		this.settle(false);
		queueMicrotask(() => {
			this.events.closed(error);
		});
	}

	private settle(written: boolean): void {
		const settled = this.waiting;
		this.waiting = [];
		for (const resolve of settled) resolve(written);
	}
}

// No `error` handler: Bun would hand it whatever a `line` or `closed`
// callback throws, and the throw would go unseen.
const handler: SocketHandler<Connection | undefined> = {
	data(socket, bytes) {
		socket.data?.received(bytes);
	},
	drain(socket) {
		socket.data?.writable();
	},
	close(socket, error) {
		socket.data?.ended(error);
	},
};

export async function connectLineSocket(
	socketPath: string,
	open: Open,
): Promise<LineConnect> {
	let connected!: LineSocket;
	try {
		await Bun.connect<Connection | undefined>({
			unix: socketPath,
			data: undefined,
			socket: {
				...handler,
				open(socket) {
					connected = Connection.attach(socket, open);
				},
			},
		});
	} catch (error) {
		const {code} = error as NodeJS.ErrnoException;
		return {
			kind:
				code === 'ENOENT' || code === 'ECONNREFUSED'
					? 'nobody-listening'
					: 'failed',
			// Bun's own message is "Failed to connect", whatever failed.
			message: `connect ${code} ${socketPath}`,
		};
	}

	return {kind: 'connected', socket: connected};
}

/**
 * Throws when the path cannot be listened on, a socket file already there
 * included.
 */
export function listenLineSockets(
	socketPath: string,
	open: Open,
): LineListener {
	const listener = Bun.listen<Connection | undefined>({
		unix: socketPath,
		data: undefined,
		socket: {
			...handler,
			open(socket) {
				Connection.attach(socket, open);
			},
		},
	});
	return {
		close() {
			listener.stop();
		},
	};
}
