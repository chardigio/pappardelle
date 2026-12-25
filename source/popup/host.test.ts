import {test, expect} from 'bun:test';
import {spawnSync} from 'node:child_process';
import {openPopup, runCommandPopup, type ShowPopup} from './host.ts';
import {closePopupLayer} from './layer.ts';
import type {PopupActions, PopupSpec} from './spec.ts';
import type {PopupSize} from './size.ts';
import {memoryTuiServices} from '../../test/helpers/tui-services.ts';

const services = memoryTuiServices();

const CONFIRM: PopupSpec = {
	kind: 'confirm',
	props: {
		title: 'Close Space',
		message: 'Close space bd-1?',
		isDestructive: true,
	},
};

test('loading the popup host does not initialize the renderer', () => {
	const hostUrl = new URL('host.ts', import.meta.url).href;
	const result = spawnSync(
		process.execPath,
		[
			'-e',
			`
		import {mock} from 'bun:test';
		mock.module('@opentui/core', () => { throw new Error('Renderer initialized before popup use'); });
		await import(${JSON.stringify(hostUrl)});
	`,
		],
		{encoding: 'utf8'},
	);
	expect(result.status, `${result.stderr}`).toBe(0);
});

type FakeDialog = {
	size: PopupSize;
	actions: PopupActions;
	/** How many times the host asked to close the popup. */
	closes: () => number;
	closed: Promise<void>;
	/** The popup going away, as tmux closing it would. */
	closeFromTmux: () => void;
};

/**
 * Stand in for the popup: instead of rendering PopupRoot into a tmux popup,
 * hold the actions and answer by hand.
 */
function fakeTmux() {
	let resolveDialog: (dialog: FakeDialog) => void;
	const dialog = new Promise<FakeDialog>(resolve => {
		resolveDialog = resolve;
	});
	const show: ShowPopup = async (_spec, size, actions) => {
		let closeFromTmux!: () => void;
		const closed = new Promise<void>(resolve => {
			closeFromTmux = resolve;
		});
		let closes = 0;
		resolveDialog({
			size,
			actions,
			closes: () => closes,
			closed,
			closeFromTmux,
		});
		return {
			closed,
			close() {
				closes++;
				closeFromTmux();
			},
		};
	};

	return {show, dialog};
}

const deps = (show: ShowPopup) => ({
	show,
	client: async () => ({args: [], size: {cols: 100, rows: 40}}),
});

const tick = async (ms = 20) =>
	new Promise(resolve => {
		setTimeout(resolve, ms);
	});

test('a popup that cannot be shown is unavailable', async () => {
	const outcome = await openPopup(
		services,
		CONFIRM,
		{},
		deps(async () => undefined),
	);

	expect(outcome).toBe('unavailable');
});

test('the dialog is sized for the client', async () => {
	const tmux = fakeTmux();
	const result = openPopup(services, CONFIRM, {}, deps(tmux.show));
	const dialog = await tmux.dialog;

	expect(dialog.size.width).toBe(72);

	dialog.actions.cancel();
	expect(await result).toBe('cancelled');
	expect(dialog.closes()).toBe(1);
});

test('the popup closes only after the confirm handler finishes', async () => {
	const tmux = fakeTmux();
	let finishDelete!: () => void;
	const deleting = new Promise<void>(resolve => {
		finishDelete = resolve;
	});
	let handlerRan = false;
	const result = openPopup(
		services,
		CONFIRM,
		{
			async onConfirm() {
				handlerRan = true;
				await deleting;
			},
		},
		deps(tmux.show),
	);
	const dialog = await tmux.dialog;

	const confirmed = dialog.actions.confirm();
	await tick();
	expect(handlerRan).toBe(true);
	expect(dialog.closes()).toBe(0);

	finishDelete();
	await confirmed;
	expect(await result).toBe('confirmed');
	expect(dialog.closes()).toBe(1);
});

test('the popup closing before an answer is a cancel, and no handler runs', async () => {
	const tmux = fakeTmux();
	let handlerRan = false;
	const result = openPopup(
		services,
		CONFIRM,
		{
			onConfirm() {
				handlerRan = true;
			},
		},
		deps(tmux.show),
	);
	const dialog = await tmux.dialog;

	dialog.closeFromTmux();
	expect(await result).toBe('cancelled');
	expect(handlerRan).toBe(false);
});

test('the popup closing mid-action does not resolve until the action finishes', async () => {
	const tmux = fakeTmux();
	let finishDelete!: () => void;
	const deleting = new Promise<void>(resolve => {
		finishDelete = resolve;
	});
	let resolved = false;
	const result = openPopup(
		services,
		CONFIRM,
		{onConfirm: async () => deleting},
		deps(tmux.show),
	);
	void result.then(() => {
		resolved = true;
	});
	const dialog = await tmux.dialog;

	void dialog.actions.confirm();
	await tick();
	dialog.closeFromTmux();
	// The dialog unmounting reports a cancel, which must not end the action.
	dialog.actions.cancel();
	await tick();
	expect(resolved).toBe(false);

	finishDelete();
	expect(await result).toBe('confirmed');
});

test('closeBeforeConfirm runs the action only after the popup has closed', async () => {
	const tmux = fakeTmux();
	const order: string[] = [];
	const result = openPopup(
		services,
		CONFIRM,
		{
			closeBeforeConfirm: true,
			onConfirm() {
				order.push('confirm');
			},
		},
		deps(tmux.show),
	);
	const dialog = await tmux.dialog;
	void dialog.closed.then(() => order.push('closed'));

	void dialog.actions.confirm();
	expect(await result).toBe('confirmed');
	expect(order).toStrictEqual(['closed', 'confirm']);
});

test('clearing errors runs the handler, then closes the popup', async () => {
	const tmux = fakeTmux();
	let cleared = false;
	const result = openPopup(
		services,
		{kind: 'errors', props: {errors: []}},
		{
			onClearErrors() {
				cleared = true;
			},
		},
		deps(tmux.show),
	);
	const dialog = await tmux.dialog;

	await dialog.actions.clearErrors();
	expect(await result).toBe('confirmed');
	expect(cleared).toBe(true);
	expect(dialog.closes()).toBe(1);
});

test('the payload the dialog confirms with reaches the handler', async () => {
	const tmux = fakeTmux();
	let received: unknown;
	const result = openPopup(
		services,
		CONFIRM,
		{
			onConfirm(payload) {
				received = payload;
			},
		},
		deps(tmux.show),
	);
	const dialog = await tmux.dialog;

	const choice = {
		kind: 'set',
		state: {id: 'deferred', name: 'Deferred', done: false},
	};
	await dialog.actions.confirm({choice} as never);
	expect(await result).toBe('confirmed');
	expect(received).toStrictEqual({choice});
});

test('onShown fires once the popup is on screen, not before', async () => {
	let shown = false;
	let releaseShow!: () => void;
	const showing = new Promise<void>(resolve => {
		releaseShow = resolve;
	});
	const tmux = fakeTmux();
	const result = openPopup(
		services,
		CONFIRM,
		{
			onShown() {
				shown = true;
			},
		},
		deps(async (...args) => {
			await showing;
			return tmux.show(...args);
		}),
	);
	await tick();
	expect(shown).toBe(false);
	releaseShow();
	const dialog = await tmux.dialog;
	await tick();
	expect(shown).toBe(true);
	dialog.actions.cancel();
	expect(await result).toBe('cancelled');
});

test('a quitting TUI closes the popup on screen, and one already closed is left alone', async () => {
	const services = memoryTuiServices();
	const tmux = fakeTmux();
	let handlerRan = false;
	const result = openPopup(
		services,
		CONFIRM,
		{
			onConfirm() {
				handlerRan = true;
			},
		},
		deps(tmux.show),
	);
	const dialog = await tmux.dialog;
	// The host takes the popup as shown once show() has returned it.
	await new Promise(resolve => {
		setTimeout(resolve, 0);
	});
	void closePopupLayer(services.popups);
	expect(await result).toBe('cancelled');
	expect(dialog.closes()).toBe(1);
	expect(handlerRan).toBe(false);
	void closePopupLayer(services.popups);
	expect(dialog.closes()).toBe(1);
});

test('a popup still opening when the TUI quits closes once it shows', async () => {
	const services = memoryTuiServices();
	let releaseShow!: () => void;
	const showing = new Promise<void>(resolve => {
		releaseShow = resolve;
	});
	const tmux = fakeTmux();
	const result = openPopup(
		services,
		CONFIRM,
		{},
		deps(async (...args) => {
			await showing;
			return tmux.show(...args);
		}),
	);
	await tick();
	void closePopupLayer(services.popups);
	releaseShow();

	expect(await result).toBe('cancelled');
	const dialog = await tmux.dialog;
	expect(dialog.closes()).toBe(1);
	expect(services.popups.shown.size).toBe(0);
});

test('a popup asked for just before the TUI quits never opens', async () => {
	const services = memoryTuiServices();
	let opened = false;
	const result = openPopup(
		services,
		CONFIRM,
		{},
		{
			async client() {
				void closePopupLayer(services.popups);
				return {args: [], size: {cols: 100, rows: 40}};
			},
			async show() {
				opened = true;
				return undefined;
			},
		},
	);

	expect(await result).toBe('cancelled');
	expect(opened).toBe(false);
});

test('a command popup asked for as the TUI quits never opens', async () => {
	const {popups} = memoryTuiServices();
	let ran = false;
	popups.host = {
		clientSize: async () => ({cols: 100, rows: 40}),
		openTerminal: async () => undefined,
		async runCommand() {
			ran = true;
			return 0;
		},
	};
	void closePopupLayer(popups);

	expect(
		await runCommandPopup(popups, 'true', {cwd: '/', title: 'check'}),
	).toBeUndefined();
	expect(ran).toBe(false);
});

test('a quitting TUI ends the command popup on screen', async () => {
	const {popups} = memoryTuiServices();
	popups.host = {
		clientSize: async () => ({cols: 100, rows: 40}),
		openTerminal: async () => undefined,
		runCommand: async (_command, {signal}) =>
			new Promise(resolve => {
				signal.addEventListener('abort', () => {
					resolve(undefined);
				});
			}),
	};
	const running = runCommandPopup(popups, 'claude', {cwd: '/', title: 'check'});
	expect(popups.shown.size).toBe(1);

	void closePopupLayer(popups);
	expect(await running).toBeUndefined();
	expect(popups.shown.size).toBe(0);
});
