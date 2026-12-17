import {test, expect} from 'bun:test';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {
	readTmux,
	tmuxFailedMessage,
	tmuxFailure,
	tmuxResult,
	type TmuxResult,
} from './tmux-result.ts';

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

const timedOut = tmuxResult({
	kind: 'timed-out',
	timeoutMs: 5000,
	stdout: '',
	stderr: '',
});

// The CLI verbs and the rail print these.
test('a tmux that gave no answer says why', () => {
	expect(tmuxFailure(tmuxResult({kind: 'not-found'}))).toBe(
		'Executable not found in $PATH: "tmux"',
	);
	expect(
		tmuxFailure(
			tmuxResult({kind: 'spawn-failed', error: new Error('EACCES: denied')}),
		),
	).toBe('EACCES: denied');
	expect(timedOut).toStrictEqual({
		status: null,
		noStatus: {kind: 'timed-out', timeoutMs: 5000, stdout: '', stderr: ''},
	});
	expect(tmuxFailure(timedOut)).toBe('tmux timed out after 5 s');
	expect(
		tmuxFailure(
			tmuxResult({kind: 'signaled', signal: 'SIGKILL', stdout: '', stderr: ''}),
		),
	).toBe('tmux exited without a status');
	expect(tmuxFailure({status: null, noStatus: {kind: 'control-closed'}})).toBe(
		'tmux control client closed',
	);
	expect(
		tmuxFailure({status: 1, stdout: '', stderr: 'no server running\n'}),
	).toBe('no server running');
	expect(tmuxFailure({status: 1, stdout: ''})).toBe('tmux exited 1');
});

test('a command list read for its output throws what tmux said, naming the command', async () => {
	const args = ['has-session', '-t', '=A:'];
	const answer = (result: TmuxResult) => async () => result;
	expect(await readTmux(answer({status: 0, stdout: 'out\n'}), args)).toBe(
		'out\n',
	);
	const refused = await rejectionOf(
		readTmux(
			answer({status: 1, stdout: '', stderr: "can't find session: A\n"}),
			args,
		),
	);
	expect(refused.message).toBe(
		"Command failed: tmux has-session -t =A:\ncan't find session: A\n",
	);
	expect(tmuxFailedMessage(args, timedOut)).toBe(
		'tmux has-session -t =A: timed out after 5 s',
	);
});
