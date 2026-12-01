// What the rail's herdr tab holds and how big each pane is: the same rail,
// agent viewer and companion viewer the tmux layout builds, from the same
// plan, with herdr's split ratios standing in for tmux's pane sizes.

import type {PlannedLayout} from '../layout-plan.ts';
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

/** The way the plan splits the rail's tab. */
export function splitDirection(plan: PlannedLayout): SplitDirection {
	return plan.stacked ? 'down' : 'right';
}

/** Each pane's weight, the plan's cells, for the panes that exist. */
export function planWeights(
	plan: PlannedLayout,
	panes: {rail: string; agent: string | null; companion: string | null},
): Map<string, number> {
	const weights = new Map([
		[panes.rail, plan.stacked ? plan.listHeight : plan.listWidth],
	]);
	if (panes.agent)
		weights.set(panes.agent, plan.stacked ? plan.agentHeight : plan.agentWidth);
	if (panes.companion && plan.companionWidth !== null)
		weights.set(panes.companion, plan.companionWidth);
	return weights;
}
