import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {isAlive} from '../../test/helpers/processes.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {until} from '../../test/helpers/wait.ts';
import {loadPty, PtyProcess} from '../pty.ts';
import {heldCommandScript, holdCommand} from './held-command.ts';

async function runHeld(command: string) {
	await loadPty();
	const held = await holdCommand(command);
	teardown(held.dispose);
	let output = '';
	let code: number | undefined;
	const program = new PtyProcess(
		['/bin/sh', '-c', held.script],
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
	return {held, program, output: () => output, code: () => code};
}

test('a command that works closes its popup at once', async () => {
	const {held, program, output} = await runHeld('echo done');
	expect(await program.exited).toBe(0);
	expect(output()).not.toContain('press Enter');
	expect(await held.exitCode()).toBe(0);
});

test('a failed command keeps its output up until Enter, even one that left the terminal raw', async () => {
	const {held, program, output, code} = await runHeld(
		"echo 'no such model'; stty raw -echo; exit 3",
	);
	await until(() => output().includes('press Enter to close'), {
		frame: output,
	});
	expect(output()).toContain('no such model');
	expect(await held.exitCode()).toBe(3);
	expect(code()).toBeUndefined();

	program.write('\r');
	expect(await program.exited).toBe(3);
});

const never = new Promise<void>(() => {});

test('ending a command ends one that ignores being hung up', async () => {
	const pidPath = path.join(tempDir('held-command-'), 'pid');
	const {held, program} = await runHeld(
		`trap '' HUP TERM; echo $$ > ${pidPath}; while :; do sleep 0.1; done`,
	);
	await until(() => existsSync(pidPath) && readFileSync(pidPath).length > 0);
	const pid = Number(readFileSync(pidPath, 'utf8'));
	expect(await held.exitCode()).toBeUndefined();

	await held.end(never, () => {});
	await program.exited;
	expect(isAlive(pid)).toBe(false);
});

test('ending a failed command ends the wait for Enter', async () => {
	const {held, program, output} = await runHeld('exit 3');
	await until(() => output().includes('press Enter to close'), {
		frame: output,
	});
	await held.end(never, () => {});
	// Enter would have ended it with 3.
	expect(await program.exited).not.toBe(3);
});

test('a command cancelled before its popup opened never runs', async () => {
	const dir = tempDir('held-command-');
	const cancelPath = path.join(dir, 'cancelled');
	const ranPath = path.join(dir, 'ran');
	await Bun.write(cancelPath, '');
	const script = heldCommandScript(`echo ran > '${ranPath}'`, {
		readyPath: path.join(dir, 'ready'),
		cancelPath,
		statusPath: path.join(dir, 'exit-code'),
	});
	const shell = Bun.spawn(['/bin/sh', '-c', script]);
	expect(await shell.exited).toBe(0);
	expect(existsSync(ranPath)).toBe(false);
});

test('ending a command whose popup never opened ends at once', async () => {
	const held = await holdCommand('true');
	teardown(held.dispose);
	let timeouts = 0;
	await held.end(Promise.resolve(), () => {
		timeouts++;
	});
	expect(timeouts).toBe(0);
});
