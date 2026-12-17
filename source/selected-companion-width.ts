import type {PaneWidth} from './layout-sizing.ts';

/**
 * The selected space's own companion width, for the next pane layout: the
 * width stored for it, or the one the user last dragged its border to.
 */
export class SelectedCompanionWidth {
	private shown: {key: string; width: PaneWidth} | null = null;
	// The selection and width last laid out, so selecting the same space again
	// doesn't lay the panes out again.
	private applied: string | null = null;

	get width(): PaneWidth | null {
		return this.shown?.width ?? null;
	}

	/** Returns whether the layout has to run for the change. */
	select(key: string, stored: PaneWidth | null): boolean {
		this.shown = stored === null ? null : {key, width: stored};
		const signature = stored === null ? null : `${key}=${stored}`;
		if (signature === this.applied) return false;
		this.applied = signature;
		return true;
	}

	/** A width `pappardelle companion width` stored for `key`. */
	store(key: string, width: PaneWidth | null): void {
		this.shown = width === null ? null : {key, width};
		this.applied = width === null ? null : `${key}=${width}`;
	}

	/** The user dragged the companion border of `key` to `columns`. */
	dragged(key: string, columns: number, selected: string | undefined): void {
		if (key !== selected && this.shown?.key !== key) return;
		this.shown = {key, width: columns};
		this.applied = `${key}=${columns}`;
	}
}
