// What the rail's herdr tab holds and how big each pane is: the same rail,
// agent viewer and companion viewer the tmux layout builds, from the same
// plan, with herdr's split ratios standing in for tmux's pane sizes.

import {splitTargets} from '../companion-splits.ts';
import type {PaneWidth} from '../layout-sizing.ts';
import type {PlannedLayout} from '../layout-plan.ts';
import type {
	HerdrNode,
	SplitDirection,
	SplitPath,
	ViewerRole,
} from './layout.ts';

/**
 * What a viewer pane shows: one run of a space's hc terminal, by its address,
 * or a line of text. A restarted program runs under a new address, so a
 * viewer of the old run no longer shows it.
 */
export type ViewerTarget =
	| {kind: 'terminal'; session: string; address: string}
	| {kind: 'message'; text: string};

export function sameTarget(a: ViewerTarget, b: ViewerTarget): boolean {
	return a.kind === 'terminal'
		? b.kind === 'terminal' && a.address === b.address
		: b.kind === 'message' && a.text === b.text;
}

/** A viewer of a companion split is labelled `split`; the rail's own viewers by their role. */
export type ViewerLabel = ViewerRole | 'split';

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
		? ['hc', 'attach', target.address]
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
	label: ViewerLabel,
	target: ViewerTarget,
	context: ViewerContext,
): HerdrNode {
	return {
		type: 'pane',
		label,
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

/**
 * `root` with the smallest split holding `pane` and every pane in `with`
 * folded into `pane`, so the plan's weights size the splits around it as if
 * it were alone. Paths in the folded tree are paths in `root`.
 */
export function foldInto(
	root: HerdrNode,
	pane: string,
	others: ReadonlySet<string>,
): HerdrNode {
	if (root.type === 'pane' || others.size === 0) return root;
	const ids = paneIds(root);
	if (ids.includes(pane) && ids.every(id => id === pane || others.has(id)))
		return {type: 'pane', pane_id: pane};
	return {
		...root,
		first: foldInto(root.first, pane, others),
		second: foldInto(root.second, pane, others),
	};
}

function paneIds(node: HerdrNode): string[] {
	return node.type === 'pane'
		? [node.pane_id ?? '']
		: [...paneIds(node.first), ...paneIds(node.second)];
}

/** The panes of a tab carrying `label`. */
export function panesLabelled(node: HerdrNode, label: string): string[] {
	if (node.type === 'split') {
		return [
			...panesLabelled(node.first, label),
			...panesLabelled(node.second, label),
		];
	}

	return node.label === label && node.pane_id ? [node.pane_id] : [];
}

/** The split directly holding `pane`, with its place in the tab. */
export function splitAbove(
	root: HerdrNode,
	pane: string,
	path: SplitPath = [],
): {path: SplitPath; ratio: number} | null {
	if (root.type === 'pane') return null;
	for (const [child, step] of [
		[root.first, false],
		[root.second, true],
	] as const) {
		if (child.type === 'pane' && child.pane_id === pane)
			return {path, ratio: root.ratio};
		const below = splitAbove(child, pane, [...path, step]);
		if (below) return below;
	}

	return null;
}

/** The cells a herdr pane's border takes from the program in it: a pane's pty is its rect less these. */
const PANE_CHROME = {width: 3, height: 2};

/**
 * The share main keeps as each split comes off it, in the order they are
 * made, for main's `column` of the tab (in cells). Each split gets the cells
 * `splitTargets` gives it plus its border, which main loses too.
 */
export function splitRatios(
	splits: ReadonlyArray<{split: SplitDirection; size: PaneWidth | null}>,
	column: {width: number; height: number},
): number[] {
	const targets = splitTargets(
		splits,
		{
			width: column.width - PANE_CHROME.width,
			height: column.height - PANE_CHROME.height,
		},
		{width: PANE_CHROME.width - 1, height: PANE_CHROME.height - 1},
	);
	const main = {...column};
	return splits.map(({split}, index) => {
		const axis = split === 'right' ? 'width' : 'height';
		const taken = targets[index]! + PANE_CHROME[axis];
		const ratio = Math.min(0.95, Math.max(0.05, 1 - taken / main[axis]));
		main[axis] -= taken;
		return Math.round(ratio * 10_000) / 10_000;
	});
}
