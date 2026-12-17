import type {CliRenderer} from '@opentui/core';
import type {LayoutSession} from './backend-port.ts';
import {createLogger} from './logger.ts';
import {rendererOutput} from './renderer-output.ts';
import {sleep} from './sleep.ts';
import type {StatusReporter} from './status-report.ts';

const log = createLogger('tui-quit');

// Long enough for one clear to reach the terminal; quitting waits no longer.
const QUIT_REPORT_DRAIN_MS = 200;

// A host that stopped answering must not keep the process from exiting.
export const LAYOUT_CLOSE_TIMEOUT_MS = 5000;

const quits = new WeakMap<CliRenderer, Promise<void>>();

/**
 * Workspace sessions stay alive; only the layout closes. The terminal keeps a
 * `done` record after this process exits, so the TUI's records are cleared
 * first, and the clear has to go out before the layout closes: that can kill
 * the session that owns this pty. The renderer resets the terminal next, for
 * the same reason, and finishes that only after `destroy` returns. Quitting
 * runs once however many ways it is asked for.
 */
export async function quitTui(
	renderer: CliRenderer,
	layout: Pick<LayoutSession, 'close'> | null,
	statusReporter: StatusReporter,
	closeTimeoutMs = LAYOUT_CLOSE_TIMEOUT_MS,
): Promise<void> {
	const running = quits.get(renderer);
	if (running) return running;
	const quit = (async () => {
		if (statusReporter.clear()) {
			const drained = new AbortController();
			await Promise.race([
				rendererOutput(renderer)?.idle(),
				sleep(QUIT_REPORT_DRAIN_MS, drained.signal),
			]).finally(() => {
				drained.abort();
			});
		}
		if (!renderer.isDestroyed) renderer.destroy();
		await renderer.closed.catch((error: unknown) => {
			log.warn(
				'The renderer closed with an error',
				error instanceof Error ? error : undefined,
			);
		});
		if (!layout) return;
		const timer = new AbortController();
		const closed = await Promise.race([
			layout.close(),
			sleep(closeTimeoutMs, timer.signal).then(() => 'timeout' as const),
		]).finally(() => {
			timer.abort();
		});
		if (closed === 'timeout')
			log.warn(`The layout did not close within ${closeTimeoutMs} ms`);
		else if (closed.kind !== 'done')
			log.warn(`Failed to close the layout: ${closed.reason}`);
	})();
	quits.set(renderer, quit);
	return quit;
}

/**
 * Resolves once the renderer has closed and, when that was a quit, the
 * layout has closed too: exiting earlier would leave viewers behind.
 */
export async function tuiClosed(renderer: CliRenderer): Promise<void> {
	await renderer.closed;
	await quits.get(renderer)?.catch((error: unknown) => {
		log.warn(
			'Failed to close the layout',
			error instanceof Error ? error : undefined,
		);
	});
}
