// The rail's screen as one plan every layout host renders: which way the
// panes run, how wide or tall each is, and whether the companion fits.

import {
	getListLayout,
	getPaneWidths,
	type PappardelleConfig,
} from './config.ts';
import {
	calculateLayoutForSize,
	MIN_COMPANION_WIDTH,
	type PaneWidth,
	type PaneWidths,
} from './layout-sizing.ts';
import {createLogger} from './logger.ts';

const log = createLogger('layout-plan');

/** A screen or tab in cells. */
export type Geometry = {cols: number; rows: number};

/** The size planned for when the host cannot measure the screen. */
export const DEFAULT_GEOMETRY: Geometry = {cols: 120, rows: 40};

/**
 * Rows the rail lists besides the open spaces: the main worktree, always
 * pinned at the top. Leaving it out clips the bottom row of a stacked rail.
 */
export const PINNED_LIST_ROWS = 1;

/** What the plan depends on besides the screen's size. */
export type LayoutInputs = {
	spaceCount: number;
	/** The configured widths. */
	paneWidths: PaneWidths;
	/**
	 * The shown space's own companion width, from `pappardelle companion
	 * width`. It beats the configured companion width and drops the configured
	 * agent width, so the agent takes what the side panes leave.
	 */
	spaceCompanionWidth: PaneWidth | null;
	listLines: 1 | 2;
};

/** What a host reports it laid out. */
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

/** Rail on top, agent below, no companion; sizes in rows. */
export type StackedPlan = LayoutPlan & {
	direction: 'vertical';
	stacked: true;
	listWidth: null;
	agentWidth: null;
	companionWidth: null;
	listHeight: number;
	agentHeight: number;
	hasCompanion: false;
};

/** Rail, agent and companion from left to right; sizes in columns. */
export type SideBySidePlan = LayoutPlan & {
	direction: 'horizontal';
	stacked: false;
	listWidth: number;
	agentWidth: number;
	/** null when the companion does not fit, and the agent has its columns. */
	companionWidth: number | null;
	listHeight: null;
	agentHeight: null;
};

export type PlannedLayout = StackedPlan | SideBySidePlan;

/** The layout of a screen of `geometry` cells. */
export function planLayout(
	geometry: Geometry,
	inputs: LayoutInputs,
): PlannedLayout {
	const space = inputs.spaceCompanionWidth;
	const sized = calculateLayoutForSize(
		geometry.cols,
		geometry.rows,
		inputs.spaceCount,
		{
			rail: inputs.paneWidths.rail,
			companion: space ?? inputs.paneWidths.companion,
			claude: space === null ? inputs.paneWidths.claude : null,
		},
		inputs.listLines,
		PINNED_LIST_ROWS,
	);
	if (sized.direction === 'vertical') {
		return {
			direction: 'vertical',
			stacked: true,
			listWidth: null,
			agentWidth: null,
			companionWidth: null,
			listHeight: sized.listHeight,
			agentHeight: sized.agentHeight,
			hasCompanion: false,
		};
	}

	const sideBySide = {
		direction: 'horizontal',
		stacked: false,
		listWidth: sized.listWidth,
		listHeight: null,
		agentHeight: null,
	} as const;
	if (sized.companionWidth >= MIN_COMPANION_WIDTH) {
		return {
			...sideBySide,
			agentWidth: sized.agentWidth,
			companionWidth: sized.companionWidth,
			hasCompanion: true,
		};
	}

	log.info(
		`Not enough space for companion pane (need ${MIN_COMPANION_WIDTH}, have ${sized.companionWidth})`,
	);
	return {
		...sideBySide,
		// The border column between agent and companion goes with them.
		agentWidth: sized.agentWidth + sized.companionWidth + 1,
		companionWidth: null,
		hasCompanion: false,
	};
}

/** The inputs `config` gives, with `spaceWidth` as the shown space's own companion width. */
export function layoutInputs(
	config: PappardelleConfig | null,
	spaceCount: number,
	spaceWidth: PaneWidth | null = null,
): LayoutInputs {
	return {
		spaceCount,
		paneWidths: getPaneWidths(config),
		spaceCompanionWidth: spaceWidth,
		listLines: getListLayout(config) === 'two_line' ? 2 : 1,
	};
}
