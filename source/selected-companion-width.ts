import type {PaneWidth} from './layout-sizing.ts';

type CompanionWidth = {key: string; width: PaneWidth};

function sameWidth(
	a: CompanionWidth | null,
	b: CompanionWidth | null,
): boolean {
	return a === null || b === null
		? a === b
		: a.key === b.key && a.width === b.width;
}

/**
 * The selected space's own companion width, for the next pane layout: the
 * width stored for it, or the one the user last dragged its border to.
 */
export class SelectedCompanionWidth {
	private shown: CompanionWidth | null = null;
	// The selection and width last laid out, so selecting the same space again
	// doesn't lay the panes out again.
	private applied: CompanionWidth | null = null;

	get width(): PaneWidth | null {
		return this.shown?.width ?? null;
	}

	/** Returns whether the layout has to run for the change. */
	select(key: string, stored: PaneWidth | null): boolean {
		this.shown = stored === null ? null : {key, width: stored};
		if (sameWidth(this.shown, this.applied)) return false;
		this.applied = this.shown;
		return true;
	}

	/** A width `pappardelle companion width` stored for `key`. */
	store(key: string, width: PaneWidth | null): void {
		this.shown = width === null ? null : {key, width};
		this.applied = this.shown;
	}

	/** The user dragged the companion border of `key` to `columns`. */
	dragged(key: string, columns: number, selected: string | undefined): void {
		if (key !== selected && this.shown?.key !== key) return;
		this.shown = {key, width: columns};
		this.applied = this.shown;
	}
}
