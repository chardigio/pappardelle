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
// pane is split right twice, and each space's agent and companion are core
// terminals with no pane of their own (unlabelled, so the window does not
// adopt them into a tab behind the person's back) shown in those two panes.

import {createLogger} from '../logger.ts';
import {
	answerField,
	doCommand,
	herdrAppCli,
	listSpaces,
	type AppCli,
	type AppSpace,
} from './app.ts';
import {
	describeFailure,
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

const log = createLogger('herdr-app-layout');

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
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<AppLocation | null>> {
	if (!terminalId) return succeeded(null);
	const spaces = await listSpaces(cli);
	return spaces.ok
		? succeeded(findTerminalIn(spaces.value, terminalId))
		: spaces;
}

/** `locateResult`, with a window that could not be asked read as outside it. */
export async function locateInApp(
	terminalId: string | undefined = process.env['HC_TERMINAL_ID'],
	cli: AppCli = herdrAppCli,
): Promise<AppLocation | null> {
	const located = await locateResult(terminalId, cli);
	if (located.ok) return located.value;
	log.warn(
		`Could not ask the Herdr window: ${describeFailure(located.failure)}`,
	);
	return null;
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
	cli: AppCli = herdrAppCli,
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
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(
		await doCommand('terminal.show', {terminal: terminalId, pane: paneId}, cli),
	);
}

/** `showTerminalResult` as a boolean, with the failure logged. */
export async function showTerminalInPane(
	terminalId: string,
	paneId: string,
	cli: AppCli = herdrAppCli,
): Promise<boolean> {
	const shown = await showTerminalResult(terminalId, paneId, cli);
	if (!shown.ok) {
		log.warn(
			`Could not show ${terminalId} in pane ${paneId}: ${describeFailure(shown.failure)}`,
		);
	}

	return shown.ok;
}

/** Focus a pane, which is how the desktop backend puts the keyboard in it. */
export async function focusPaneResult(
	paneId: string,
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('pane.focus', {pane: paneId}, cli));
}

/** `focusPaneResult`, with the failure logged. */
export async function focusPaneInApp(
	paneId: string,
	cli: AppCli = herdrAppCli,
): Promise<void> {
	const focused = await focusPaneResult(paneId, cli);
	if (!focused.ok) {
		log.warn(
			`Could not focus pane ${paneId}: ${describeFailure(focused.failure)}`,
		);
	}
}

/**
 * Give a pane a share of its row. `layout.resize` takes a `weight`: the
 * panes of a row split its width in proportion to their weights, so the shape
 * holds at any window size.
 */
export async function sizePaneInApp(
	paneId: string,
	weight: number,
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(
		await doCommand('layout.resize', {id: paneId, weight}, cli),
	);
}

/**
 * The rail's three columns at 1/4 : 1/2 : 1/4, as weights 1 : 2 : 1.
 *
 * `pane.split` halves its source, so splitting twice leaves the widths at
 * {1/2, 1/4, 1/4} with the half at an edge, and swapping moves terminals
 * between those slots without moving the widths. `layout.resize` sets them.
 */
export function railColumnWidths(layout: {
	listPaneId: string;
	agentViewerPaneId: string;
	companionViewerPaneId: string;
}): Array<{paneId: string; weight: number}> {
	const widths = [{paneId: layout.listPaneId, weight: 1}];
	if (layout.agentViewerPaneId) {
		widths.push({paneId: layout.agentViewerPaneId, weight: 2});
	}

	if (layout.companionViewerPaneId) {
		widths.push({paneId: layout.companionViewerPaneId, weight: 1});
	}

	return widths;
}

/**
 * Size the rail's three columns at 1/4 : 1/2 : 1/4. Every column is tried; the
 * first failure is reported.
 *
 * Called when the layout is first built and again whenever a space is shown,
 * since showing one does not touch the widths and a person may have dragged
 * the dividers.
 */
export async function sizeRailColumnsResult(
	layout: {
		listPaneId: string;
		agentViewerPaneId: string;
		companionViewerPaneId: string;
	},
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<void>> {
	let first: HerdrResult<void> = succeeded(undefined);
	for (const {paneId, weight} of railColumnWidths(layout)) {
		const sized = await sizePaneInApp(paneId, weight, cli);
		if (first.ok && !sized.ok) first = sized;
	}

	return first;
}

/** `sizeRailColumnsResult`, with the failure logged. */
export async function sizeRailColumnsInApp(
	layout: {
		listPaneId: string;
		agentViewerPaneId: string;
		companionViewerPaneId: string;
	},
	cli: AppCli = herdrAppCli,
): Promise<void> {
	const sized = await sizeRailColumnsResult(layout, cli);
	if (!sized.ok) {
		log.warn(
			`Could not size the rail's columns: ${describeFailure(sized.failure)}`,
		);
	}
}

/** Close a pane the rail split off. */
export async function closePaneInApp(
	paneId: string,
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('pane.close', {pane: paneId}, cli));
}

/** Name the tab the panes live in, so the window's strip reads like the rail. */
export async function nameTab(
	tabId: string,
	name: string,
	cli: AppCli = herdrAppCli,
): Promise<HerdrResult<void>> {
	return acknowledged(await doCommand('tab.rename', {id: tabId, name}, cli));
}
