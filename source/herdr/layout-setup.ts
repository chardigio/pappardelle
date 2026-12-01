// What the rail's herdr tab holds and how big each pane is: the same rail,
// agent viewer and companion viewer the tmux layout builds, sized by the same
// maths, with herdr's split ratios standing in for tmux's pane widths.

import type {LayoutInputs, LayoutPlan} from '../layout-plan.ts';
import {calculateLayoutForSize, MIN_COMPANION_WIDTH} from '../layout-sizing.ts';
import type {HerdrNode, SplitDirection, ViewerRole} from './layout.ts';
import {terminalName} from './terminals.ts';

/** What a viewer pane shows: a space's hc terminal, or a line of text. */
export type ViewerTarget =
	| {kind: 'terminal'; session: string}
	| {kind: 'message'; text: string};

export function sameTarget(a: ViewerTarget, b: ViewerTarget): boolean {
	return a.kind === 'terminal'
		? b.kind === 'terminal' && a.session === b.session
		: b.kind === 'message' && a.text === b.text;
}

/**
 * Where viewers start, and the env `hc attach` needs to reach the core: a
 * herdr pane gets the herdr server's env, which need not name this core.
 */
export type ViewerContext = {
	cwd: string;
	coreEnv: Readonly<Record<string, string>>;
};

export function viewerCommand(target: ViewerTarget): string[] {
	return target.kind === 'terminal'
		? ['hc', 'attach', terminalName(target.session)]
		: // Holds the text on screen: the pane closes when its program ends.
			[
				'/bin/sh',
				'-c',
				'printf "%s\\n" "$1"; exec tail -f /dev/null',
				'pappardelle',
				target.text,
			];
}

export function viewerNode(
	role: ViewerRole,
	target: ViewerTarget,
	context: ViewerContext,
): HerdrNode {
	return {
		type: 'pane',
		label: role,
		cwd: context.cwd,
		command: viewerCommand(target),
		env: context.coreEnv,
	};
}

/** The panes' sizes in cells, as weights; `companion` is null where it does not fit. */
export type HerdrPlan = {
	direction: SplitDirection;
	rail: number;
	agent: number;
	companion: number | null;
};

/** Today's tmux sizes for a tab of `area`. */
export function herdrPlan(
	area: {cols: number; rows: number},
	inputs: LayoutInputs,
): HerdrPlan {
	const sized = calculateLayoutForSize(
		area.cols,
		area.rows,
		inputs.spaceCount,
		inputs.paneWidths,
		inputs.listLines,
	);
	if (sized.direction === 'vertical') {
		const rail = sized.listHeight ?? Math.floor(area.rows / 2);
		return {
			direction: 'down',
			rail,
			agent: sized.agentHeight ?? area.rows - rail,
			companion: null,
		};
	}

	const companion = sized.companionWidth ?? 0;
	return {
		direction: 'right',
		rail: sized.listWidth ?? Math.floor(area.cols / 4),
		agent: sized.agentWidth ?? Math.floor(area.cols / 2),
		companion: companion >= MIN_COMPANION_WIDTH ? companion : null,
	};
}

/** Each pane's weight, for the panes that exist. */
export function planWeights(
	plan: HerdrPlan,
	panes: {rail: string; agent: string | null; companion: string | null},
): Map<string, number> {
	const weights = new Map([[panes.rail, plan.rail]]);
	if (panes.agent) weights.set(panes.agent, plan.agent);
	if (panes.companion && plan.companion !== null)
		weights.set(panes.companion, plan.companion);
	return weights;
}

export function layoutPlanOf(
	plan: HerdrPlan,
	hasCompanion: boolean,
): LayoutPlan {
	const stacked = plan.direction === 'down';
	return {
		direction: stacked ? 'vertical' : 'horizontal',
		stacked,
		listWidth: stacked ? null : plan.rail,
		agentWidth: stacked ? null : plan.agent,
		companionWidth: plan.companion,
		listHeight: stacked ? plan.rail : null,
		agentHeight: stacked ? plan.agent : null,
		hasCompanion,
	};
}
