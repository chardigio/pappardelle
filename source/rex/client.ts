// Driving the Rex server through a persistent `rex do` Lua worker (for fast
// ~0.1ms RPC calls over one connection), `rex send-key`, and `rex events`.
// All callers depend on the small `RexClient` port so tests can run against
// both an in-memory fake and an isolated `rex server run`.

import {Buffer} from 'node:buffer';
import {
	commandFailedMessage,
	runProcess,
	startProcess,
	textChunks,
	writeStdin,
	type ProcessOutcome,
	type ProcessStart,
} from '../subprocess.ts';
import {
	failed,
	reportedFailure,
	REX_INSTALL_HINT,
	succeeded,
	transportFailure,
	type RexFailure,
	type RexResult,
} from './failure.ts';

export type RexEvent = {
	type: string;
	payload: Record<string, unknown>;
};

export type RexEventStream = {
	close(): void;
};

export type RexCall = {method: string; args?: Record<string, unknown>};

export type RexClient = {
	/** Call a Rex server or block API method and return its parsed JSON response. */
	call<T = Record<string, unknown>>(
		method: string,
		args?: Record<string, unknown>,
		options?: {sessionId?: string; timeoutMs?: number},
	): Promise<RexResult<T>>;

	/**
	 * Make `calls` one after the other with no round trip to this process in
	 * between, so an app watching the session seldom draws a state between two
	 * of them. Stops at the first that fails. Resolves the results of the calls
	 * made, never none of them for a non-empty list.
	 */
	callInOrder(
		calls: readonly RexCall[],
		options?: {sessionId?: string; timeoutMs?: number},
	): Promise<Array<RexResult<Record<string, unknown>>>>;

	/** Press one or more Rex key specs in a terminal block via `rex send-key`. */
	sendKeys(
		sessionId: string,
		blockId: string,
		keys: readonly string[],
	): Promise<RexResult<void>>;

	/** Stream server or session events as JSON lines until closed. */
	streamEvents(
		options: {sessionId?: string; all?: boolean},
		handlers: {
			onEvent: (event: RexEvent) => void;
			onEnd: (reason: string) => void;
		},
	): RexEventStream;
};

/** Default timeout for one Rex request, in ms. */
export const REX_CALL_TIMEOUT_MS = 10_000;
/** How long a file lock whose holder makes a few Rex requests is waited for. */
export const REX_LOCK_TIMEOUT_MS = 3 * REX_CALL_TIMEOUT_MS;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const WORKER_IDLE_MS = 60_000;

/** The state database each client of a real Rex server was given. */
const realClients = new WeakMap<RexClient, string>();

/** Whether `client` talks to a real Rex server (as opposed to an in-memory test fake). */
export function isRealRexClient(client: RexClient): boolean {
	return realClients.has(client);
}

/** The database that remembers each repo's session, or undefined for an in-memory test fake. */
export function rexStateDb(client: RexClient): string | undefined {
	return realClients.get(client);
}

/**
 * Normalize a JSON array field from a Rex response. Lua's `rex.json.encode`
 * serializes empty tables as `{}` rather than `[]`.
 */
export function rexArray<T>(value: unknown): T[] {
	return Array.isArray(value) ? (value as T[]) : [];
}

export type RexCliOptions = {
	/** Explicit Rex server endpoint or host label, e.g. `unix:///tmp/rex.sock`. */
	server: string | null;
	env: NodeJS.ProcessEnv;
	stateDb: string;
};

/**
 * Strip ambient session/block identifiers so a CLI call aimed at another
 * session or server-wide never inherits the caller's own block by accident.
 */
function cliEnv(
	base: NodeJS.ProcessEnv,
	server: string | null,
): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = {...base};
	delete next['REX_SESSION'];
	delete next['REX_BLOCK'];
	delete next['REX_CLIENT'];
	if (server) {
		// Pass the server explicitly via -S instead of REX_SERVER, because
		// Rex falls back silently when REX_SERVER doesn't answer.
		delete next['REX_SERVER'];
	}

	return next;
}

function serverArgs(server: string | null): string[] {
	return server ? ['-S', server, '--autostart=false'] : [];
}

/** Classify an error message returned by Rex CLI or the Lua RPC worker. */
export function classifyRexErrorMessage(
	call: string,
	message: string,
): RexFailure {
	const trimmed = message.trim();
	if (/rex is not installed/i.test(trimmed)) return rexMissing(call);

	if (/timed out|deadline exceeded/i.test(trimmed)) {
		return transportFailure(call, 'timeout', trimmed);
	}

	// Rex API errors end with `(status=<http> code=<rex_code>)`.
	const codeMatch = /\(status=\d+\s+code=([a-z_]+)\)/i.exec(trimmed);
	if (codeMatch?.[1]) {
		return reportedFailure({call, code: codeMatch[1], message: trimmed});
	}

	if (/control message too large/i.test(trimmed)) {
		return reportedFailure({call, code: 'too_large', message: trimmed});
	}

	if (/block target\s+"[^"]+"\s+not found/i.test(trimmed)) {
		return reportedFailure({call, code: 'not_found', message: trimmed});
	}

	if (/rex worker exited/i.test(trimmed)) {
		return transportFailure(call, 'closed', trimmed);
	}

	if (
		/dial unix|connect:|connection refused|no such file or directory|cannot connect|no rex server is running|server is not running|not reachable|EOF|broken pipe/i.test(
			trimmed,
		)
	) {
		return transportFailure(call, 'connect', trimmed);
	}

	return reportedFailure({call, code: null, message: trimmed});
}

function rexMissing(call: string): RexFailure {
	return reportedFailure({
		call,
		code: 'rex_missing',
		message: 'rex binary is not installed',
		hint: `Install Rex: ${REX_INSTALL_HINT}`,
	});
}

/** Classify a `rex` run that did not exit 0, or never started. */
export function classifyRexCliError(
	call: string,
	args: readonly string[],
	outcome: ProcessOutcome,
): RexFailure {
	if (outcome.kind === 'not-found') return rexMissing(call);

	const message =
		('stderr' in outcome && outcome.stderr.trim()) ||
		commandFailedMessage('rex', args, outcome);
	if (outcome.kind === 'timed-out') {
		return transportFailure(call, 'timeout', message);
	}

	return classifyRexErrorMessage(call, message);
}

async function runRex(
	args: readonly string[],
	call: string,
	options: {env: NodeJS.ProcessEnv; timeoutMs: number},
): Promise<RexResult<string>> {
	const outcome = await runProcess('rex', args, {
		env: options.env,
		timeoutMs: options.timeoutMs,
		maxOutputBytes: MAX_OUTPUT_BYTES,
	});
	return outcome.kind === 'exited' && outcome.code === 0
		? succeeded(outcome.stdout)
		: failed(classifyRexCliError(call, args, outcome));
}

// Persistent Lua RPC loop run inside `rex do`. Keeps one connection open to
// the Rex server so sequential RPCs cost ~0.1ms instead of ~32ms per spawn.
// Requests are length-prefixed (`<byte-len>\n<json>`) because `io.lines()` in
// Rex's embedded Lua caps single lines at 4 KB (too small for PATH or pastes).
// Rex refuses session calls on a connection that takes no events, and queues
// each event in the memory of the script, which here never reads them. The
// subscription covers every session of the server, but the `session` scope
// leaves out the blocks' titles and statuses, which come all day.
// `session.attach` would bring them back. It would also make the worker own
// each block it opens, and Rex holds back the app's size for a block that
// another client owns. Reading the queue with `rex.wait` joins a session and
// widens the scope again. Layout changes and clients that join or leave still
// queue up until the worker ends.
const LUA_RPC_WORKER = [
	'assert(rex.call("session.attach_all", {event_scope = "session"}))',
	'local function run(method, args, session_id)',
	'  if type(args) ~= "table" then args = {} end',
	'  if session_id then args.session_id = session_id end',
	'  local ok, res, err = pcall(rex.call, method, args)',
	'  if not ok then return {ok = false, error = tostring(res)} end',
	'  if err ~= nil then return {ok = false, error = tostring(err)} end',
	'  return {ok = true, result = res}',
	'end',
	'while true do',
	'  local header = io.read("*l")',
	'  if not header then break end',
	'  local len = tonumber(header)',
	'  if len and len > 0 then',
	'    local line = io.read(len)',
	'    if not line then break end',
	'    local ok_dec, req = pcall(rex.json.decode, line)',
	'    if ok_dec and type(req) == "table" then',
	'      local reply',
	'      if type(req.calls) == "table" then',
	'        local results = {}',
	'        for i, call in ipairs(req.calls) do',
	'          results[i] = run(call.method, call.args, req.session_id)',
	'          if not results[i].ok then break end',
	'        end',
	'        reply = {ok = true, result = results}',
	'      else',
	'        reply = run(req.method, req.args, req.session_id)',
	'      end',
	'      reply.id = req.id',
	'      io.write(rex.json.encode(reply), "\\n")',
	'      io.flush()',
	'    end',
	'  end',
	'end',
].join('\n');

type WorkerChild = Bun.Subprocess<'pipe', 'pipe', 'pipe'>;

type PendingRpc = {
	method: string;
	resolve: (result: RexResult<unknown>) => void;
	timer: ReturnType<typeof setTimeout>;
};

/**
 * For a process that can't tell which Rex server its spaces live on: every
 * call fails as unreachable with `reason`, where a client with no server
 * would ask the user's default one.
 */
export function unknownServerRexClient(reason: string): RexClient {
	const failure = (call: string) =>
		failed<never>(
			transportFailure(
				call,
				'connect',
				reason,
				'set REX_SERVER, or start pappardelle so it records its server',
			),
		);
	return {
		async call(method) {
			return failure(method);
		},
		async callInOrder(calls) {
			return calls.slice(0, 1).map(({method}) => failure(method));
		},
		async sendKeys() {
			return failure('send-key');
		},
		streamEvents(_options, handlers) {
			queueMicrotask(() => {
				handlers.onEnd(reason);
			});
			return {close() {}};
		},
	};
}

export function rexCliClient(options: RexCliOptions): RexClient {
	const baseArgs = serverArgs(options.server);
	const env = cliEnv(options.env, options.server);

	let worker: WorkerChild | undefined;
	let workerBuffer = '';
	let workerStderr = '';
	let workerIdleTimer: ReturnType<typeof setTimeout> | undefined;
	let nextId = 0;
	const pending = new Map<number, PendingRpc>();

	const clearIdleTimer = () => {
		if (workerIdleTimer) {
			clearTimeout(workerIdleTimer);
			workerIdleTimer = undefined;
		}
	};

	const shutdownWorker = () => {
		clearIdleTimer();
		const current = worker;
		if (!current) return;
		worker = undefined;
		workerBuffer = '';
		workerStderr = '';
		try {
			current.stdin.end();
		} catch {}

		try {
			current.kill('SIGTERM');
		} catch {}
	};

	const failAllPending = (message: string) => {
		const entries = [...pending.values()];
		pending.clear();
		for (const entry of entries) {
			clearTimeout(entry.timer);
			entry.resolve(failed(classifyRexErrorMessage(entry.method, message)));
		}
	};

	/**
	 * The worker keeps the connection it made at start, so after the server
	 * restarts only a new worker reaches it.
	 */
	const giveUpWorker = (failure: RexFailure) => {
		for (const other of pending.values()) {
			clearTimeout(other.timer);
			other.resolve(failed({...failure, call: other.method}));
		}

		pending.clear();
		shutdownWorker();
	};

	const updateIdleState = () => {
		if (!worker) return;
		clearIdleTimer();
		if (pending.size > 0) return;

		workerIdleTimer = setTimeout(shutdownWorker, WORKER_IDLE_MS);
		workerIdleTimer.unref();
	};

	const workerArgs = [...baseArgs, 'do', '-e', LUA_RPC_WORKER];

	const readReplies = (child: WorkerChild, chunk: string) => {
		if (worker !== child) return;
		workerBuffer += chunk;
		for (;;) {
			const newline = workerBuffer.indexOf('\n');
			if (newline === -1) break;
			const line = workerBuffer.slice(0, newline).trim();
			workerBuffer = workerBuffer.slice(newline + 1);
			if (!line) continue;
			let parsed: {
				id?: number;
				ok?: boolean;
				result?: unknown;
				error?: string;
			};
			try {
				parsed = JSON.parse(line) as typeof parsed;
			} catch {
				continue;
			}

			if (typeof parsed.id !== 'number') continue;
			const entry = pending.get(parsed.id);
			if (!entry) continue;
			pending.delete(parsed.id);
			clearTimeout(entry.timer);
			if (parsed.ok) {
				entry.resolve(succeeded(parsed.result ?? {}));
			} else {
				const failure = classifyRexErrorMessage(
					entry.method,
					parsed.error ?? 'rex rpc failed',
				);
				entry.resolve(failed(failure));
				if (failure.kind === 'transport') {
					giveUpWorker(failure);
					return;
				}
			}

			updateIdleState();
		}
	};

	const ensureWorker = (): ProcessStart<WorkerChild> => {
		if (worker) return {kind: 'started', process: worker};

		workerBuffer = '';
		workerStderr = '';
		const started = startProcess('rex', workerArgs, {
			env,
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
		});
		if (started.kind !== 'started') return started;
		const child = started.process;
		worker = child;
		// Let the process exit while the worker is up, so short-lived CLI
		// commands end as soon as they have answered and the TUI keeps its warm
		// worker. A pending request's timeout timer holds the process until its
		// answer comes. Before the reads start: Bun keeps the process alive for
		// a read that began while the child was held.
		child.unref();

		const replies = (async () => {
			try {
				for await (const chunk of textChunks(child.stdout))
					readReplies(child, chunk);
			} catch {
				// The exit below fails what is pending.
			}
		})();
		const errors = (async () => {
			try {
				for await (const chunk of textChunks(child.stderr)) {
					if (worker === child && workerStderr.length < 8192)
						workerStderr += chunk;
				}
			} catch {}
		})();

		void Promise.all([child.exited, replies, errors]).then(() => {
			if (worker !== child) return;
			worker = undefined;
			clearIdleTimer();
			failAllPending(
				workerStderr.trim() ||
					`rex worker exited (${child.signalCode ?? `code ${child.exitCode ?? 'unknown'}`})`,
			);
		});

		return started;
	};

	/** Send the worker one request, named `method` in its failures. */
	const request = async <T>(
		method: string,
		body: Record<string, unknown>,
		callOptions?: {sessionId?: string; timeoutMs?: number},
	): Promise<RexResult<T>> => {
		const timeoutMs = callOptions?.timeoutMs ?? REX_CALL_TIMEOUT_MS;
		const ensured = ensureWorker();
		if (ensured.kind !== 'started') {
			return failed(classifyRexCliError(method, workerArgs, ensured));
		}

		const child = ensured.process;
		const id = ++nextId;

		return new Promise<RexResult<T>>(resolve => {
			const timer = setTimeout(() => {
				const entry = pending.get(id);
				if (!entry) return;
				pending.delete(id);
				entry.resolve(
					failed(
						transportFailure(
							method,
							'timeout',
							`rex ${method} timed out after ${timeoutMs}ms`,
						),
					),
				);
				// Drop a wedged worker so the next request gets a clean connection.
				if (worker === child) shutdownWorker();
			}, timeoutMs);

			pending.set(id, {
				method,
				resolve: resolve as (result: RexResult<unknown>) => void,
				timer,
			});
			updateIdleState();

			const payload = JSON.stringify({
				id,
				...body,
				session_id: callOptions?.sessionId ?? null,
			});
			const bytes = Buffer.byteLength(payload, 'utf8');
			void writeStdin(child.stdin, `${bytes}\n${payload}`).then(written => {
				if (written.kind === 'written' || worker !== child) return;
				const stderr = workerStderr.trim();
				shutdownWorker();
				// The pipe to the worker refused the request: the worker is gone,
				// which is no failure to reach the server.
				failAllPending(
					stderr || `rex worker exited (${written.error.message})`,
				);
			});
		});
	};

	const client: RexClient = {
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			callOptions?: {sessionId?: string; timeoutMs?: number},
		): Promise<RexResult<T>> {
			return request<T>(method, {method, args: args ?? null}, callOptions);
		},

		async callInOrder(calls, callOptions) {
			const [first] = calls;
			if (!first) return [];
			const replied = await request<
				Array<
					| {ok: true; result?: Record<string, unknown>}
					| {ok: false; error?: string}
				>
			>(first.method, {calls}, callOptions);
			if (!replied.ok) return [replied];
			return replied.value.map((reply, index) => {
				if (reply.ok) return succeeded(reply.result ?? {});
				const failure = classifyRexErrorMessage(
					calls[index]!.method,
					reply.error ?? 'rex rpc failed',
				);
				if (failure.kind === 'transport') giveUpWorker(failure);
				return failed(failure);
			});
		},

		async sendKeys(sessionId, blockId, keys) {
			if (keys.length === 0) return succeeded(undefined);
			const argv = [
				...baseArgs,
				'send-key',
				'-s',
				sessionId,
				'-b',
				blockId,
				...keys,
			];
			const ran = await runRex(argv, 'send-key', {
				env,
				timeoutMs: REX_CALL_TIMEOUT_MS,
			});
			return ran.ok ? succeeded(undefined) : ran;
		},

		streamEvents(streamOptions, handlers) {
			const argv = [...baseArgs, 'events', '--json'];
			if (streamOptions.sessionId) argv.push('-s', streamOptions.sessionId);
			if (streamOptions.all) argv.push('--all');

			let closed = false;
			let ended = false;
			const finish = (reason: string) => {
				if (ended) return;
				ended = true;
				handlers.onEnd(reason);
			};

			const started = startProcess('rex', argv, {
				env,
				stdout: 'pipe',
				stderr: 'pipe',
			});
			if (started.kind !== 'started') {
				const reason = commandFailedMessage('rex', argv, started);
				queueMicrotask(() => {
					finish(reason);
				});
				return {
					close() {
						closed = true;
						ended = true;
					},
				};
			}

			const onLine = (line: string) => {
				try {
					const parsed = JSON.parse(line) as RexEvent;
					if (
						parsed &&
						typeof parsed.type === 'string' &&
						typeof parsed.payload === 'object' &&
						parsed.payload !== null
					) {
						handlers.onEvent(parsed);
					}
				} catch {
					// Ignore non-JSON diagnostic lines in stream.
				}
			};

			const child = started.process;
			let stderr = '';
			const events = (async () => {
				let buffer = '';
				try {
					for await (const chunk of textChunks(child.stdout)) {
						if (closed) break;
						buffer += chunk;
						for (;;) {
							const newline = buffer.indexOf('\n');
							if (newline === -1) break;
							const line = buffer.slice(0, newline).trim();
							buffer = buffer.slice(newline + 1);
							if (line) onLine(line);
						}
					}
				} catch {
					// The exit below ends the stream.
				}
			})();
			const errors = (async () => {
				try {
					for await (const chunk of textChunks(child.stderr)) {
						if (stderr.length < 4096) stderr += chunk;
					}
				} catch {}
			})();
			void Promise.all([child.exited, events, errors]).then(() => {
				finish(
					stderr.trim() ||
						`rex events exited (${child.signalCode ?? `code ${child.exitCode ?? 'unknown'}`})`,
				);
			});

			return {
				close() {
					if (closed) return;
					closed = true;
					ended = true;
					child.kill('SIGTERM');
				},
			};
		},
	};
	realClients.set(client, options.stateDb);
	return client;
}
