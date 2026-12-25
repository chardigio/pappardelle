import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {isAlive} from '../../test/helpers/processes.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import {until, untilValue} from '../../test/helpers/wait.ts';
import {loadPty, PtyProcess} from '../pty.ts';
import type {RexClient} from './client.ts';
import {rexPopupHost} from './popup.ts';

/**
 * A Rex server that has only what a command popup asks for, and runs the
 * command in a pty of its own as a real one does.
 */
async function commandServer({opening = Promise.resolve()} = {}) {
	await loadPty();
	let program: PtyProcess | undefined;
	let output = '';
	let closes = 0;
	let onClose = () => {};
	const client: RexClient = {
		async call(method, args) {
			const reply = (value: unknown) =>
				({ok: true, value: value as never}) as const;
			switch (method) {
				case 'session.new_layer': {
					await opening;
					const {layout} = args as {
						layout: {block: {options: {command: string[]}}};
					};
					program = new PtyProcess(
						layout.block.options.command,
						{rows: 24, cols: 80, xPixels: 0, yPixels: 0},
						bytes => {
							output += bytes.toString();
						},
						{...process.env},
					);
					return reply({layer_id: 'layer-1', block_ids: ['block-1']});
				}

				case 'com.superlogical.terminal.process': {
					return reply({last_exit: null});
				}

				case 'session.close_layer': {
					closes++;
					return reply({});
				}

				default: {
					return unreachable(method);
				}
			}
		},
		sendKeys: async () => unreachable('no keys are sent'),
		streamEvents: () => unreachable('no events are read'),
	};
	teardown(async () => {
		await program?.kill('SIGKILL');
		await program?.close();
	});
	const popups = rexPopupHost({
		sessionId: 'session-1',
		windowId: 'window-1',
		client,
		getWindowSize: async () => ({cols: 100, rows: 40}),
		onMutationStart() {},
		onMutationEnd() {},
		subscribeLayer(_layerId, _blockId, handlers) {
			onClose = handlers.onClose;
			return () => {};
		},
	});
	return {
		popups,
		output: () => output,
		closes: () => closes,
		closeLayer() {
			onClose();
		},
	};
}

/** A command that ignores being hung up, and its pid once it runs. */
function stubbornCommand() {
	const pidPath = path.join(tempDir('rex-popup-'), 'pid');
	return {
		command: `trap '' HUP TERM; echo $$ > '${pidPath}'; while :; do sleep 0.1; done`,
		pid: async () =>
			untilValue(
				() => (existsSync(pidPath) ? Number(readFileSync(pidPath, 'utf8')) : 0),
				pid => pid > 0,
				{what: 'the command to start'},
			),
	};
}

const options = {cwd: '/', title: 'check'};

test('aborting a command popup ends its command and closes the layer', async () => {
	const server = await commandServer();
	const stubborn = stubbornCommand();
	const quitting = new AbortController();
	const running = server.popups.runCommand(stubborn.command, {
		...options,
		signal: quitting.signal,
	});
	const pid = await stubborn.pid();

	quitting.abort();
	expect(await running).toBeUndefined();
	expect(isAlive(pid)).toBe(false);
	expect(server.closes()).toBe(1);
});

test('aborting a command popup that waits for Enter closes the layer', async () => {
	const server = await commandServer();
	const quitting = new AbortController();
	const running = server.popups.runCommand('exit 3', {
		...options,
		signal: quitting.signal,
	});
	await until(() => server.output().includes('press Enter to close'), {
		frame: server.output,
	});

	quitting.abort();
	expect(await running).toBeUndefined();
	expect(server.closes()).toBe(1);
});

test('a command popup aborted while Rex opens it is ended once it has opened', async () => {
	let open!: () => void;
	const server = await commandServer({
		opening: new Promise(resolve => {
			open = resolve;
		}),
	});
	const quitting = new AbortController();
	const running = server.popups.runCommand('sleep 60', {
		...options,
		signal: quitting.signal,
	});
	quitting.abort();
	open();
	expect(await running).toBeUndefined();
	expect(server.closes()).toBe(1);
});

test('a layer closed under its command ends the command', async () => {
	const server = await commandServer();
	const stubborn = stubbornCommand();
	const running = server.popups.runCommand(stubborn.command, {
		...options,
		signal: new AbortController().signal,
	});
	const pid = await stubborn.pid();

	server.closeLayer();
	expect(await running).toBeUndefined();
	expect(isAlive(pid)).toBe(false);
});
