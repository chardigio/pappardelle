import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
	openPopupTerminal,
	type PopupTerminal,
} from '../source/popup/terminal.ts';
import {runCommandPopup} from '../source/popup/host.ts';
import {createPopupLayer} from '../source/popup/layer.ts';
import {shellQuote} from '../source/shell-quote.ts';
import {requireTmuxGuard} from '../test/helpers/tmux-guard-check.ts';
import {until} from '../test/helpers/wait.ts';

requireTmuxGuard();

// Popups only show on an attached client, so this attaches a real one in a
// pty to a throwaway server. A popup the rail is done with must close and
// release its pty; a stuck one keeps every key the user types.
const root = mkdtempSync(path.join(tmpdir(), 'pappa-popup-close-'));
const socket = path.join(root, 'tmux.sock');
// tmux closes whichever popup is on the client when a `display-popup -C`
// arrives, and on a loaded machine one can arrive well after the close that
// sent it. Every -C here arrives half a second late, so a popup opened right
// after a close stays open only if the open waits for it.
const realTmux = Bun.which('tmux');
assert.ok(realTmux, 'tmux is not on PATH');
writeFileSync(
	path.join(root, 'tmux'),
	[
		'#!/bin/sh',
		'case " $* " in *" display-popup "*"-C "*) sleep 0.5 ;; esac',
		`exec ${shellQuote(realTmux)} "$@"`,
	].join('\n'),
	{mode: 0o755},
);
process.env['PATH'] = `${root}:${process.env['PATH'] ?? ''}`;
const tmux = (args: string[]) =>
	execFileSync('tmux', ['-S', socket, ...args], {encoding: 'utf8'});

async function settles(promise: Promise<unknown>, ms: number) {
	return Promise.race([
		promise.then(() => true),
		Bun.sleep(ms).then(() => false),
	]);
}

function popupTtyPath(terminal: PopupTerminal) {
	// A tty.ReadStream carries its fd at runtime; @types/node does not declare it.
	const input = terminal.input as typeof terminal.input & {fd: number};
	return readlinkSync(`/proc/self/fd/${input.fd}`);
}

function fdsOn(ttyPath: string) {
	return readdirSync('/proc/self/fd').filter(fd => {
		try {
			return readlinkSync(`/proc/self/fd/${fd}`).startsWith(ttyPath);
		} catch {
			return false;
		}
	});
}

// What the OpenTUI renderer leaves behind on the popup's input: a read that
// was started, then paused when it tore down.
async function readLikeRenderer(terminal: PopupTerminal) {
	const onData = () => {};
	terminal.input.setRawMode(true);
	terminal.input.on('data', onData);
	await Bun.sleep(200);
	terminal.input.setRawMode(false);
	terminal.input.removeListener('data', onData);
	terminal.input.pause();
}

let client: ReturnType<typeof Bun.spawn> | undefined;
try {
	execFileSync('tmux', [
		'-S',
		socket,
		'-f',
		'/dev/null',
		'new-session',
		'-d',
		'-s',
		'host',
		'-x',
		'120',
		'-y',
		'40',
		'sleep 600',
	]);
	let clientOutput = '';
	// CI runners have no TERM, and tmux refuses to attach without one.
	client = Bun.spawn(['tmux', '-S', socket, 'attach', '-t', 'host'], {
		env: {...process.env, TERM: 'xterm-256color'},
		terminal: {
			cols: 120,
			rows: 40,
			data(_terminal, chunk) {
				clientOutput += new TextDecoder().decode(chunk);
			},
		},
	});
	await until(
		() => tmux(['list-clients', '-F', '#{client_name}']).trim() !== '',
		{
			what: 'a tmux client to attach',
			frame: () => JSON.stringify(clientOutput.slice(-300)),
			intervalMs: 50,
		},
	);

	process.env['TMUX'] = `${socket},0,0`;
	delete process.env['TMUX_PANE'];
	const size = {width: 40, height: 10};

	const first = await openPopupTerminal(size);
	assert.ok(first, 'popup did not open');
	const ttyPath = process.platform === 'linux' ? popupTtyPath(first) : '';
	await readLikeRenderer(first);
	first.close();
	assert.ok(
		await settles(first.closed, 3000),
		'popup stayed open after close()',
	);
	console.log('PASS a closed popup goes away');
	if (ttyPath) {
		await Bun.sleep(200);
		assert.deepEqual(fdsOn(ttyPath), [], `fds left open on ${ttyPath}`);
		console.log('PASS the rail keeps no fd on the closed popup pty');
	}

	const second = await openPopupTerminal(size);
	assert.ok(second, 'popup did not reopen right after a close');
	assert.equal(
		await settles(second.closed, 1000),
		false,
		'a popup opened right after a close was closed with it',
	);
	second.close();
	assert.ok(await settles(second.closed, 3000), 'second popup stayed open');
	console.log('PASS a popup opened right after a close stays open');

	// A command popup runs whatever the user's default-shell is.
	tmux(['set-option', '-g', 'default-shell', Bun.which('false')!]);
	const failing = runCommandPopup(
		createPopupLayer(null),
		"echo 'no such model'; exit 3",
		{cwd: root, title: ' check '},
	);
	const shown = (text: string) => async () => clientOutput.includes(text);
	await until(shown('press Enter to close'), {
		what: 'the failed command to wait for Enter',
		frame: () => JSON.stringify(clientOutput.slice(-600)),
	});
	assert.ok(clientOutput.includes('no such model'));
	assert.equal(
		await settles(failing, 500),
		false,
		'the popup of a failed command closed before its output could be read',
	);
	client.terminal!.write('\r');
	assert.equal(await failing, 3);
	// A popup still on the client would take the key.
	client.terminal!.write('typed after the popup\r');
	await until(
		() => tmux(['capture-pane', '-p', '-t', 'host']).includes('typed after'),
		{
			what: 'a key to reach the pane once the popup has closed',
			frame: () => JSON.stringify(clientOutput.slice(-600)),
		},
	);
	console.log("PASS a failed command's popup closes on Enter");
} finally {
	try {
		tmux(['kill-server']);
	} catch {}

	client?.kill();
	rmSync(root, {recursive: true, force: true});
}
