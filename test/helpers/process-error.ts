import {ProcessError} from '../../source/subprocess.ts';
import type {TmuxResult} from '../../source/tmux.ts';

/** What a stdout runner throws for a command that exited with `code`. */
export function exitError(stderr = '', code = 1, command = 'tmux') {
	return new ProcessError(command, [], {
		kind: 'exited',
		code,
		stdout: '',
		stderr,
	});
}

/** What a stdout runner throws for a command that isn't installed. */
export function notFoundError(command: string) {
	return new ProcessError(command, [], {kind: 'not-found'});
}

/** What a stdout runner throws for a tmux call that a result runner answered with `result`. */
export function tmuxError(args: readonly string[], result: TmuxResult) {
	const output = {stdout: result.stdout, stderr: result.stderr ?? ''};
	return new ProcessError(
		'tmux',
		args,
		result.status === null
			? {kind: 'timed-out', ...output}
			: {kind: 'exited', code: result.status, ...output},
	);
}
