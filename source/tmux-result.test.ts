import {test, expect} from 'bun:test';
import {blockingTmuxResult, tmuxFailure, tmuxResult} from './tmux.ts';

test('what tmux answered keeps its status and what it wrote', () => {
	expect(
		tmuxResult({
			kind: 'exited',
			code: 1,
			stdout: 'out',
			stderr: "can't find session: A\n",
		}),
	).toStrictEqual({
		status: 1,
		stdout: 'out',
		stderr: "can't find session: A\n",
	});
});

// The CLI verbs and the rail print these.
test('a tmux that gave no answer is worded as each runner has always worded it', () => {
	expect(tmuxFailure(tmuxResult({kind: 'not-found'}))).toBe(
		'Executable not found in $PATH: "tmux"',
	);
	expect(
		tmuxFailure(
			tmuxResult({kind: 'spawn-failed', error: new Error('EACCES: denied')}),
		),
	).toBe('EACCES: denied');

	const timedOut = {kind: 'timed-out', stdout: '', stderr: ''} as const;
	expect(tmuxResult(timedOut)).toStrictEqual({
		status: null,
		stdout: '',
		stderr: '',
	});
	expect(tmuxFailure(tmuxResult(timedOut))).toBe(
		'tmux exited without a status',
	);
	expect(tmuxFailure(blockingTmuxResult(timedOut))).toBe(
		'spawnSync tmux ETIMEDOUT',
	);
	expect(
		tmuxFailure(
			blockingTmuxResult({
				kind: 'signaled',
				signal: 'SIGKILL',
				stdout: '',
				stderr: '',
			}),
		),
	).toBe('tmux exited without a status');
});
