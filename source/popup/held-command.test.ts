import path from 'node:path';
import {test, expect} from 'bun:test';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {until} from '../../test/helpers/wait.ts';
import {loadPty, PtyProcess} from '../pty.ts';
import {heldCommandScript} from './held-command.ts';

async function runHeld(command: string, statusPath?: string) {
	await loadPty();
	let output = '';
	let code: number | undefined;
	const program = new PtyProcess(
		['/bin/sh', '-c', heldCommandScript(command, statusPath)],
		{rows: 24, cols: 80, xPixels: 0, yPixels: 0},
		bytes => {
			output += bytes.toString();
		},
		{...process.env},
	);
	teardown(async () => {
		await program.kill('SIGKILL');
		await program.close();
	});
	void program.exited.then(exit => {
		code = exit;
	});
	return {program, output: () => output, code: () => code};
}

test('a command that works closes its popup at once', async () => {
	const held = await runHeld('echo done');
	expect(await held.program.exited).toBe(0);
	expect(held.output()).not.toContain('press Enter');
});

test('a failed command keeps its output up until Enter, even one that left the terminal raw', async () => {
	const statusPath = path.join(tempDir('held-command-'), 'exit-code');
	const held = await runHeld(
		"echo 'no such model'; stty raw -echo; exit 3",
		statusPath,
	);
	await until(() => held.output().includes('press Enter to close'), {
		frame: held.output,
	});
	expect(held.output()).toContain('no such model');
	expect(await Bun.file(statusPath).text()).toBe('3');
	expect(held.code()).toBeUndefined();

	held.program.write('\r');
	expect(await held.program.exited).toBe(3);
});
