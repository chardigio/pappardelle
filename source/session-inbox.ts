// A Claude Code session's inbox socket: Claude Code starts a turn in an idle
// session with what is posted there, as a message from another session, so a
// note never goes through the input box a person may be typing in.

import {connectLineSocket, type LineSocket} from './line-socket.ts';

export type SessionInbox = {socket: string; token: string | undefined};

/** The inbox of the Claude Code session this process runs under, if any. */
export function sessionInboxFromEnv(
	env: NodeJS.ProcessEnv,
): SessionInbox | null {
	const socket = env['CLAUDE_CODE_MESSAGING_SOCKET'];
	return socket
		? {socket, token: env['CLAUDE_CODE_MESSAGING_TOKEN'] || undefined}
		: null;
}

const POST_TIMEOUT_MS = 2000;

/** Whether `text` was handed to the inbox; it gives no reply either way. */
export async function postToSession(
	inbox: SessionInbox,
	text: string,
): Promise<boolean> {
	const posted = Promise.withResolvers<boolean>();
	let connection: LineSocket | undefined;
	let finished = false;
	const finish = (taken: boolean) => {
		finished = true;
		clearTimeout(timer);
		connection?.close();
		posted.resolve(taken);
	};

	const timer = setTimeout(() => {
		finish(false);
	}, POST_TIMEOUT_MS);

	void connectLineSocket(inbox.socket, opened => {
		connection = opened;
		if (finished) {
			opened.close();
		} else {
			const lines = [
				...(inbox.token ? [{type: 'auth', token: inbox.token}] : []),
				{type: 'user', message: {role: 'user', content: text}},
			];
			opened.write(lines.map(line => `${JSON.stringify(line)}\n`).join(''));
			void opened.written().then(finish);
		}

		return {line() {}, closed() {}};
	}).then(dialed => {
		if (dialed.kind !== 'connected') finish(false);
	});

	return posted.promise;
}
