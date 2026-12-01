// The rail's panes in a herdr tab.
//
// A herdr pane is a herdr terminal running one program; Pappardelle's viewer
// panes run `hc attach <terminal>`, so a viewer is a herdr terminal showing an
// hc terminal through hc's own client. Nothing is ever typed into a viewer: a
// person may be attached to it, and typed text would reach the space's agent.
// A viewer is made with its command already in it (`layout.apply` with a pane
// `command`), and pointing one at another terminal means making a new viewer
// in its place and closing the old one.
//
// `layout.apply` on an existing tab rebuilds the whole tab and kills the rail,
// so a new viewer is made alone in a tab of its own and moved beside the pane
// it joins or replaces. A pane closes when its program exits, which is how a
// viewer whose terminal ended disappears.

import {
	failed,
	isAbsent,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import type {HerdrRpc} from './rpc.ts';

/** The rail's own pane and its viewers; no companion where the screen has no room for one. */
export type RailPanes = {
	rail: string;
	agent: string;
	companion: string | null;
};

export type ViewerRole = 'agent' | 'companion';
export type SplitDirection = 'right' | 'down';

/** A node of a tab's layout, as herdr exports and applies it. */
export type HerdrNode =
	| {
			type: 'pane';
			pane_id?: string | null;
			label?: string | null;
			cwd?: string | null;
			command?: readonly string[] | null;
			env?: Readonly<Record<string, string>>;
	  }
	| {
			type: 'split';
			direction: SplitDirection;
			/** The first child's share. */
			ratio: number;
			first: HerdrNode;
			second: HerdrNode;
	  };

/** A split's place in its tab: `false` steps into the first child, `true` into the second. */
export type SplitPath = readonly boolean[];

function answerFailure(call: string, message: string): HerdrResult<never> {
	return failed(reportedFailure({source: 'herdr', call, code: null, message}));
}

function layoutRoot(answer: Record<string, unknown>): HerdrNode | undefined {
	const layout = answer['layout'] as {root?: HerdrNode} | undefined;
	return layout?.root;
}

/** The layout of the tab `tabId`. */
export async function exportTab(
	tabId: string,
	rpc: HerdrRpc,
): Promise<HerdrResult<HerdrNode>> {
	const exported = await rpc('layout.export', {tab_id: tabId});
	if (!exported.ok) return exported;
	const root = layoutRoot(exported.value);
	return root
		? succeeded(root)
		: answerFailure('layout.export', `tab ${tabId} came back with no layout`);
}

/**
 * Make `node` as the only pane of a new, unfocused tab in `workspaceId`, ready
 * to be moved where it belongs. The tab goes away when its pane is moved out.
 */
export async function paneInNewTab(
	workspaceId: string,
	node: HerdrNode,
	rpc: HerdrRpc,
): Promise<HerdrResult<string>> {
	const applied = await rpc('layout.apply', {
		workspace_id: workspaceId,
		tab_label: 'pappardelle-new-pane',
		focus: false,
		root: node,
	});
	if (!applied.ok) return applied;
	const root = layoutRoot(applied.value);
	return root?.type === 'pane' && root.pane_id
		? succeeded(root.pane_id)
		: answerFailure('layout.apply', 'the new tab came back with no pane');
}

/** Put `paneId` beside `target`, which keeps `ratio` of the space they share. */
export async function movePane(
	paneId: string,
	to: {tabId: string; target: string; split: SplitDirection; ratio: number},
	rpc: HerdrRpc,
): Promise<HerdrResult<void>> {
	const moved = await rpc('pane.move', {
		pane_id: paneId,
		destination: {
			type: 'tab',
			tab_id: to.tabId,
			target_pane_id: to.target,
			split: to.split,
			ratio: to.ratio,
		},
	});
	return moved.ok ? succeeded(undefined) : moved;
}

/** Close a pane, ending its program. A pane that has already gone is not an error. */
export async function closePane(
	paneId: string,
	rpc: HerdrRpc,
): Promise<HerdrResult<void>> {
	const closed = await rpc('pane.close', {pane_id: paneId});
	return closed.ok || isAbsent(closed.failure) ? succeeded(undefined) : closed;
}

export async function focusPane(
	paneId: string,
	rpc: HerdrRpc,
): Promise<HerdrResult<void>> {
	const focused = await rpc('pane.focus', {pane_id: paneId});
	return focused.ok ? succeeded(undefined) : focused;
}

/** Set one split's ratio; the panes' programs keep running and are resized. */
export async function setSplitRatio(
	tabId: string,
	path: SplitPath,
	ratio: number,
	rpc: HerdrRpc,
): Promise<HerdrResult<void>> {
	const set = await rpc('layout.set_split_ratio', {
		tab_id: tabId,
		path,
		ratio,
	});
	return set.ok ? succeeded(undefined) : set;
}

/** The size of the tab holding `paneId`, in cells. */
export type TabGlance = {
	/** The whole tab's cells, which the plan is made for. */
	area: {cols: number; rows: number};
	/** The panes in the tab now. */
	panes: Set<string>;
};

/** The size of the tab holding `paneId`, and the panes in it, from one request. */
export async function glanceAtTab(
	paneId: string,
	rpc: HerdrRpc,
): Promise<HerdrResult<TabGlance>> {
	const laidOut = await rpc('pane.layout', {pane_id: paneId});
	if (!laidOut.ok) return laidOut;
	const layout = laidOut.value['layout'] as
		| {
				area?: {width?: number; height?: number};
				panes?: Array<{pane_id?: string}>;
		  }
		| undefined;
	const area = layout?.area;
	if (!area?.width || !area.height)
		return answerFailure('pane.layout', `no area for the tab of ${paneId}`);
	return succeeded({
		area: {cols: area.width, rows: area.height},
		panes: new Set(
			(layout?.panes ?? []).flatMap(pane =>
				pane.pane_id ? [pane.pane_id] : [],
			),
		),
	});
}

function panes(node: HerdrNode): Array<Extract<HerdrNode, {type: 'pane'}>> {
	return node.type === 'pane'
		? [node]
		: [...panes(node.first), ...panes(node.second)];
}

export function paneIdsIn(node: HerdrNode): Set<string> {
	return new Set(
		panes(node).flatMap(pane => (pane.pane_id ? [pane.pane_id] : [])),
	);
}

/** The viewers a rail made in this tab, found by the label each was made with. */
export function viewersIn(
	node: HerdrNode,
	rail: string,
): Record<ViewerRole, string | null> {
	const labelled = (role: ViewerRole) =>
		panes(node).find(pane => pane.label === role && pane.pane_id !== rail)
			?.pane_id ?? null;
	return {agent: labelled('agent'), companion: labelled('companion')};
}

/**
 * The ratio every split of the tab should have for its panes to get the
 * sizes in `weights`, for the splits whose ratio is off. A split holding a
 * pane with no weight (one the person made) is left as it is.
 */
export function ratioChanges(
	root: HerdrNode,
	weights: ReadonlyMap<string, number>,
): Array<{path: SplitPath; ratio: number}> {
	const changes: Array<{path: SplitPath; ratio: number}> = [];
	const weigh = (node: HerdrNode, path: SplitPath): number | null => {
		if (node.type === 'pane') return weights.get(node.pane_id ?? '') ?? null;
		const first = weigh(node.first, [...path, false]);
		const second = weigh(node.second, [...path, true]);
		if (first === null || second === null) return null;
		const ratio = Math.round((first / (first + second)) * 10_000) / 10_000;
		if (Math.abs(ratio - node.ratio) > 0.001) changes.push({path, ratio});
		return first + second;
	};

	weigh(root, []);
	return changes;
}
