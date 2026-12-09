import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {paneCommand} from './proxied-program.ts';
import {loadPty, PtyProcess} from './pty.ts';
import {teardown} from '../test/helpers/teardown.ts';

await loadPty();

test("a proxied pane runs the program in its pty's foreground, not the proxy", async () => {
	const program = new PtyProcess(
		['/bin/sh', '-c', 'exec sleep 30'],
		{rows: 24, cols: 80, xPixels: 0, yPixels: 0},
		() => undefined,
	);
	teardown(() => {
		program.kill('SIGKILL');
	});
	await delay(300);
	expect(await paneCommand('pappardelle', program.ttyName)).toBe('sleep');
	expect(await paneCommand('zsh', '')).toBe('zsh');
});
