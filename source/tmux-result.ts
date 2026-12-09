// What a tmux command list came back with, whether a `tmux` process or the
// TUI's control-mode client carried it.

import {commandFailedMessage, type ProcessOutcome} from './subprocess.ts';

export type TmuxResult =
	/**
	 * tmux's answer to the command list: 0, or 1 once a command in it failed,
	 * which stops the rest. A `tmux` process exits with it; the control client
	 * gets it as the reply's end or error.
	 */
	| {status: number; stdout: string; stderr?: string}
	| {status: null; noStatus: TmuxNoStatus};

export type TmuxNoStatus =
	| Exclude<ProcessOutcome, {kind: 'exited'}>
	| {kind: 'control-closed'};

/** What a `tmux` process answered. */
export function tmuxResult(outcome: ProcessOutcome): TmuxResult {
	return outcome.kind === 'exited'
		? {status: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr}
		: {status: null, noStatus: outcome};
}

/** Why a command list did not succeed, for a reason shown to the user. */
export function tmuxFailure(result: TmuxResult): string {
	if (result.status !== null) {
		return result.stderr?.trim() || `tmux exited ${result.status}`;
	}

	const {noStatus} = result;
	switch (noStatus.kind) {
		case 'timed-out': {
			return 'tmux timed out';
		}

		case 'control-closed': {
			return 'tmux control client closed';
		}

		case 'not-found':
		case 'spawn-failed':
		case 'output-too-large': {
			return commandFailedMessage('tmux', [], noStatus);
		}

		case 'signaled': {
			return noStatus.stderr.trim() || 'tmux exited without a status';
		}
	}
}

/**
 * The failure of a command list that a caller does not handle, naming the
 * call: the wording of a failed `tmux` process, with the reason when tmux gave
 * no status.
 */
export function tmuxFailedMessage(
	args: readonly string[],
	result: TmuxResult,
): string {
	const failed = `Command failed: ${['tmux', ...args].join(' ')}`;
	if (result.status === null) return `${failed}\n${tmuxFailure(result)}`;
	return result.stderr ? `${failed}\n${result.stderr}` : failed;
}

/** The stdout of a command list a caller does not branch on; a failure throws. */
export async function readTmux(
	run: (args: string[]) => Promise<TmuxResult>,
	args: string[],
): Promise<string> {
	return tmuxStdout(args, await run(args));
}

/** The stdout of a command list that succeeded; anything else throws. */
export function tmuxStdout(
	args: readonly string[],
	result: TmuxResult,
): string {
	if (result.status === 0) return result.stdout;
	throw new Error(tmuxFailedMessage(args, result));
}
