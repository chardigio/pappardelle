import type {TuiServices} from '../tui-services.tsx';
import {createLogger, type LogEntry} from '../logger.ts';
import {raceTimeout, TIMED_OUT} from '../sleep.ts';
import {neverStarted, ProcessError, runProcess} from '../subprocess.ts';
import type {ConfirmPayload, PopupActions, PopupSpec} from './spec.ts';
import type {PopupSize} from './size.ts';
import {
	closePopupOnClient,
	openPopupTerminal,
	findPopupClient,
	popupClosesLanded,
	type PopupClient,
	type PopupTerminal,
} from './terminal.ts';
import {holdCommand} from './held-command.ts';
import type {PopupLayer, ShownPopup} from './layer.ts';
import {tmuxArgv} from '../tmux-argv.ts';

const log = createLogger('popup');

export type PopupOutcome = 'confirmed' | 'cancelled' | 'unavailable';

export type PopupHandlers = {
	onConfirm?: (payload?: ConfirmPayload) => void | PromiseLike<void>;
	/**
	 * Close the popup before running `onConfirm` rather than showing its
	 * spinner. For actions that take over the TUI's own pane, which the popup
	 * would otherwise cover.
	 */
	closeBeforeConfirm?: boolean;
	onClearErrors?: () => void;
	/** The popup is on screen, so the client's keys now go to it. */
	onShown?: () => void;
	subscribeErrors?: (push: (errors: LogEntry[]) => void) => () => void;
};

/**
 * Put the dialog on screen, answering through `actions`, or resolve undefined
 * when the popup could not be shown.
 */
export type ShowPopup = (
	spec: PopupSpec,
	size: PopupSize,
	actions: PopupActions,
	client: string[],
) => Promise<ShownPopup | undefined>;

export type PopupDeps = {
	show?: ShowPopup;
	client?: () => Promise<PopupClient>;
};

async function showInTerminal(
	services: TuiServices,
	open: () => Promise<PopupTerminal | {cancelled: true} | undefined>,
	spec: PopupSpec,
	actions: PopupActions,
): Promise<ShownPopup | undefined> {
	let terminal: PopupTerminal | undefined;
	try {
		const {presentPopup} = await import('./present.tsx');
		const opened = await open();
		if (!opened) return undefined;
		if ('cancelled' in opened) {
			actions.cancel();
			return {closed: Promise.resolve(), close() {}};
		}

		terminal = opened;
		return {
			closed: terminal.closed,
			close: presentPopup(spec, actions, terminal, services),
		};
	} catch (error) {
		terminal?.close();
		log.warn(
			'Popup failed to open',
			error instanceof Error ? error : undefined,
		);
		return undefined;
	}
}

const showInTmux =
	(services: TuiServices): ShowPopup =>
	async (spec, size, actions, client) =>
		showInTerminal(
			services,
			async () => openPopupTerminal(size, client),
			spec,
			actions,
		);

/**
 * Run a shell command in a popup over the TUI, sized for an interactive
 * program such as claude. A failing command keeps the popup open so its error
 * can be read. Resolves with the command's exit code, or with undefined when
 * a quitting TUI ended it.
 */
export async function runCommandPopup(
	popups: PopupLayer,
	command: string,
	{cwd, title}: {cwd: string; title: string},
): Promise<number | undefined> {
	if (popups.isClosed) return undefined;
	const closing = new AbortController();
	const options = {cwd, title, signal: closing.signal};
	const running = popups.host
		? popups.host.runCommand(command, options)
		: runInTmuxPopup(command, options);
	const popup: ShownPopup = {
		closed: running.then(() => {}).catch(() => {}),
		close() {
			closing.abort();
		},
	};
	popups.shown.add(popup);
	try {
		return await running;
	} finally {
		popups.shown.delete(popup);
	}
}

// A tmux that stopped answering must not keep a quitting TUI's process running.
const POPUP_CLOSE_MS = 1000;

async function runInTmuxPopup(
	command: string,
	{cwd, title, signal}: {cwd: string; title: string; signal: AbortSignal},
): Promise<number | undefined> {
	const client = await findPopupClient();
	await popupClosesLanded();
	const held = await holdCommand(command);
	try {
		if (signal.aborted) return undefined;
		const args = [
			'display-popup',
			...client.args,
			'-E',
			'-w',
			'90%',
			'-h',
			'90%',
			'-T',
			title,
			'-d',
			cwd,
			'-e',
			`PATH=${process.env['PATH'] ?? ''}`,
			// Separate arguments, which tmux runs without the user's default-shell:
			// fish reads quotes nested this deep differently.
			'/bin/sh',
			'-c',
			held.script,
		];
		const waiting = new AbortController();
		const running = runProcess('tmux', tmuxArgv(args), {
			output: 'ignore',
			signal: waiting.signal,
		});
		const gone = running.then(() => {});
		await Promise.race([gone, aborted(signal)]);
		// Also for a popup closed under its command, whose hangup the command may
		// have ignored.
		if (signal.aborted || (await held.exitCode()) === undefined) {
			const close = () => {
				closePopupOnClient(client.args);
			};

			await held.end(gone, close);
			// tmux closes the popup itself once its shell has ended. A -C sent
			// meanwhile could close one opened since.
			if ((await raceTimeout(gone, POPUP_CLOSE_MS)) === TIMED_OUT) {
				close();
				if ((await raceTimeout(gone, POPUP_CLOSE_MS)) === TIMED_OUT) {
					log.warn(`tmux did not close the popup for ${title}`);
					waiting.abort();
				}
			}
		}

		const popup = await running;
		if (signal.aborted) return undefined;
		if (neverStarted(popup)) {
			log.warn(
				`Popup for ${title} failed to open`,
				new ProcessError('tmux', args, popup),
			);
		}

		return popup.kind === 'exited' ? popup.code : undefined;
	} finally {
		await held.dispose();
	}
}

async function aborted(signal: AbortSignal): Promise<void> {
	if (signal.aborted) return;
	await new Promise(resolve => {
		signal.addEventListener('abort', resolve, {once: true});
	});
}

function popupTitle(spec: PopupSpec): string {
	switch (spec.kind) {
		case 'prompt': {
			return 'New space';
		}

		case 'close-space': {
			return 'Close space';
		}

		case 'help': {
			return 'Help';
		}

		case 'errors': {
			return 'Errors';
		}

		case 'agent-profile': {
			return 'Agent profile';
		}

		case 'confirm':
		case 'issue': {
			return spec.props.title;
		}
	}
}

/**
 * Show a dialog in a popup over the current client and resolve once the
 * user has answered and any action the answer triggered has finished. Callers
 * open one only where the layout says popups are available.
 *
 * The TUI process renders the dialog into the popup's terminal itself. Once a
 * confirm or clear has started, the popup disappearing does not cut it short:
 * the promise waits for the handler, so a caller that blocks new popups until
 * it resolves never lets a second close overlap one still running its deinit
 * hooks.
 *
 * `services` are given to every component in the dialog, as the rail's are.
 */
export async function openPopup(
	services: TuiServices,
	spec: PopupSpec,
	handlers: PopupHandlers = {},
	deps: PopupDeps = {},
): Promise<PopupOutcome> {
	const {popupSize} = await import('./size.ts');
	const {popups} = services;
	const host = !deps.show && !deps.client ? popups.host : null;
	const client: PopupClient = host
		? {args: [], size: await host.clientSize()}
		: await (deps.client ?? findPopupClient)();
	if (popups.isClosed) return 'cancelled';
	const show: ShowPopup = host
		? async (popupSpec, size, popupActions) =>
				showInTerminal(
					services,
					async () => host.openTerminal(size, popupTitle(popupSpec)),
					popupSpec,
					popupActions,
				)
		: (deps.show ?? showInTmux(services));

	return new Promise<PopupOutcome>(resolve => {
		let settled = false;
		let running: Promise<PopupOutcome> | undefined;
		let popup: ShownPopup | undefined;
		let closeRequested = false;
		let markPopupClosed: () => void = () => {};
		const popupClosed = new Promise<void>(resolve => {
			markPopupClosed = resolve;
		});

		const finish = (outcome: PopupOutcome) => {
			if (settled) return;
			settled = true;
			resolve(outcome);
		};

		const closePopup = () => {
			closeRequested = true;
			popup?.close();
		};

		const run = async (
			outcome: PopupOutcome,
			action: () => void | PromiseLike<void>,
		) => {
			running ??= (async () => {
				try {
					await action();
				} catch (error) {
					log.error(
						'Popup action failed',
						error instanceof Error ? error : undefined,
					);
				}

				return outcome;
			})();
			finish(await running);
			closePopup();
		};

		const actions: PopupActions = {
			async confirm(payload) {
				const onConfirm = async () => handlers.onConfirm?.(payload);
				await run(
					'confirmed',
					handlers.closeBeforeConfirm
						? async () => {
								closePopup();
								await popupClosed;
								await onConfirm();
							}
						: onConfirm,
				);
			},
			async clearErrors() {
				await run('confirmed', () => handlers.onClearErrors?.());
			},
			cancel() {
				if (!running) finish('cancelled');
				closePopup();
			},
			subscribeErrors: handlers.subscribeErrors,
		};

		void show(spec, popupSize(spec, client.size), actions, client.args).then(
			shown => {
				if (!shown) {
					finish('unavailable');
					return;
				}

				popup = shown;
				popups.shown.add(shown);
				handlers.onShown?.();
				if (closeRequested || popups.isClosed) shown.close();
				void shown.closed.then(() => {
					popups.shown.delete(shown);
					markPopupClosed();
					if (!running) finish('cancelled');
				});
			},
		);
	});
}
