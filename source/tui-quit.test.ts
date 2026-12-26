import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {createTestRenderer} from '@opentui/core/testing';
import type {HostOutcome} from './backend-port.ts';
import {createPopupLayer} from './popup/layer.ts';
import {loadPty, PtyProcess} from './pty.ts';
import {StatusReporter} from './status-report.ts';
import {quitTui, tuiClosed} from './tui-quit.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';

async function testRenderer() {
	const {renderer} = await createTestRenderer({exitOnCtrlC: false});
	teardown(() => {
		if (!renderer.isDestroyed) renderer.destroy();
	});
	return renderer;
}

/** A layout whose close finishes only when the test says so. */
function slowLayout() {
	let finish!: (outcome: HostOutcome) => void;
	let closes = 0;
	return {
		layout: {
			async close() {
				closes++;
				return new Promise<HostOutcome>(resolve => {
					finish = resolve;
				});
			},
		},
		finish() {
			finish({kind: 'done'});
		},
		closes: () => closes,
	};
}

const settled = async (promise: Promise<unknown>) =>
	Promise.race([
		promise.then(() => true),
		new Promise<boolean>(resolve => {
			setTimeout(() => {
				resolve(false);
			}, 50);
		}),
	]);

test('the TUI counts as closed only once the layout has closed', async () => {
	const renderer = await testRenderer();
	const slow = slowLayout();
	void quitTui(renderer, {
		layout: slow.layout,
		popups: createPopupLayer(null),
		statusReporter: new StatusReporter(() => true),
	});
	const closed = tuiClosed(renderer);

	expect(await settled(closed)).toBe(false);
	expect(renderer.isDestroyed).toBe(true);
	slow.finish();
	expect(await settled(closed)).toBe(true);
});

test('the layout closes only once the renderer has given the terminal back', async () => {
	const renderer = await testRenderer();
	let terminalRestored = false;
	void renderer.closed.then(() => {
		terminalRestored = true;
	});
	let restoredAtClose: boolean | undefined;
	await quitTui(renderer, {
		layout: {
			async close() {
				restoredAtClose = terminalRestored;
				return {kind: 'done'};
			},
		},
		popups: createPopupLayer(null),
		statusReporter: new StatusReporter(() => true),
	});
	expect(restoredAtClose).toBe(true);
});

test('quitting again while the layout closes closes it once', async () => {
	const renderer = await testRenderer();
	const slow = slowLayout();
	const reporter = new StatusReporter(() => true);
	void quitTui(renderer, {
		layout: slow.layout,
		popups: createPopupLayer(null),
		statusReporter: reporter,
	});
	void quitTui(renderer, {
		layout: slow.layout,
		popups: createPopupLayer(null),
		statusReporter: reporter,
	});
	await settled(tuiClosed(renderer));
	expect(slow.closes()).toBe(1);
	slow.finish();
});

test('a layout that never answers holds the exit no longer than the timeout', async () => {
	const renderer = await testRenderer();
	const slow = slowLayout();
	void quitTui(renderer, {
		layout: slow.layout,
		popups: createPopupLayer(null),
		statusReporter: new StatusReporter(() => true),
		closeTimeoutMs: 20,
	});
	expect(await settled(tuiClosed(renderer))).toBe(true);
});

test('quitting closes the popup on screen before it waits for the layout', async () => {
	const renderer = await testRenderer();
	const slow = slowLayout();
	const popups = createPopupLayer(null);
	let closes = 0;
	popups.shown.add({
		closed: Promise.resolve(),
		close() {
			closes++;
		},
	});
	void quitTui(renderer, {
		layout: slow.layout,
		popups,
		statusReporter: new StatusReporter(() => true),
	});
	await settled(tuiClosed(renderer));
	expect(closes).toBe(1);
	slow.finish();
});

test('the layout closes only once the popups on screen are gone', async () => {
	const renderer = await testRenderer();
	const popups = createPopupLayer(null);
	let closePopup!: () => void;
	popups.shown.add({
		closed: new Promise(resolve => {
			closePopup = resolve;
		}),
		close() {},
	});
	const slow = slowLayout();
	void quitTui(renderer, {
		layout: slow.layout,
		popups,
		statusReporter: new StatusReporter(() => true),
	});
	await renderer.closed;
	await settled(tuiClosed(renderer));
	expect(slow.closes()).toBe(0);
	closePopup();
	await until(() => slow.closes() === 1);
	slow.finish();
});

// As `pappardelle restart` does to the TUI it replaces.
test('hanging up the terminal closes the layout and exits without a crash', async () => {
	const home = tempDir('pappardelle-home-');
	const moduleUrl = (file: string) =>
		JSON.stringify(Bun.pathToFileURL(path.resolve('source', file)).href);
	const script = `const {captureStderr, createLogger, setStderrTerminalPassthrough} = await import(${moduleUrl('logger.ts')});
const {quitOnSignals, rendererExitSignals, renderTui} = await import(${moduleUrl('render-tui.ts')});
const {rendererOutput} = await import(${moduleUrl('renderer-output.ts')});
const {StatusReporter, statusReportWriter} = await import(${moduleUrl('status-report.ts')});
const {createPopupLayer} = await import(${moduleUrl('popup/layer.ts')});
const {quitTui, tuiClosed} = await import(${moduleUrl('tui-quit.ts')});
captureStderr();
setStderrTerminalPassthrough(false);
const {renderer} = await renderTui(null, {
	renderer: {exitOnCtrlC: false, exitSignals: rendererExitSignals},
});
const layout = {
	async close() {
		createLogger('test').info('layout closed');
		return {kind: 'done'};
	},
};
const reporter = new StatusReporter(statusReportWriter(() => rendererOutput(renderer), 1));
quitOnSignals(() => {
	void quitTui(renderer, {layout, popups: createPopupLayer(null), statusReporter: reporter});
});
process.stdout.write('ready');
await tuiClosed(renderer);`;
	await loadPty();
	let output = '';
	const program = new PtyProcess(
		[process.execPath, '-e', script],
		{rows: 24, cols: 80, xPixels: 0, yPixels: 0},
		bytes => {
			output += bytes.toString();
		},
		{...process.env, HOME: home},
	);
	teardown(async () => program.kill('SIGKILL'));
	await until(() => output.includes('ready'), {
		what: 'the TUI to start',
		frame: () => output,
		timeoutMs: 20_000,
	});
	await program.close();
	expect(await program.exited).toBe(0);

	const logs = path.join(home, '.pappardelle', 'logs');
	const logged = readdirSync(logs)
		.map(name => readFileSync(path.join(logs, name), 'utf8'))
		.join('');
	expect(logged).toContain('[test] layout closed');
	expect(logged).not.toContain('[crash]');
});

test('a layout that throws as it closes does not fail the quit', async () => {
	const renderer = await testRenderer();
	const layout = {
		async close(): Promise<HostOutcome> {
			throw new Error('no server');
		},
	};
	await quitTui(renderer, {
		layout,
		popups: createPopupLayer(null),
		statusReporter: new StatusReporter(() => true),
	});
	expect(await settled(tuiClosed(renderer))).toBe(true);
});

test('a renderer that fails while nothing is quitting fails the TUI', async () => {
	const renderer = await testRenderer();
	const failure = new Error('output failed');
	Object.defineProperty(renderer, 'closed', {
		async get() {
			throw failure;
		},
	});
	const failed = await tuiClosed(renderer).catch((error: unknown) => error);
	expect(failed).toBe(failure);
});
