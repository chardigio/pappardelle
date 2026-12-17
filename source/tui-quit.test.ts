import {test, expect} from 'bun:test';
import {createTestRenderer} from '@opentui/core/testing';
import type {HostOutcome} from './backend-port.ts';
import {StatusReporter} from './status-report.ts';
import {quitTui, tuiClosed} from './tui-quit.ts';
import {teardown} from '../test/helpers/teardown.ts';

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
	void quitTui(renderer, slow.layout, new StatusReporter(() => true));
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
	await quitTui(
		renderer,
		{
			async close() {
				restoredAtClose = terminalRestored;
				return {kind: 'done'};
			},
		},
		new StatusReporter(() => true),
	);
	expect(restoredAtClose).toBe(true);
});

test('quitting again while the layout closes closes it once', async () => {
	const renderer = await testRenderer();
	const slow = slowLayout();
	const reporter = new StatusReporter(() => true);
	void quitTui(renderer, slow.layout, reporter);
	void quitTui(renderer, slow.layout, reporter);
	await settled(tuiClosed(renderer));
	expect(slow.closes()).toBe(1);
	slow.finish();
});

test('a layout that never answers holds the exit no longer than the timeout', async () => {
	const renderer = await testRenderer();
	const slow = slowLayout();
	void quitTui(renderer, slow.layout, new StatusReporter(() => true), 20);
	expect(await settled(tuiClosed(renderer))).toBe(true);
});
