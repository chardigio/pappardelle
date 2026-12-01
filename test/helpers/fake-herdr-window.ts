import type {AppCli} from '../../source/herdr/app.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from '../../source/herdr/failure.ts';
import type {Core} from '../../source/herdr/terminals.ts';
import type {Geometry} from '../../source/layout-plan.ts';

type Block = {id: string; type: 'block'; terminal: string; weight: number};
type Container = {
	id: string;
	type: 'row' | 'column';
	weight: number;
	children: Node[];
};
type Node = Block | Container;

/**
 * A Herdr window `options.size` cells big (`resize` changes it) holding one tab with the rail's pane `p1`
 * (terminal `t1`), answering the `herdr-app` commands the layout uses, and
 * laying panes out as the window does (live-facts-2 B): a split in the
 * direction of the container holding its pane joins that container with half
 * the pane's weight; one the other way wraps the pane in a new container. A
 * container left with one child gives way to it. Siblings share their
 * container's cells by weight, and each pane draws its share less `options.margin`,
 * the cells its padding and divider take.
 *
 * Commands in `refuse` fail as the window reports a refusal; the set may change
 * as a test goes. The first `options.droppedShows` shows are answered ok and
 * drawn never. Every `do` command is kept in `commands`. A show or focus
 * applies at the next `shot`; `status` names the focused pane. `core(base)`
 * adds what the window keeps in the core: the tab tree as the `herdr-app`
 * document, and the size of each terminal it draws.
 */
export function fakeWindow(
	refuse: ReadonlySet<string> = new Set(),
	options: {size?: Geometry; margin?: Geometry; droppedShows?: number} = {},
) {
	let dropped = options.droppedShows ?? 0;
	let size = options.size ?? {cols: 120, rows: 40};
	const margin = options.margin ?? {cols: 4, rows: 2};
	const root: Container = {
		id: 'tb1',
		type: 'row',
		weight: 1,
		children: [{id: 'p1', type: 'block', terminal: 't1', weight: 1}],
	};
	const commands: string[][] = [];
	let next = 2;
	// A show or focus applies at the next frame, and one sent before that
	// frame replaces it, as the window does while it is off screen.
	// `terminal` is what the pane is to draw: another terminal, its own again
	// (`own`), or unchanged for a focus (null).
	let pending: {pane: string; terminal: string | null} | null = null;
	let focused = 'p1';
	const showing = new Map<string, string>();

	const blocks = (node: Node = root): Block[] =>
		node.type === 'block' ? [node] : node.children.flatMap(n => blocks(n));
	const parentOf = (id: string, node: Container = root): Container | null => {
		for (const child of node.children) {
			if (child.id === id) return node;
			if (child.type !== 'block') {
				const found = parentOf(id, child);
				if (found) return found;
			}
		}

		return null;
	};

	const find = (id: string): Node | null => {
		if (id === root.id) return root;
		return parentOf(id)?.children.find(child => child.id === id) ?? null;
	};

	const split = (paneId: string, direction: string) => {
		const parent = parentOf(paneId)!;
		const index = parent.children.findIndex(child => child.id === paneId);
		const source = parent.children[index]!;
		const added: Block = {
			id: `p${next}`,
			type: 'block',
			terminal: `t${next}`,
			weight: source.weight / 2,
		};
		next++;
		const type = direction === 'right' ? 'row' : 'column';
		if (parent.type === type) {
			source.weight /= 2;
			parent.children.splice(index + 1, 0, added);
		} else {
			parent.children[index] = {
				id: `s${next++}`,
				type,
				weight: source.weight,
				children: [source, added],
			};
			source.weight = 0.5;
			added.weight = 0.5;
		}

		return added;
	};

	const close = (paneId: string) => {
		const parent = parentOf(paneId)!;
		parent.children = parent.children.filter(child => child.id !== paneId);
		const grand = parent === root ? null : parentOf(parent.id);
		if (grand && parent.children.length === 1) {
			const only = parent.children[0]!;
			only.weight = parent.weight;
			grand.children = grand.children.map(child =>
				child === parent ? only : child,
			);
		}
	};

	/** Each pane's cells: its share of the tab, less the margin. */
	const cells = (): Map<string, Geometry> => {
		const sized = new Map<string, Geometry>();
		const lay = (node: Node, area: Geometry) => {
			if (node.type === 'block') {
				sized.set(node.id, {
					cols: Math.round(area.cols - margin.cols),
					rows: Math.round(area.rows - margin.rows),
				});
				return;
			}

			const total = node.children.reduce((sum, child) => sum + child.weight, 0);
			for (const child of node.children) {
				const share = child.weight / total;
				lay(
					child,
					node.type === 'row'
						? {cols: area.cols * share, rows: area.rows}
						: {cols: area.cols, rows: area.rows * share},
				);
			}
		};

		lay(root, size);
		return sized;
	};

	const doc = (node: Node): Record<string, unknown> =>
		node.type === 'block'
			? {
					id: node.id,
					type: 'block',
					content: {terminal: node.terminal},
					size: {weight: node.weight},
				}
			: {
					id: node.id,
					type: node.type,
					size: {weight: node.weight},
					children: node.children.map(child => doc(child)),
				};

	const cli: AppCli = async args => {
		if (args[0] === 'shot') {
			if (pending) {
				focused = pending.pane;
				if (pending.terminal === 'own') showing.delete(pending.pane);
				else if (pending.terminal) showing.set(pending.pane, pending.terminal);
				pending = null;
			}

			return succeeded({kind: 'text', text: args[1] ?? ''});
		}

		if (args[0] === 'status') {
			return succeeded({kind: 'json', value: {focused_pane: focused}});
		}

		if (args[0] === 'ls') {
			const terminals = blocks().map(block => ({
				terminal: block.terminal,
				pane: block.id,
				sub_agents: [],
			}));
			return succeeded({
				kind: 'json',
				value: {
					spaces: [
						{
							id: 'sp1',
							name: 'repo',
							tabs: [{id: 'tb1', name: 'rail', terminals}],
						},
					],
				},
			});
		}

		commands.push(args.slice(1));
		const command = args[1] ?? '';
		if (refuse.has(command)) {
			return failed(
				reportedFailure({
					source: 'herdr-app',
					call: command,
					code: null,
					message: 'refused',
				}),
			);
		}

		const flag = (name: string) =>
			args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1]! : '';
		// The window answers ok to a show of a terminal it has not learnt of
		// yet, and draws nothing.
		if (command === 'terminal.show' && dropped > 0) {
			dropped--;
		} else if (command === 'terminal.show') {
			pending = {pane: flag('pane'), terminal: flag('terminal') || 'own'};
		}

		if (command === 'pane.focus')
			pending = {pane: flag('pane'), terminal: null};

		if (command === 'pane.split') {
			const added = split(flag('pane'), flag('direction'));
			focused = added.id;
			return succeeded({
				kind: 'json',
				value: {pane: added.id, terminal: added.terminal},
			});
		}

		if (command === 'pane.close') {
			close(flag('pane'));
			showing.delete(flag('pane'));
		}

		if (command === 'layout.resize') {
			find(flag('id'))!.weight = Number(flag('weight'));
		}

		return succeeded({kind: 'json', value: {ok: true}});
	};

	/** The terminal each pane draws: the one shown in it, else its own. */
	const drawn = (): Map<string, Geometry> => {
		const sized = cells();
		const byTerminal = new Map<string, Geometry>();
		for (const block of blocks()) {
			const terminal = showing.get(block.id) ?? block.terminal;
			byTerminal.set(terminal, sized.get(block.id)!);
		}

		return byTerminal;
	};

	return {
		commands,
		cli,
		/** The terminal each pane draws, once a frame has drawn it. */
		showing,
		focused: () => focused,
		resize(to: Geometry) {
			size = to;
		},
		/** The panes in the tab, in layout order. */
		panes: () => blocks().map(block => block.id),
		/** The terminal a pane owns, which it draws when nothing is shown in it. */
		ownTerminal: (pane: string) =>
			blocks().find(block => block.id === pane)?.terminal ?? null,
		/** Each pane's cells. */
		cells,
		/** Which way the split holding `pane` runs. */
		splitOf: (pane: string) =>
			parentOf(pane)?.type === 'column' ? 'down' : 'right',
		core(base: Core): Core {
			return {
				async call<T>(method: string, params: Record<string, unknown> = {}) {
					if (method === 'doc.get') {
						const value = {
							spaces: [
								{id: 'sp1', tabs: [{id: 'tb1', name: 'rail', root: doc(root)}]},
							],
						};
						return succeeded({value}) as HerdrResult<T>;
					}

					const answer = await base.call(method, params);
					const terminal = drawn().get(String(params['terminal']));
					if (method === 'terminal.get' && answer.ok && terminal) {
						return succeeded({...answer.value, ...terminal}) as HerdrResult<T>;
					}

					return answer as HerdrResult<T>;
				},
			};
		},
	};
}
