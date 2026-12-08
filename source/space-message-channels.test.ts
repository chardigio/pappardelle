import {expect, test} from 'bun:test';
import {runChannelCommand} from './space-message-channels.ts';

const run = async (executable: string, args: string[], timeoutMs = 5000) =>
	runChannelCommand(executable, args, {
		env: process.env,
		cwd: process.cwd(),
		timeoutMs,
	});

test('a side command that exits hands back its code and output', async () => {
	expect(await run('sh', ['-c', 'echo out; echo err >&2; exit 3'])).toEqual({
		kind: 'exited',
		code: 3,
		stdout: 'out\n',
		stderr: 'err\n',
	});
});

test('a side command that is not installed never started', async () => {
	expect(await run('pappardelle-no-such-command', [])).toEqual({
		kind: 'spawn-error',
		message: 'Executable not found in $PATH: "pappardelle-no-such-command"',
	});
});

test('a side command past its time limit timed out', async () => {
	expect(await run('sleep', ['5'], 50)).toEqual({kind: 'timed-out'});
});

test('a side command that writes too much never counts as delivered', async () => {
	expect(await run('head', ['-c', '2000000', '/dev/zero'])).toEqual({
		kind: 'spawn-error',
		message: 'stdout maxBuffer length exceeded',
	});
});
