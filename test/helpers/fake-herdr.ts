import {
	failed,
	reportedFailure,
	succeeded,
} from '../../source/herdr/failure.ts';
import type {HerdrNode} from '../../source/herdr/layout.ts';
import type {HerdrRpc} from '../../source/herdr/rpc.ts';

type Pane = Extract<HerdrNode, {type: 'pane'}> & {pane_id: string};
type Tab = {id: string; workspace: string; root: HerdrNode};

/**
 * A herdr server answering the socket requests the herdr host makes, holding
 * workspace `ws1` with tab `tab1`, whose only pane is the rail `h0`. Tabs are
 * trees of splits the way herdr keeps them: `layout.apply` makes a tab,
 * `pane.move` splits the target's slot, `pane.close` gives the slot back to
 * the sibling. Every request is kept in `calls`, and text or keys sent to a
 * pane in `typed`. Every tab's area is 200x50 until `resize`.
 */
export function fakeHerdr() {
	const calls: Array<{method: string; params: Record<string, unknown>}> = [];
	const typed: Array<{pane: string; method: string}> = [];
	const workspaces = [{workspace_id: 'ws1', label: 'pappardelle:repo'}];
	const tabs: Tab[] = [
		{
			id: 'tab1',
			workspace: 'ws1',
			root: {type: 'pane', pane_id: 'h0', label: 'rail'},
		},
	];
	let next = 1;
	let focused = 'h0';
	let area = {width: 200, height: 50};

	const notFound = (id: unknown) =>
		failed<never>(
			reportedFailure({
				source: 'herdr',
				call: 'fake',
				code: 'pane_not_found',
				message: `pane ${String(id)} not found`,
			}),
		);

	const panesOf = (node: HerdrNode): Pane[] =>
		node.type === 'pane'
			? [node as Pane]
			: [...panesOf(node.first), ...panesOf(node.second)];
	const tabOf = (paneId: unknown) =>
		tabs.find(tab => panesOf(tab.root).some(pane => pane.pane_id === paneId));

	const fresh = (node: HerdrNode): HerdrNode =>
		node.type === 'pane'
			? {...node, pane_id: `h${next++}`}
			: {...node, first: fresh(node.first), second: fresh(node.second)};

	/** `node` with the leaf `paneId` swapped for `replacement` (or dropped, giving its sibling the slot). */
	const without = (
		node: HerdrNode,
		paneId: string,
		replacement: HerdrNode | null,
	): HerdrNode | null => {
		if (node.type === 'pane')
			return node.pane_id === paneId ? replacement : node;
		const first = without(node.first, paneId, replacement);
		const second = without(node.second, paneId, replacement);
		if (!first) return second;
		if (!second) return first;
		return {...node, first, second};
	};

	const remove = (paneId: string): Pane | null => {
		const tab = tabOf(paneId);
		if (!tab) return null;
		const pane = panesOf(tab.root).find(entry => entry.pane_id === paneId)!;
		const root = without(tab.root, paneId, null);
		if (root) tab.root = root;
		else tabs.splice(tabs.indexOf(tab), 1);
		return pane;
	};

	const rpc: HerdrRpc = async (method, params) => {
		calls.push({method, params});
		switch (method) {
			case 'layout.apply': {
				const root = fresh(params['root'] as HerdrNode);
				const replaced = tabs.findIndex(tab => tab.id === params['tab_id']);
				const workspace =
					replaced === -1
						? String(params['workspace_id'])
						: tabs[replaced]!.workspace;
				const tab = {id: `tab${next++}`, workspace, root};
				if (replaced === -1) tabs.push(tab);
				else tabs.splice(replaced, 1, tab);
				return succeeded({
					layout: {workspace_id: workspace, tab_id: tab.id, root},
				});
			}

			case 'layout.export': {
				const tab = tabs.find(entry => entry.id === params['tab_id']);
				return tab
					? succeeded({layout: {tab_id: tab.id, root: tab.root}})
					: notFound(params['tab_id']);
			}

			case 'pane.layout': {
				const tab = tabOf(params['pane_id']);
				return tab
					? succeeded({
							layout: {
								area,
								panes: panesOf(tab.root).map(pane => ({
									pane_id: pane.pane_id,
								})),
							},
						})
					: notFound(params['pane_id']);
			}

			case 'pane.move': {
				const destination = params['destination'] as {
					tab_id: string;
					target_pane_id: string;
					split: 'right' | 'down';
					ratio: number;
				};
				const tab = tabs.find(entry => entry.id === destination.tab_id);
				const target = tab
					? panesOf(tab.root).find(
							pane => pane.pane_id === destination.target_pane_id,
						)
					: undefined;
				if (!tab || !target) return notFound(destination.target_pane_id);
				const moved = remove(String(params['pane_id']));
				if (!moved) return notFound(params['pane_id']);
				tab.root = without(tab.root, target.pane_id, {
					type: 'split',
					direction: destination.split,
					ratio: destination.ratio,
					first: target,
					second: moved,
				})!;
				return succeeded({move_result: {changed: true}});
			}

			case 'pane.close': {
				return remove(String(params['pane_id']))
					? succeeded({type: 'ok'})
					: notFound(params['pane_id']);
			}

			case 'pane.focus': {
				if (!tabOf(params['pane_id'])) return notFound(params['pane_id']);
				focused = String(params['pane_id']);
				return succeeded({pane: {pane_id: focused, focused: true}});
			}

			case 'pane.get': {
				const tab = tabOf(params['pane_id']);
				return tab
					? succeeded({
							pane: {pane_id: params['pane_id'], workspace_id: tab.workspace},
						})
					: notFound(params['pane_id']);
			}

			case 'layout.set_split_ratio': {
				const tab = tabs.find(entry => entry.id === params['tab_id']);
				let node = tab?.root;
				for (const step of params['path'] as boolean[]) {
					node =
						node?.type === 'split'
							? step
								? node.second
								: node.first
							: undefined;
				}

				if (node?.type !== 'split') return notFound(params['path']);
				node.ratio = Number(params['ratio']);
				return succeeded({});
			}

			case 'pane.send_input':
			case 'pane.send_text':
			case 'pane.send_keys': {
				typed.push({pane: String(params['pane_id']), method});
				return succeeded({type: 'ok'});
			}

			case 'workspace.list': {
				return succeeded({workspaces});
			}

			case 'workspace.create': {
				const id = `w${next++}`;
				workspaces.push({workspace_id: id, label: String(params['label'])});
				const tab = {
					id: `tab${next++}`,
					workspace: id,
					root: fresh({type: 'pane', label: null}),
				};
				tabs.push(tab);
				return succeeded({
					workspace: {workspace_id: id},
					tab: {tab_id: tab.id},
					root_pane: {pane_id: panesOf(tab.root)[0]!.pane_id},
				});
			}

			case 'workspace.focus': {
				return succeeded({});
			}

			default: {
				return failed(
					reportedFailure({
						source: 'herdr',
						call: method,
						code: 'unknown_method',
						message: method,
					}),
				);
			}
		}
	};

	return {
		rpc,
		calls,
		typed,
		workspaces,
		tabs,
		focused: () => focused,
		/** The panes of the rail's tab, as `[label, command]`, left to right. */
		railTab: () =>
			panesOf(tabs.find(tab => tab.id === 'tab1')!.root).map(pane => ({
				id: pane.pane_id,
				label: pane.label ?? null,
				command: pane.command ?? null,
			})),
		/** The client's size changed, so every tab's area did. */
		resize(width: number, height: number) {
			area = {width, height};
		},
		/** A viewer's program exited, which closes its pane. */
		exit(paneId: string) {
			remove(paneId);
		},
	};
}
