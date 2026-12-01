// Typing into a space's agent session on the inner tmux server: the tmux
// half of the send rule in agent-send.ts.
import {spawn} from 'node:child_process';
import {keyName, type AgentKey, type NamedKey} from './agent-keys.ts';
import type {Failed, PasteOutcome} from './backend-port.ts';
import {
	defaultInnerTmuxRunner,
	exactSessionTarget,
	innerTmuxArgs,
	TMUX_SERVER_CWD,
	tmuxFailure,
	type OuterTmuxRunner,
} from './tmux.ts';

type TmuxResult = ReturnType<OuterTmuxRunner>;

/** Same shape as `OuterTmuxRunner`, without blocking the TUI's input and rendering. */
export type SendTmuxRunner = (
	args: readonly string[],
	input?: string,
) => TmuxResult | Promise<TmuxResult>;

function spawnTmuxRunnerAsync(
	toArgv: (args: readonly string[]) => string[],
): SendTmuxRunner {
	return async (args, input) =>
		new Promise(resolve => {
			let stdout = '';
			let stderr = '';
			const child = spawn('tmux', toArgv(args), {
				cwd: TMUX_SERVER_CWD,
				stdio: ['pipe', 'pipe', 'pipe'],
				timeout: 5000,
			});
			child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
				stderr += chunk;
			});
			child.on('error', error => {
				resolve({error, status: null, stdout, stderr});
			});
			child.on('close', status => {
				resolve({status, stdout, stderr});
			});
			// tmux exiting early (a bad target) closes stdin under a large paste.
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		});
}

export const defaultInnerSendRunner = spawnTmuxRunnerAsync(innerTmuxArgs);

/**
 * `command` run on `target` after leaving any pane mode, so a viewer scrolled
 * back in copy-mode doesn't take the keys as copy-mode commands while the text
 * still reaches the agent. Both go in one tmux call: a send writes some fifty
 * times, and a call of its own for each leave doubled its tmux round trips.
 */
function outOfPaneMode(target: string, command: readonly string[]): string[] {
	return ['copy-mode', '-q', '-t', target, ';', ...command];
}

const failed = (result: TmuxResult) =>
	result.error !== undefined || result.status !== 0;

// The target names the session exactly, so tmux saying it can't find it, or
// that no server runs, means the agent is gone.
function outcomeOf(result: TmuxResult): {kind: 'no-session'} | Failed {
	return /can't find|no server running|error connecting/.test(
		result.stderr ?? '',
	)
		? {kind: 'no-session'}
		: {kind: 'failed', reason: tmuxFailure(result)};
}

/**
 * Agents detect a fast burst of keystrokes as a paste and turn an Enter that
 * arrives inside it into a newline: Codex does this even when Enter is its own
 * `send-keys` call, and drops the newlines of text typed key by key. A
 * bracketed paste marks where the text ends, so the Enter after it submits.
 * `-r` keeps newlines as LF, so an app without bracketed paste mode does not
 * receive each line as a separate submit. The text goes through stdin because
 * tmux rejects a command line over ~16KB.
 *
 * `-d` only deletes the buffer when the paste succeeds, so a failed paste
 * deletes it explicitly rather than leave the prompt on the server.
 */
export async function pasteIntoPane(
	runner: SendTmuxRunner,
	target: string,
	text: string,
): Promise<PasteOutcome> {
	const buffer = `pappardelle-send-${process.pid}`;
	const loaded = await runner(['load-buffer', '-b', buffer, '-'], text);
	if (failed(loaded)) return outcomeOf(loaded);
	const pasted = await runner(
		outOfPaneMode(target, [
			'paste-buffer',
			'-p',
			'-d',
			'-r',
			'-b',
			buffer,
			'-t',
			target,
		]),
	);
	if (failed(pasted)) {
		await runner(['delete-buffer', '-b', buffer]);
		return outcomeOf(pasted);
	}

	return {kind: 'pasted'};
}

/** tmux's own names, which are also the names people type. */
const TMUX_NAMED_KEYS: Record<NamedKey, string> = {
	Enter: 'Enter',
	Escape: 'Escape',
	Tab: 'Tab',
	'S-Tab': 'S-Tab',
	BTab: 'BTab',
	Up: 'Up',
	Down: 'Down',
	Left: 'Left',
	Right: 'Right',
	Home: 'Home',
	End: 'End',
	PageUp: 'PageUp',
	PageDown: 'PageDown',
	Delete: 'Delete',
	Insert: 'Insert',
	BSpace: 'BSpace',
	Space: 'Space',
};

/**
 * tmux types every key there is. It splits its arguments into commands at one
 * ending in `;`, so a `;` key (or `M-;`) is escaped: unescaped, whatever came
 * after it would run as a tmux command.
 */
export function tmuxKeyName(key: AgentKey): string {
	const name = key.kind === 'named' ? TMUX_NAMED_KEYS[key.name] : keyName(key);
	return name.endsWith(';') ? `${name.slice(0, -1)}\\;` : name;
}

/** Press `keys` in one `send-keys` call, which writes them in order. */
export async function pressInPane(
	runner: SendTmuxRunner,
	target: string,
	keys: readonly AgentKey[],
): Promise<{kind: 'sent'} | {kind: 'no-session'} | Failed> {
	const pressed = await runner(
		outOfPaneMode(target, [
			'send-keys',
			'-t',
			target,
			...keys.map(key => tmuxKeyName(key)),
		]),
	);
	return failed(pressed) ? outcomeOf(pressed) : {kind: 'sent'};
}

/**
 * Resolve a per-issue session name to a `send-keys` target on the inner socket.
 * `=` forces an exact match, so `STA-1` never falls through to `STA-12` by prefix.
 */
export async function resolveInnerSessionTarget(
	sessionName: string,
	runner: SendTmuxRunner = defaultInnerSendRunner,
): Promise<string | null> {
	const result = await runner(['list-sessions', '-F', '#{session_name}']);
	if (result.error || result.status !== 0) return null;
	const live = result.stdout.trim().split('\n');
	return live.includes(sessionName) ? exactSessionTarget(sessionName) : null;
}

/** `resolveInnerSessionTarget` for the CLI verbs, which run tmux synchronously. */
export function resolveInnerSessionTargetSync(
	sessionName: string,
	runner: OuterTmuxRunner = defaultInnerTmuxRunner,
): string | null {
	const result = runner(['list-sessions', '-F', '#{session_name}']);
	if (result.error || result.status !== 0) return null;
	const live = result.stdout.trim().split('\n');
	return live.includes(sessionName) ? exactSessionTarget(sessionName) : null;
}

export function sleepSync(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
