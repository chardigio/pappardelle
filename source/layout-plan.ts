// The rail's screen as one plan every layout host renders: which way the
// panes run, how wide or tall each is, and whether the companion fits.

import {
	getListLayout,
	getPaneWidths,
	type PappardelleConfig,
} from './config.ts';
import type {PaneWidth, PaneWidths} from './layout-sizing.ts';

/** What the plan depends on besides the window's size. */
export type LayoutInputs = {
	spaceCount: number;
	/** Configured widths, with the shown space's own companion width applied. */
	paneWidths: PaneWidths;
	listLines: 1 | 2;
};

export type LayoutPlan = {
	direction: 'horizontal' | 'vertical';
	/** The screen is too narrow for side by side, so the rail sits on top. */
	stacked: boolean;
	listWidth: number | null;
	agentWidth: number | null;
	companionWidth: number | null;
	listHeight: number | null;
	agentHeight: number | null;
	hasCompanion: boolean;
};

/** The inputs `config` gives, with `spaceWidth` as the shown space's own companion width. */
export function layoutInputs(
	config: PappardelleConfig | null,
	spaceCount: number,
	spaceWidth: PaneWidth | null = null,
): LayoutInputs {
	const paneWidths = getPaneWidths(config);
	return {
		spaceCount,
		paneWidths:
			spaceWidth === null ? paneWidths : {...paneWidths, companion: spaceWidth},
		listLines: getListLayout(config) === 'two_line' ? 2 : 1,
	};
}
