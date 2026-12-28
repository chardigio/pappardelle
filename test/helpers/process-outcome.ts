import type {ProcessOutcome} from '../../source/subprocess.ts';
import type {AsyncTmuxRunner} from '../../source/tmux.ts';
import {tmuxResult, type TmuxResult} from '../../source/tmux-result.ts';

export function exited(code: number, stderr = '', stdout = ''): ProcessOutcome {
	return {kind: 'exited', code, stdout, stderr};
}

export const NOT_FOUND: ProcessOutcome = {kind: 'not-found'};

export const TIMED_OUT: ProcessOutcome = {
	kind: 'timed-out',
	timeoutMs: 1,
	stdout: '',
	stderr: '',
};

/** tmux refusing a command, as a `tmux` process answers it. */
export function tmuxRefused(stderr = ''): TmuxResult {
	return tmuxResult(exited(1, stderr));
}

/**
 * A fake tmux that runs every command it is sent and answers with its stdout,
 * or with the result the fake gives for a command it refuses.
 */
export function answering(
	answer: (
		args: string[],
	) => string | TmuxResult | Promise<string | TmuxResult>,
): AsyncTmuxRunner {
	return async args => {
		const answered = await answer(args);
		return typeof answered === 'string'
			? {status: 0, stdout: answered}
			: answered;
	};
}
