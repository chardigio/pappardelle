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
};
