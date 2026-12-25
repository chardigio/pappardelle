import type {CliRenderer} from '@opentui/core';
import type {LayoutSession} from './backend-port.ts';
import {createLogger} from './logger.ts';
import {closePopupLayer, type PopupLayer} from './popup/layer.ts';
import {rendererOutput} from './renderer-output.ts';
import {raceTimeout, TIMED_OUT} from './sleep.ts';
import type {StatusReporter} from './status-report.ts';
import {KILL_GRACE_MS} from './subprocess.ts';

const log = createLogger('tui-quit');

// Long enough for one clear to reach the terminal; quitting waits no longer.
const QUIT_REPORT_DRAIN_MS = 200;

// A host that stopped answering must not keep the process from exiting.
export const LAYOUT_CLOSE_TIMEOUT_MS = 5000;

// The two graces endProcessTree gives a popup's command, and one to close it.
const POPUPS_CLOSE_TIMEOUT_MS = 3 * KILL_GRACE_MS;

const quits = new WeakMap<CliRenderer, Promise<void>>();

/**
 * Workspace sessions stay alive; only the popups and the layout close. The
 * terminal keeps a `done` record after this process exits, so the TUI's
 * records are cleared before the layout closes: that can kill the session that
 * owns this pty. The renderer resets the terminal before it too, for the same
 * reason, and finishes that only after `destroy` returns. Quitting runs once
 * however many ways it is asked for, and what fails on the way is logged: a
 * terminal that is gone still leaves a layout to close.
 */
export async function quitTui(
	renderer: CliRenderer,
	{
		layout,
		popups,
		statusReporter,
		closeTimeoutMs = LAYOUT_CLOSE_TIMEOUT_MS,
	}: {
		layout: Pick<LayoutSession, 'close'> | null;
		popups: PopupLayer;
		statusReporter: StatusReporter;
		closeTimeoutMs?: number;
	},
): Promise<void> {
	const running = quits.get(renderer);
	if (running) return running;
	const quit = (async () => {
		const popupsClosed = closePopupLayer(popups);
		if (statusReporter.clear())
			await raceTimeout(
				// Fails with the error `closed` gives below.
				rendererOutput(renderer)
					?.idle()
					.catch(() => undefined),
				QUIT_REPORT_DRAIN_MS,
			);
		if (!renderer.isDestroyed) renderer.destroy();
		await renderer.closed.catch((error: unknown) => {
			log.warn(
				'The renderer closed with an error',
				error instanceof Error ? error : undefined,
			);
		});
		if (!layout) return;
		// Closing the layout can take down the client a popup is on. What its
		// command started is found through the command, so that has to be running.
		await raceTimeout(popupsClosed, POPUPS_CLOSE_TIMEOUT_MS);
		try {
			const closed = await raceTimeout(layout.close(), closeTimeoutMs);
			if (closed === TIMED_OUT)
				log.warn(`The layout did not close within ${closeTimeoutMs} ms`);
			else if (closed.kind !== 'done')
				log.warn(`Failed to close the layout: ${closed.reason}`);
		} catch (error) {
			log.warn(
				'Failed to close the layout',
				error instanceof Error ? error : undefined,
			);
		}
	})();
	quits.set(renderer, quit);
	return quit;
}

/**
 * Resolves once the renderer has closed and, when that was a quit, the
 * layout has closed too: exiting earlier would leave viewers behind. Rejects
 * when the renderer failed with nothing quitting.
 */
export async function tuiClosed(renderer: CliRenderer): Promise<void> {
	try {
		await renderer.closed;
	} catch (error) {
		if (!quits.has(renderer)) throw error;
	}

	await quits.get(renderer);
}
