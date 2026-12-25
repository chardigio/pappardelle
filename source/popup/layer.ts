import type {PopupHost} from '../backend-port.ts';

/** A popup on screen, or a command popup on its way there. */
export type ShownPopup = {
	/** Resolves once the popup has closed, whoever closed it. */
	closed: Promise<void>;
	/** Closes it, ending a command it runs. */
	close: () => void;
};

/** Where the TUI's popups go, and those on screen now. */
export type PopupLayer = {
	/** The layout session's own popups; null opens tmux popups. */
	host: PopupHost | null;
	shown: Set<ShownPopup>;
	/** The TUI is quitting: a popup still opening closes as soon as it shows. */
	isClosed: boolean;
};

export function createPopupLayer(host: PopupHost | null): PopupLayer {
	return {host, shown: new Set(), isClosed: false};
}

/**
 * Close every popup on screen, and those still opening once they show, and
 * open no more. An open dialog keeps a read pending on its terminal, and a
 * command popup is waited for, which would keep a quitting TUI's process
 * running and the popup on the client, taking its keys. Resolves once those on
 * screen are gone, with what they ran.
 */
export async function closePopupLayer(layer: PopupLayer): Promise<void> {
	layer.isClosed = true;
	const shown = [...layer.shown];
	for (const popup of shown) popup.close();
	await Promise.all(shown.map(async popup => popup.closed));
}
