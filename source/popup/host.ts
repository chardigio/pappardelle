import {spawn} from 'node:child_process';
import {createLogger, type LogEntry} from '../logger.ts';
import type {ConfirmPayload, PopupActions, PopupSpec} from './spec.ts';
import type {PopupSize} from './size.ts';
import {
	openPopupTerminal,
	findPopupClient,
	type PopupClient,
	type PopupTerminal,
} from './terminal.ts';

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

/** A popup on screen. */
export type ShownPopup = {
	/** Resolves once the popup has closed, whoever closed it. */
	closed: Promise<void>;
	close: () => void;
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

/** Popups on screen now, so a TUI that is quitting can close them. */
const shownPopups = new Set<ShownPopup>();

/**
 * Close every popup on screen. An open popup keeps a read pending on its
 * terminal, which would keep a quitting TUI's process running and the popup
 * on the client, taking its keys.
 */
export function closeShownPopups(): void {
	for (const popup of shownPopups) popup.close();
}

export type PopupDeps = {
	show?: ShowPopup;
	client?: () => Promise<PopupClient>;
	env?: NodeJS.ProcessEnv;
};

const showInTmux: ShowPopup = async (spec, size, actions, client) => {
	let terminal: PopupTerminal | undefined;
	try {
		const {presentPopup} = await import('./present.tsx');
		terminal = await openPopupTerminal(size, client);
		if (!terminal) return undefined;
		return {
			closed: terminal.closed,
			close: presentPopup(spec, actions, terminal),
		};
	} catch (error) {
		terminal?.close();
		log.warn(
			'Popup failed to open',
			error instanceof Error ? error : undefined,
		);
		return undefined;
	}
};

/**
 * Run a shell command in a tmux popup over the TUI, sized for an interactive
 * program such as claude. A failing command keeps the popup open so its error
 * can be read. The popup's shell starts from the tmux server's environment,
 * so PATH is passed along for a command installed where only the TUI's
 * environment finds it. Resolves with the command's exit code.
 */
export async function runCommandPopup(
	command: string,
	{cwd, title}: {cwd: string; title: string},
): Promise<number | undefined> {
	const client = await findPopupClient();
	return new Promise(resolve => {
		const popup = spawn(
			'tmux',
			[
				'display-popup',
				...client.args,
				'-EE',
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
				command,
			],
			{stdio: 'ignore'},
		);
		popup.on('error', error => {
			log.warn(`Popup for ${title} failed to open`, error);
			resolve(undefined);
		});
		popup.on('exit', code => {
			resolve(code ?? undefined);
		});
	});
}

export function isPopupAvailable(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(env['TMUX']);
}

/**
 * Show a dialog in a tmux popup over the current client and resolve once the
 * user has answered and any action the answer triggered has finished.
 *
 * The TUI process renders the dialog into the popup's terminal itself. Once a
 * confirm or clear has started, the popup disappearing does not cut it short:
 * the promise waits for the handler, so a caller that blocks new popups until
 * it resolves never lets a second close overlap one still running its deinit
 * hooks.
 */
export async function openPopup(
	spec: PopupSpec,
	handlers: PopupHandlers = {},
	deps: PopupDeps = {},
): Promise<PopupOutcome> {
	if (!isPopupAvailable(deps.env)) return 'unavailable';

	const {popupSize} = await import('./size.ts');
	const client = await (deps.client ?? findPopupClient)();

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

		void (deps.show ?? showInTmux)(
			spec,
			popupSize(spec, client.size),
			actions,
			client.args,
		).then(shown => {
			if (!shown) {
				finish('unavailable');
				return;
			}

			popup = shown;
			shownPopups.add(shown);
			handlers.onShown?.();
			if (closeRequested) shown.close();
			void shown.closed.then(() => {
				shownPopups.delete(shown);
				markPopupClosed();
				if (!running) finish('cancelled');
			});
		});
	});
}
