// A Claude Code session's inbox socket: Claude Code starts a turn in an idle
// session with what is posted there, as a message from another session, so a
// note never goes through the input box a person may be typing in.

import net from 'node:net';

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
	return new Promise(resolve => {
		const connection = net.createConnection(inbox.socket);
		const done = (posted: boolean) => {
			connection.destroy();
			resolve(posted);
		};

		connection.setTimeout(POST_TIMEOUT_MS, () => {
			done(false);
		});
		connection.on('error', () => {
			done(false);
		});
		connection.on('connect', () => {
			const lines = [
				...(inbox.token ? [{type: 'auth', token: inbox.token}] : []),
				{type: 'user', message: {role: 'user', content: text}},
			];
			connection.end(
				lines.map(line => `${JSON.stringify(line)}\n`).join(''),
				() => {
					done(true);
				},
			);
		});
	});
}
