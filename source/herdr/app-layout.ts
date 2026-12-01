// Pappardelle's panes in the Herdr desktop window.
//
// The desktop app models panes differently from both tmux and the `herdr` CLI:
//
//   tmux / herdr CLI   a pane is a *viewer*. It runs `tmux attach` or
//                      `hc attach`, and showing another space means typing
//                      another command into it.
//   Herdr desktop      a pane *owns* a terminal: the one `pane.split` made
//                      for it. But `terminal.show` displays *another*
//                      terminal in that pane "for now", and the shown
//                      terminal takes the keys. That is the same viewer
//                      semantics tmux has, so switching space means showing
//                      that space's terminals in the panes that are already
//                      there -- not selecting a tab.
//
// What does *not* work is the earlier design: it relied on a space's tab being
// selected to show its panes, which put the rail in a tab of its own and left
// the person looking at an agent and companion with no rail beside them. The
// three panes belong in one tab, like tmux's window.
//
// So this module deals in one tab: the one holding the rail. The rail's own
// pane is split into the viewers the plan has room for, and each space's agent
// and companion are core terminals with no pane of their own (unlabelled, so
// the window does not adopt them into a tab behind the person's back) shown in
// those panes.

import type {Geometry} from '../layout-plan.ts';
import {
	answerField,
	doCommand,
	listSpaces,
	type AppCli,
	type AppSpace,
} from './app.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import {
	findTerminalsByLabels,
	VIEWER_LABEL,
	VIEWER_ROLE_LABEL,
	type Core,
} from './terminals.ts';

/** Where this process sits in the desktop window. */
export type AppLocation = {
	spaceId: string;
	tabId: string;
	paneId: string;
};

function acknowledged(
	result: HerdrResult<Record<string, unknown>>,
): HerdrResult<void> {
	return result.ok ? succeeded(undefined) : result;
}

/**
 * The space and tab whose pane holds this process, found by matching
 * `HC_TERMINAL_ID` against the window's listing. Null when this process runs
 * outside the window, which is the signal to use another backend instead of
 * guessing.
 */
export async function locateResult(
	terminalId: string | undefined,
	cli: AppCli,
): Promise<HerdrResult<AppLocation | null>> {
	if (!terminalId) return succeeded(null);
	const spaces = await listSpaces(cli);
	return spaces.ok
		? succeeded(findTerminalIn(spaces.value, terminalId))
		: spaces;
}

/** Where a terminal sits: its space, its tab and its pane. */
export function findTerminalIn(
	spaces: readonly AppSpace[],
	terminalId: string,
): AppLocation | null {
	for (const space of spaces) {
		for (const tab of space.tabs) {
			for (const terminal of tab.terminals) {
				if (terminal.terminal === terminalId) {
					return {spaceId: space.id, tabId: tab.id, paneId: terminal.pane};
				}
			}
		}
	}

	return null;
}

/**
 * The rail's own viewer panes, found by the label `pane.split` put on them.
 *
 * The pane itself carries no mark saying who made it, so a relaunch cannot tell
 * its own viewers from a pane the person split in the same tab. The label does:
 * each viewer terminal names the rail that made it, so these are Pappardelle's
 * panes and nobody else's.
 */
export async function findViewerPanes(
	railTerminal: string,
	deps: {cli: AppCli; core: Core},
): Promise<HerdrResult<{agent: string; companion: string}>> {
	const viewers = await findTerminalsByLabels(
		{[VIEWER_LABEL]: railTerminal},
		{},
		deps.core,
	);
	if (!viewers.ok) return viewers;
	const spaces = await listSpaces(deps.cli);
	if (!spaces.ok) return spaces;
	return succeeded(
		viewerPanesAmong(viewers.value, address =>
			findTerminalIn(spaces.value, address),
		),
	);
}

/**
 * The pane ids of the labelled viewers, by role.
 *
 * Separated from the listing calls so the rule that matters -- a labelled
 * terminal only counts if the window is still drawing it in a pane -- is
 * checkable without a live window. An empty id means the role has no viewer,
 * which the caller answers by making one.
 */
export function viewerPanesAmong(
	viewers: ReadonlyArray<{address: string; labels: Record<string, string>}>,
	locate: (terminalId: string) => {paneId: string} | null,
): {agent: string; companion: string} {
	const paneOf = (role: string): string => {
		const viewer = viewers.find(
			candidate => candidate.labels[VIEWER_ROLE_LABEL] === role,
		);
		if (!viewer) return '';
		return locate(viewer.address)?.paneId ?? '';
	};

	return {agent: paneOf('agent'), companion: paneOf('companion')};
}

/**
 * Split a pane, returning the new pane and the terminal it came with.
 *
 * The new pane comes with a terminal of its own, which is what the window
 * draws until something is shown in it. That terminal is what carries the
 * viewer label, so it is returned with the pane.
 */
export async function splitPaneInApp(
	paneId: string,
	direction: 'right' | 'down',
	cli: AppCli,
): Promise<HerdrResult<{paneId: string; terminalId: string}>> {
	const answer = await doCommand('pane.split', {pane: paneId, direction}, cli);
	if (!answer.ok) return answer;
	const newPane = answerField(answer.value, 'pane');
	const newTerminal = answerField(answer.value, 'terminal');
	if (newPane && newTerminal) {
		return succeeded({paneId: newPane, terminalId: newTerminal});
	}

	return failed(
		reportedFailure({
			source: 'herdr-app',
			call: 'pane.split',
			code: null,
			message: `split of ${paneId} named no pane and terminal`,
		}),
	);
}

/**
 * Show a terminal in a pane, in place of the pane's own.
 *
 * This is the desktop equivalent of `tmux attach` in a viewer pane: the shown
 * terminal takes the keys, and it stays shown across tab and space switches
 * until another `terminal.show` replaces it.
 */
export async function showTerminalResult(
	terminalId: string,
	paneId: string,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(
		await doCommand('terminal.show', {terminal: terminalId, pane: paneId}, cli),
	);
}

/** Show a pane's own terminal again, in place of whatever was shown in it. */
export async function showOwnTerminal(
	paneId: string,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('terminal.show', {pane: paneId}, cli));
}

/** Focus a pane, which is how the desktop backend puts the keyboard in it. */
export async function focusPaneResult(
	paneId: string,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('pane.focus', {pane: paneId}, cli));
}

/**
 * Give a pane a share of the row or column holding it. `layout.resize` takes a
 * `weight`: siblings split their container in proportion to their weights, so
 * the shape holds at any window size.
 */
export async function sizePaneInApp(
	paneId: string,
	weight: number,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(
		await doCommand('layout.resize', {id: paneId, weight}, cli),
	);
}

/** Close a pane the rail split off. */
export async function closePaneInApp(
	paneId: string,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('pane.close', {pane: paneId}, cli));
}

/** Name the tab the panes live in, so the window's strip reads like the rail. */
export async function nameTab(
	tabId: string,
	name: string,
	cli: AppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('tab.rename', {id: tabId, name}, cli));
}

/**
 * One node of a tab's layout in the window: a pane drawing a terminal, a row
 * (`right`) or column (`down`) of nodes, or anything else the window can hold.
 * `weight` is the node's share among its siblings.
 */
export type AppNode =
	| {kind: 'pane'; id: string; terminal: string; weight: number}
	| {
			kind: 'split';
			id: string;
			direction: 'right' | 'down';
			weight: number;
			children: AppNode[];
	  }
	| {kind: 'other'; id: string; weight: number};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNode(raw: unknown): AppNode | null {
	if (!isRecord(raw) || typeof raw['id'] !== 'string') return null;
	const {id, type, content, size, children} = raw;
	const weight =
		isRecord(size) && typeof size['weight'] === 'number' ? size['weight'] : 1;
	if (type === 'block') {
		const terminal = isRecord(content) ? content['terminal'] : undefined;
		return typeof terminal === 'string'
			? {kind: 'pane', id, terminal, weight}
			: {kind: 'other', id, weight};
	}

	if (type !== 'row' && type !== 'column') return {kind: 'other', id, weight};
	if (!Array.isArray(children)) return null;
	const parsed: AppNode[] = [];
	for (const child of children) {
		const node = parseNode(child);
		if (!node) return null;
		parsed.push(node);
	}

	return {
		kind: 'split',
		id,
		direction: type === 'row' ? 'right' : 'down',
		weight,
		children: parsed,
	};
}

function unreadable(message: string): HerdrResult<never> {
	return failed(
		reportedFailure({source: 'core', call: 'doc.get', code: null, message}),
	);
}

/**
 * The layout of tab `tabId`. Neither `ls` nor `status` says how panes are
 * arranged; the window keeps every tab's tree, with node ids and weights, in
 * the core's `herdr-app` document.
 */
export async function tabLayout(
	tabId: string,
	core: Core,
): Promise<HerdrResult<AppNode>> {
	const got = await core.call<{value?: unknown}>('doc.get', {
		name: 'herdr-app',
	});
	if (!got.ok) return got;
	const {value} = got.value;
	const spaces = isRecord(value) ? value['spaces'] : undefined;
	for (const space of Array.isArray(spaces) ? spaces : []) {
		const tabs = isRecord(space) ? space['tabs'] : undefined;
		for (const tab of Array.isArray(tabs) ? tabs : []) {
			if (!isRecord(tab) || tab['id'] !== tabId) continue;
			const root = parseNode(tab['root']);
			return root
				? succeeded(root)
				: unreadable(`tab ${tabId}'s layout is unreadable`);
		}
	}

	return unreadable(`the window's document has no tab ${tabId}`);
}

/** The nodes from `root` down to node `id`, or null when it is not in the tree. */
function pathTo(root: AppNode, id: string): AppNode[] | null {
	if (root.id === id) return [root];
	if (root.kind !== 'split') return null;
	for (const child of root.children) {
		const below = pathTo(child, id);
		if (below) return [root, ...below];
	}

	return null;
}

/** A pane's share of its tab's width and height, or null when it is not in the tree. */
export function paneShare(root: AppNode, pane: string): Geometry | null {
	const path = pathTo(root, pane);
	if (!path) return null;
	const share = {cols: 1, rows: 1};
	for (let index = path.length - 1; index > 0; index--) {
		const parent = path[index - 1]!;
		if (parent.kind !== 'split') continue;
		const total = parent.children.reduce((sum, node) => sum + node.weight, 0);
		const part = path[index]!.weight / total;
		if (parent.direction === 'right') share.cols *= part;
		else share.rows *= part;
	}

	return share;
}

/** The terminal a pane owns, which it draws when nothing else is shown in it. */
export function ownTerminal(root: AppNode, pane: string): string | null {
	const node = pathTo(root, pane)?.at(-1);
	return node?.kind === 'pane' ? node.terminal : null;
}

/**
 * The tab's extent along one way, and the cells each pane loses to its
 * padding and divider: a pane draws `share × extent − margin` cells. Fitted
 * to panes measured at different shares; with one share, no margin can be
 * told apart from the extent, so none is assumed.
 */
export function fitExtent(
	measured: ReadonlyArray<{share: number; cells: number}>,
): {extent: number; margin: number} {
	const count = measured.length;
	const meanShare = measured.reduce((sum, m) => sum + m.share, 0) / count;
	const meanCells = measured.reduce((sum, m) => sum + m.cells, 0) / count;
	const spread = measured.reduce(
		(sum, m) => sum + (m.share - meanShare) ** 2,
		0,
	);
	if (spread === 0) return {extent: meanCells / meanShare, margin: 0};
	const extent =
		measured.reduce(
			(sum, m) => sum + (m.share - meanShare) * (m.cells - meanCells),
			0,
		) / spread;
	return {extent, margin: extent * meanShare - meanCells};
}

/** Which way the split holding `pane` runs, or null when it sits in none. */
export function splitHolding(
	root: AppNode,
	pane: string,
): 'right' | 'down' | null {
	const path = pathTo(root, pane);
	const parent = path?.at(-2);
	return parent?.kind === 'split' ? parent.direction : null;
}

/**
 * The cells of a terminal the window draws. hc keeps a terminal no pane draws
 * at its headless size, so only a drawn one says how big its pane is.
 */
export async function terminalCells(
	address: string,
	core: Core,
): Promise<HerdrResult<Geometry>> {
	const got = await core.call<{cols?: unknown; rows?: unknown}>(
		'terminal.get',
		{terminal: address},
	);
	if (!got.ok) return got;
	const {cols, rows} = got.value;
	return typeof cols === 'number' && typeof rows === 'number'
		? succeeded({cols, rows})
		: failed(
				reportedFailure({
					source: 'core',
					call: 'terminal.get',
					code: null,
					message: `terminal ${address} has no size`,
				}),
			);
}
