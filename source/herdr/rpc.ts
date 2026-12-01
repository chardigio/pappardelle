// Requests to a herdr session server over its socket.
//
// The server answers one request per connection: a second line on the same
// connection is never read. So each request dials, writes one JSON line,
// reads one JSON line and hangs up. Viewers are placed, moved, closed and
// focused this way, which the `herdr` CLI cannot do: its `pane split` takes no
// command and its `pane focus` only moves to a neighbour.

import {connect} from 'node:net';
import {
	failed,
	reportedFailure,
	succeeded,
	transportFailure,
	type HerdrResult,
} from './failure.ts';

/** One request to the herdr server, answered with its `result` object. */
export type HerdrRpc = (
	method: string,
	params: Record<string, unknown>,
) => Promise<HerdrResult<Record<string, unknown>>>;

export const HERDR_REQUEST_TIMEOUT_MS = 15_000;

type Answer = {
	result?: unknown;
	error?: {code?: string; message?: string};
};

export function herdrRpc(
	socket: string,
	timeoutMs = HERDR_REQUEST_TIMEOUT_MS,
): HerdrRpc {
	return async (method, params) =>
		new Promise(resolve => {
			const connection = connect(socket);
			let buffer = '';
			const finish = (result: HerdrResult<Record<string, unknown>>) => {
				clearTimeout(timer);
				connection.destroy();
				resolve(result);
			};

			const timer = setTimeout(() => {
				finish(
					failed(
						transportFailure(
							'herdr',
							method,
							'timeout',
							`no answer within ${timeoutMs}ms`,
						),
					),
				);
			}, timeoutMs);

			connection.setEncoding('utf8');
			connection.once('connect', () => {
				connection.write(`${JSON.stringify({id: 'ppd', method, params})}\n`);
			});
			connection.on('error', (error: NodeJS.ErrnoException) => {
				finish(
					failed(
						error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
							? reportedFailure({
									source: 'herdr',
									call: method,
									code: 'server_not_running',
									message: `no herdr server at ${socket}`,
								})
							: transportFailure('herdr', method, 'connect', error.message),
					),
				);
			});
			connection.on('data', (chunk: string) => {
				buffer += chunk;
				const end = buffer.indexOf('\n');
				if (end !== -1) finish(parseAnswer(method, buffer.slice(0, end)));
			});
			connection.on('close', () => {
				finish(
					failed(
						transportFailure(
							'herdr',
							method,
							'closed',
							`${socket} hung up without an answer`,
						),
					),
				);
			});
		});
}

function parseAnswer(
	method: string,
	line: string,
): HerdrResult<Record<string, unknown>> {
	let answer: Answer;
	try {
		answer = JSON.parse(line) as Answer;
	} catch {
		return failed(
			transportFailure('herdr', method, 'unreadable', line.slice(0, 200)),
		);
	}

	if (answer.error) {
		return failed(
			reportedFailure({
				source: 'herdr',
				call: method,
				code: answer.error.code ?? null,
				message: answer.error.message ?? 'unknown error',
			}),
		);
	}

	return typeof answer.result === 'object' && answer.result !== null
		? succeeded(answer.result as Record<string, unknown>)
		: succeeded({});
}
