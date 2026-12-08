// Requests to a herdr session server over its socket.
//
// The server answers one request per connection: a second line on the same
// connection is never read. So each request dials, writes one JSON line,
// reads one JSON line and hangs up. Viewers are placed, moved, closed and
// focused this way, which the `herdr` CLI cannot do: its `pane split` takes no
// command and its `pane focus` only moves to a neighbour.

import {connectLineSocket, type LineSocket} from '../line-socket.ts';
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
	return async (method, params) => {
		const answer =
			Promise.withResolvers<HerdrResult<Record<string, unknown>>>();
		let connection: LineSocket | undefined;
		let answered = false;
		const finish = (result: HerdrResult<Record<string, unknown>>) => {
			answered = true;
			clearTimeout(timer);
			connection?.close();
			answer.resolve(result);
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

		const dialed = await connectLineSocket(socket, opened => {
			connection = opened;
			// A server too busy to accept can outlast the timeout.
			if (answered) opened.close();
			else opened.write(`${JSON.stringify({id: 'ppd', method, params})}\n`);
			return {
				line(line) {
					finish(parseAnswer(method, line));
				},
				closed() {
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
				},
			};
		});
		if (dialed.kind !== 'connected') {
			finish(
				failed(
					dialed.kind === 'nobody-listening'
						? reportedFailure({
								source: 'herdr',
								call: method,
								code: 'server_not_running',
								message: `no herdr server at ${socket}`,
							})
						: transportFailure('herdr', method, 'connect', dialed.message),
				),
			);
		}

		return answer.promise;
	};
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
