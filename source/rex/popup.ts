// Rex floating-layer popup host (`session.new_layer` / `session.close_layer`).
//
// Draws Pappardelle dialogs (close space, help, errors, confirm, issue viewer,
// agent profile picker, new-space prompt) and interactive commands in native
// Rex floating layers over the rail window rather than inside the rail pane.
// Rex supports stacked floating layers and restores focus to the layer beneath
// (or back to the rail) when a layer closes.

import {execFile} from 'node:child_process';
import {
	closeSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type tty from 'node:tty';
import type {PopupHost} from '../backend-port.ts';
import {createLogger} from '../logger.ts';
import {
	buildPopupReadyScript,
	killPopupShell,
	openPopupTtyStreams,
	waitForPopupReady,
	type PopupTerminal,
} from '../popup/terminal.ts';
import {shellQuote} from '../shell-quote.ts';
import {
	readBlockProcess,
	readBlockSize,
	REX_TERMINAL_FLAVOR,
} from './blocks.ts';
import {rexArray, type RexClient} from './client.ts';
import {describeFailure, isAbsent} from './failure.ts';
import type {RexRect} from './layout-tree.ts';

const log = createLogger('rex-popup');

export type RexLayerEventSubscriber = (
	layerId: string,
	blockId: string | null,
	handlers: {onClose: () => void; onViewChanged?: () => void},
) => () => void;

export type RexPopupDeps = {
	sessionId: string;
	windowId: string;
	client: RexClient;
	getWindowSize: () => Promise<{cols: number; rows: number}>;
	onMutationStart: () => void;
	onMutationEnd: (revision?: number) => void;
	/** Optional shared listener fed by `rexLayoutSession`'s event stream. */
	subscribeLayer?: RexLayerEventSubscriber;
};

const MAX_REX_LABEL_LEN = 128;

function rexLayerLabel(title: string | undefined, fallback: string): string {
	const trimmed = title?.trim() || fallback;
	return trimmed.length > MAX_REX_LABEL_LEN
		? trimmed.slice(0, MAX_REX_LABEL_LEN)
		: trimmed;
}

/**
 * Query live PTY dimensions via `stty size`. Bun's `tty.WriteStream.getWindowSize()`
 * caches the initial winsize when the stream is opened and never updates after
 * a subsequent `TIOCSWINSZ` from Rex GUI, so reading directly from `stty`
 * (with `com.superlogical.terminal.size` fallback) gives the real cell size.
 */
async function readLivePtySize(
	ttyPath: string,
): Promise<{cols: number; rows: number} | null> {
	const flag = process.platform === 'darwin' ? '-f' : '-F';
	return new Promise(resolve => {
		execFile(
			'stty',
			[flag, ttyPath, 'size'],
			{timeout: 500},
			(error, stdout) => {
				if (error) {
					resolve(null);
					return;
				}

				const parts = stdout.trim().split(/\s+/);
				const rows = Number(parts[0]);
				const cols = Number(parts[1]);
				if (rows > 0 && cols > 0) {
					resolve({cols, rows});
				} else {
					resolve(null);
				}
			},
		);
	});
}

/**
 * Convert a popup's desired cell size and window cell dimensions into centered
 * normalized `[x, y, w, h]` bounds for Rex `session.new_layer`.
 */
export function floatingLayerBounds(
	size: {width: number; height: number},
	windowSize: {cols: number; rows: number},
): RexRect {
	const cols = Math.max(1, windowSize.cols);
	const rows = Math.max(1, windowSize.rows);
	const w = Math.min(0.95, Math.max(0.2, size.width / cols));
	// Reserve 1 extra row for Rex's native floating-layer title bar so the
	// inner terminal keeps `size.height` rows.
	const h = Math.min(0.95, Math.max(0.12, (size.height + 1) / rows));
	const x = Math.max(0, (1 - w) / 2);
	const y = Math.max(0, (1 - h) / 2);
	return [x, y, w, h];
}

export function rexPopupHost(deps: RexPopupDeps): PopupHost {
	const {
		sessionId,
		windowId,
		client,
		getWindowSize,
		onMutationStart,
		onMutationEnd,
		subscribeLayer,
	} = deps;

	const closeLayer = async (layerId: string): Promise<void> => {
		onMutationStart();
		try {
			const res = await client.call<{revision?: number}>(
				'session.close_layer',
				{layer_id: layerId},
				{sessionId},
			);
			onMutationEnd(res.ok ? res.value.revision : undefined);
			if (!res.ok && !isAbsent(res.failure)) {
				log.warn(
					`Could not close Rex popup layer ${layerId}: ${describeFailure(res.failure)}`,
				);
			}
		} catch (error) {
			onMutationEnd();
			log.warn(
				`Could not close Rex popup layer ${layerId}`,
				error instanceof Error ? error : undefined,
			);
		}
	};

	return {
		async clientSize() {
			const win = await getWindowSize();
			// Report usable popup bounds (95% floating layer cap minus title bar
			// headroom) so `popupSize` never computes a dialog taller than Rex can give.
			return {
				cols: Math.max(1, Math.floor(win.cols * 0.95)),
				rows: Math.max(1, Math.floor(win.rows * 0.95)),
			};
		},

		async openTerminal(
			size,
			title,
		): Promise<PopupTerminal | {cancelled: true} | undefined> {
			const windowSize = await getWindowSize();
			const bounds = floatingLayerBounds(size, windowSize);
			const dir = mkdtempSync(path.join(tmpdir(), 'pappardelle-rex-popup-'));
			const readyPath = path.join(dir, 'ready');
			const script = buildPopupReadyScript(readyPath, process.pid);

			onMutationStart();
			const created = await client.call<{
				layer_id?: string;
				block_ids?: string[];
				revision?: number;
			}>(
				'session.new_layer',
				{
					window_id: windowId,
					bounds,
					focus: true,
					layout: {
						block: {
							flavor: REX_TERMINAL_FLAVOR,
							label: rexLayerLabel(title, 'dialog'),
							options: {
								shell: 'none',
								login: false,
								cwd: '/tmp',
								size: {columns: size.width, rows: size.height},
								command: ['/bin/sh', '-c', script],
							},
						},
					},
				},
				{sessionId},
			);
			onMutationEnd(created.ok ? created.value.revision : undefined);

			if (!created.ok || !created.value.layer_id) {
				rmSync(dir, {recursive: true, force: true});
				if (!created.ok) {
					log.warn(
						`Could not open Rex popup layer: ${describeFailure(created.failure)}`,
					);
				}

				return undefined;
			}

			const layerId = created.value.layer_id;
			const blockId = rexArray<string>(created.value.block_ids)[0] ?? null;

			let isLayerOpen = true;
			let resolveClosed = () => {};
			const closed = new Promise<void>(resolve => {
				resolveClosed = resolve;
			});

			let unsubscribe: (() => void) | undefined;
			const resizeTimers: Array<ReturnType<typeof setTimeout>> = [];
			const clearResizeTimers = () => {
				for (const timer of resizeTimers.splice(0)) clearTimeout(timer);
			};

			let syncPtySize = () => {};
			const markClosed = () => {
				if (!isLayerOpen) return;
				isLayerOpen = false;
				clearResizeTimers();
				unsubscribe?.();
				unsubscribe = undefined;
				resolveClosed();
			};

			if (subscribeLayer) {
				unsubscribe = subscribeLayer(layerId, blockId, {
					onClose: markClosed,
					onViewChanged() {
						syncPtySize();
					},
				});
			}

			const dismissLayer = () => {
				if (!isLayerOpen) return;
				markClosed();
				void closeLayer(layerId);
			};

			try {
				const ready = await waitForPopupReady(
					dir,
					readyPath,
					closed,
					dismissLayer,
				);
				if (!ready) {
					const dismissedEarly = !isLayerOpen;
					dismissLayer();
					return dismissedEarly ? {cancelled: true} : undefined;
				}

				const [pid, ttyPath = ''] = ready.split(' ');
				const shellPid = Number(pid);
				let input: tty.ReadStream;
				let output: tty.WriteStream;
				let outputFd: number;
				try {
					({input, output, outputFd} = openPopupTtyStreams(ttyPath));
				} catch (error) {
					log.warn(
						'Could not open Rex popup terminal',
						error instanceof Error ? error : undefined,
					);
					killPopupShell(shellPid);
					dismissLayer();
					return undefined;
				}

				// Secondary tty.WriteStream instances do not receive SIGWINCH from the
				// runtime, and Bun's `output.getWindowSize()` returns a cached initial
				// size. Query live PTY winsize via `stty size` (falling back to Rex's
				// `terminal.size`) as Rex GUI settles the floating layer and on every
				// `session_view_changed`.
				let syncingSize = false;
				syncPtySize = () => {
					if (!isLayerOpen || syncingSize) return;
					syncingSize = true;
					void (async () => {
						try {
							let live = await readLivePtySize(ttyPath);
							if (!live && blockId && isLayerOpen) {
								const sized = await readBlockSize(sessionId, blockId, client);
								if (
									sized.ok &&
									sized.value.columns > 0 &&
									sized.value.rows > 0
								) {
									live = {
										cols: sized.value.columns,
										rows: sized.value.rows,
									};
								}
							}

							if (
								isLayerOpen &&
								live &&
								(live.cols !== output.columns || live.rows !== output.rows)
							) {
								output.columns = live.cols;
								output.rows = live.rows;
								output.emit('resize');
							}
						} catch {
							// PTY already closing.
						} finally {
							syncingSize = false;
						}
					})();
				};

				for (const delayMs of [20, 60, 150, 350]) {
					const timer = setTimeout(syncPtySize, delayMs);
					timer.unref();
					resizeTimers.push(timer);
				}

				syncPtySize();

				let isClosing = false;
				return {
					input,
					output,
					closed,
					dismiss: dismissLayer,
					close() {
						if (isClosing) return;
						isClosing = true;
						clearResizeTimers();
						input.destroy();
						output.destroy();
						// Bun's tty.WriteStream writes through a dup of the fd; close the
						// original fd so the PTY hangs up cleanly.
						closeSync(outputFd);
						killPopupShell(shellPid);
						dismissLayer();
					},
				};
			} finally {
				rmSync(dir, {recursive: true, force: true});
			}
		},

		async runCommand(command, {cwd, title}): Promise<number | undefined> {
			const dir = mkdtempSync(path.join(tmpdir(), 'pappardelle-rex-cmd-'));
			const statusPath = path.join(dir, 'exit-code');
			const script = [
				`sh -c ${shellQuote(command)}`,
				'code=$?',
				`printf '%s' "$code" > ${shellQuote(statusPath)}`,
				'if [ "$code" -ne 0 ]; then printf "\\n[exited %s — press Enter to close]" "$code"; read -r _; fi',
				'exit "$code"',
			].join('; ');

			const envPairs = process.env['PATH']
				? [`PATH=${process.env['PATH']}`]
				: [];
			const argv =
				envPairs.length > 0
					? ['/usr/bin/env', ...envPairs, '/bin/sh', '-c', script]
					: ['/bin/sh', '-c', script];

			onMutationStart();
			const created = await client.call<{
				layer_id?: string;
				block_ids?: string[];
				revision?: number;
			}>(
				'session.new_layer',
				{
					window_id: windowId,
					bounds: [0.05, 0.05, 0.9, 0.9],
					focus: true,
					layout: {
						block: {
							flavor: REX_TERMINAL_FLAVOR,
							label: rexLayerLabel(title, 'command'),
							options: {
								shell: 'none',
								login: false,
								cwd,
								command: argv,
							},
						},
					},
				},
				{sessionId},
			);
			onMutationEnd(created.ok ? created.value.revision : undefined);

			if (!created.ok || !created.value.layer_id) {
				rmSync(dir, {recursive: true, force: true});
				if (!created.ok) {
					log.warn(
						`Popup for ${title} failed to open: ${describeFailure(created.failure)}`,
					);
				}

				return undefined;
			}

			const layerId = created.value.layer_id;
			const blockId = rexArray<string>(created.value.block_ids)[0] ?? null;

			try {
				let exitCode: number | undefined;
				let closedByUser = false;
				const isClosed = () => closedByUser;
				const unsub = subscribeLayer?.(layerId, blockId, {
					onClose() {
						closedByUser = true;
					},
				});

				try {
					while (!isClosed()) {
						if (blockId) {
							const proc = await readBlockProcess(sessionId, blockId, client);
							if (!proc.ok) break;
							if (proc.value.last_exit !== null) {
								// Rex omits exit_code when 0 (Go omitempty), so default to 0.
								exitCode = proc.value.last_exit.exit_code ?? 0;
								break;
							}
						}

						await new Promise(resolve => {
							setTimeout(resolve, 100);
						});
					}
				} finally {
					unsub?.();
				}

				if (exitCode === undefined && existsSync(statusPath)) {
					const parsed = Number(readFileSync(statusPath, 'utf8').trim());
					if (Number.isFinite(parsed)) exitCode = parsed;
				}

				await closeLayer(layerId);
				return exitCode;
			} finally {
				rmSync(dir, {recursive: true, force: true});
			}
		},
	};
}
