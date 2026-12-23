import type {PopupHost} from '../backend-port.ts';

/** A popup on screen. */
export type ShownPopup = {
	/** Resolves once the popup has closed, whoever closed it. */
	closed: Promise<void>;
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
 * Close every dialog on screen, and those still opening once they show, and
 * open no more popups. An open one keeps a read pending on its terminal, which
 * would keep a quitting TUI's process running and the popup on the client,
 * taking its keys.
 */
export function closePopupLayer(layer: PopupLayer): void {
	layer.isClosed = true;
	for (const popup of layer.shown) popup.close();
}
