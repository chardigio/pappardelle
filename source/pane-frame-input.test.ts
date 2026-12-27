// A frame host on a pty of its own, with no tmux above it.
import {Buffer} from 'node:buffer';
import {createReadStream, existsSync, write, writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {expect, test} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {loadPty, openPty, spawnOnPty} from './pty.ts';
import {internalEntryCommand} from './runtime.ts';

await loadPty();
const writeTo = promisify(write);

test('input waits for a program that is not reading, then reaches it whole', async () => {
	const dir = tempDir('frame-input-');
	const [ready, go, got] = ['ready', 'go', 'got'].map(name =>
		path.join(dir, name),
	) as [string, string, string];
	const input = Buffer.from(
		Array.from({length: 200_000}, (_, line) => `line ${line}\r`).join(''),
	);
	const pty = openPty({rows: 24, cols: 80, xPixels: 0, yPixels: 0});
	const pid = spawnOnPty(pty, [
		'env',
		'-u',
		'TMUX',
		'-u',
		'TMUX_PANE',
		'TERM=xterm-256color',
		...internalEntryCommand('--internal-pane-frame', 'pane-frame-cli'),
		'--title',
		'x',
		'--',
		'/bin/sh',
		'-c',
		`stty raw -echo; touch ${ready}; until [ -e ${go} ]; do sleep 0.05; done; exec head -c ${input.length} >${got}`,
	]);
	// The frame draws, so its terminal has to be read.
	const screen = createReadStream('', {fd: pty.master});
	screen.on('error', () => undefined).resume();
	teardown(() => {
		process.kill(-pid, 'SIGKILL');
		screen.destroy();
	});
	await until(() => existsSync(ready), {
		what: 'the framed program to start',
		timeoutMs: 20_000,
	});

	let sent = 0;
	const sending = (async () => {
		while (sent < input.length) {
			const chunk = input.subarray(sent, sent + 4096);
			const {bytesWritten} = await writeTo(pty.master, chunk);
			sent += bytesWritten;
		}
	})();
	// Bun reads ahead of what it hands the frame, so how much is taken before the
	// rest is left unread varies: 65 to 373 KB when measured, and this input is
	// several times that. Until nothing more is taken is counted in looks, not
	// time: a process that gets no turn sends nothing either.
	let seen = 0;
	let unchangedLooks = 0;
	await until(
		() => {
			unchangedLooks = sent === seen ? unchangedLooks + 1 : 0;
			seen = sent;
			return unchangedLooks === 100 || sent === input.length;
		},
		{what: 'the input to stop being taken', timeoutMs: 20_000},
	);
	expect(sent).toBeLessThan(input.length);

	writeFileSync(go, '');
	await sending;
	await until(() => existsSync(got) && Bun.file(got).size === input.length, {
		what: 'the program to get its input',
		timeoutMs: 10_000,
	});
	expect(await Bun.file(got).text()).toBe(input.toString());
}, 40_000);
