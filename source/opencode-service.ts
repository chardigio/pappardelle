// OpenCode's background service, reached through `opencode api`, which
// handles its address and password. A space's TUI shares the service unless
// it was started with a server of its own.

import {realpath} from 'node:fs/promises';
import path from 'node:path';
import {
	CHANNEL_TIMEOUT_MS,
	lastLine,
	runChannelCommand,
	type ChannelCommand,
	type ChannelRun,
} from './agent-endpoint.ts';
import type {Unavailable} from './backend-port.ts';

const HTTP_CLIENT_ERROR = /^HTTP 4\d\d /m;

type OpencodeSession = {
	id?: unknown;
	location?: {directory?: unknown};
	time?: {viewed?: unknown; updated?: unknown};
};

/**
 * The space's session among every session the service holds: the one in the
 * agent's directory that was viewed last, which is the one its TUI shows.
 */
export async function opencodeSessionFor(
	listing: string,
	directory: string,
): Promise<string | undefined> {
	let sessions: OpencodeSession[];
	try {
		const parsed = JSON.parse(listing) as {data?: unknown};
		sessions = Array.isArray(parsed.data)
			? (parsed.data as OpencodeSession[])
			: [];
	} catch {
		return undefined;
	}

	const [here, ...dirs] = await Promise.all([
		canonical(directory),
		...sessions.map(async session => {
			const dir = session.location?.directory;
			return typeof dir === 'string' ? canonical(dir) : undefined;
		}),
	]);
	let best: {id: string; at: number} | undefined;
	for (const [index, session] of sessions.entries()) {
		if (typeof session.id !== 'string' || dirs[index] !== here) continue;
		const at = Number(session.time?.viewed ?? session.time?.updated ?? 0);
		if (!best || at > best.at) best = {id: session.id, at};
	}

	return best?.id;
}

/** The `message` of the JSON error `opencode api` prints above its HTTP status. */
function apiErrorMessage(output: string): string | undefined {
	for (const line of output.split('\n')) {
		try {
			const parsed = JSON.parse(line) as {message?: unknown};
			if (typeof parsed.message === 'string') return parsed.message;
		} catch {}
	}

	return undefined;
}

async function canonical(directory: string): Promise<string> {
	try {
		return await realpath(directory);
	} catch {
		return path.resolve(directory);
	}
}

export type ApiResult =
	| {kind: 'ok'; body: string}
	/** The service turned the request down (HTTP 4xx): nothing was done. */
	| {kind: 'rejected'; detail: string}
	| {kind: 'failed'; detail: string};

export type OpencodeService = {
	/** The session the space's TUI shows, in the agent's directory. */
	session(): Promise<{kind: 'session'; id: string} | Unavailable>;
	call(
		method: 'GET' | 'POST',
		route: string,
		data?: unknown,
	): Promise<ApiResult>;
};

export function opencodeService(
	command: ChannelCommand,
	run: ChannelRun = runChannelCommand,
): OpencodeService {
	const opencode = async (...args: string[]) =>
		run(command.executable, args, {
			env: command.env,
			cwd: command.cwd,
			timeoutMs: CHANNEL_TIMEOUT_MS,
		});
	return {
		async session() {
			// `opencode api` starts the service when none runs, and then the
			// space's TUI isn't on it; `service status` only looks.
			const status = await opencode('service', 'status');
			if (
				status.kind !== 'exited' ||
				status.code !== 0 ||
				!status.stdout.trim().startsWith('http')
			) {
				return {kind: 'unavailable', reason: 'no OpenCode service is running'};
			}

			const listing = await opencode('api', 'GET', '/api/session');
			if (listing.kind !== 'exited' || listing.code !== 0) {
				return {
					kind: 'unavailable',
					reason: 'the OpenCode service did not answer',
				};
			}

			const id = await opencodeSessionFor(listing.stdout, command.cwd);
			return id
				? {kind: 'session', id}
				: {
						kind: 'unavailable',
						reason: `no OpenCode session in ${command.cwd}`,
					};
		},
		async call(method, route, data) {
			const result = await opencode(
				'api',
				method,
				route,
				...(data === undefined ? [] : ['--data', JSON.stringify(data)]),
			);
			if (result.kind === 'exited' && result.code === 0)
				return {kind: 'ok', body: result.stdout};
			if (result.kind !== 'exited')
				return {
					kind: 'failed',
					detail:
						result.kind === 'timed-out'
							? 'opencode api timed out'
							: result.message,
				};
			const output = `${result.stdout}\n${result.stderr}`;
			const detail = apiErrorMessage(output) ?? lastLine(output);
			return HTTP_CLIENT_ERROR.test(output)
				? {kind: 'rejected', detail}
				: {kind: 'failed', detail};
		},
	};
}
