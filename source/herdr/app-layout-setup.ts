// Setting up the rail's pane layout in the Herdr desktop app.
//
// This is `setupPappardellLayout` in tmux.ts, expressed with the app's pane
// calls. The shape it builds is the same -- rail, agent viewer, companion
// viewer -- because the person should see what tmux shows them, not a rail in
// a tab of its own.
//
// The window has no ratio argument on `pane.split`, so the splits come out
// equal. Splitting the rail's pane right twice gives rail | agent | companion,
// and the person can drag the boundaries afterwards (the app's dividers are
// resizable). Nothing here reattaches: the viewers are panes, and showing a
// space in them is `terminal.show` (see attachDesktopSpace in attach.ts).
//
// The panes outlive this process, so a relaunch finds them here and reuses
// them instead of splitting again.

import {createLogger} from '../logger.ts';
import {startupTrace} from '../startup-trace.ts';
import type {PaneLayout} from '../types.ts';
import {herdrAppCli, type AppCli} from './app.ts';
import {
	closePaneInApp,
	findViewerPanes,
	focusPaneResult,
	locateResult,
	nameTab,
	sizeRailColumnsResult,
	splitPaneInApp,
} from './app-layout.ts';
import {coreClient} from './client.ts';
import {describeFailure, type HerdrResult} from './failure.ts';
import {
	labelTerminal,
	VIEWER_LABEL,
	VIEWER_ROLE_LABEL,
	type Core,
} from './terminals.ts';

const log = createLogger('herdr-app-layout');

export type DesktopLayoutDeps = {
	cli: AppCli;
	core: Core;
	/** `HC_TERMINAL_ID`: the rail's own terminal, which the viewers are labelled with. */
	terminalId: string | undefined;
};

type Viewer = {paneId: string; terminalId: string};

/** Split a pane and label the terminal as one of the rail's viewers. */
async function makeViewer(
	railPaneId: string,
	railTerminal: string,
	role: 'agent' | 'companion',
	deps: DesktopLayoutDeps,
): Promise<HerdrResult<Viewer>> {
	const viewer = await splitPaneInApp(railPaneId, 'right', deps.cli);
	if (!viewer.ok) return viewer;
	const labelled = await labelTerminal(
		viewer.value.terminalId,
		{[VIEWER_LABEL]: railTerminal, [VIEWER_ROLE_LABEL]: role},
		deps.core,
	);
	if (labelled.ok) return viewer;

	// Unlabelled, a relaunch cannot tell this pane from one the person made,
	// so it is closed rather than left to be adopted by guesswork.
	const closed = await closePaneInApp(viewer.value.paneId, deps.cli);
	if (!closed.ok) {
		log.warn(
			`Could not close the unlabelled ${role} viewer ${viewer.value.paneId}: ${describeFailure(closed.failure)}`,
		);
	}

	return labelled;
}

type Built =
	| {kind: 'built'; layout: PaneLayout}
	| {kind: 'failed'; reason: string};

async function buildDesktopLayout(deps: DesktopLayoutDeps): Promise<Built> {
	const located = await locateResult(deps.terminalId, deps.cli);
	if (!located.ok) {
		return {kind: 'failed', reason: describeFailure(located.failure)};
	}

	const location = located.value;
	// `locateResult` finds nothing without a terminal id, so one is set here.
	const railTerminal = deps.terminalId;
	if (!location || !railTerminal) {
		return {
			kind: 'failed',
			reason: 'this process is not a pane in the Herdr window',
		};
	}

	// A listing that could not be read says nothing about which viewers
	// exist, and splitting anyway would stack a second pair beside the first.
	const existing = await findViewerPanes(railTerminal, deps);
	if (!existing.ok) {
		return {
			kind: 'failed',
			reason: `could not find the rail's viewers: ${describeFailure(existing.failure)}`,
		};
	}

	// A relaunch finds the panes an earlier run labelled. An empty agent
	// entry means there are none yet, not that the tab is bare: a person's
	// own panes sit here too, and those are left alone.
	let {agent: agentViewerPaneId, companion: companionViewerPaneId} =
		existing.value;
	if (!agentViewerPaneId) {
		const agent = await makeViewer(
			location.paneId,
			railTerminal,
			'agent',
			deps,
		);
		if (!agent.ok) {
			return {
				kind: 'failed',
				reason: `could not make the agent viewer: ${describeFailure(agent.failure)}`,
			};
		}

		agentViewerPaneId = agent.value.paneId;
		const companion = await makeViewer(
			agent.value.paneId,
			railTerminal,
			'companion',
			deps,
		);
		if (companion.ok) {
			companionViewerPaneId = companion.value.paneId;
		} else {
			log.warn(
				`Could not make the companion viewer: ${describeFailure(companion.failure)}`,
			);
		}
	}

	const layout: PaneLayout = {
		listPaneId: location.paneId,
		agentViewerPaneId,
		companionViewerPaneId,
	};

	// The columns asked for: rail at a quarter, agent at half, companion at a
	// quarter. Splitting alone leaves the half at an edge, so the widths are
	// set here (see sizeRailColumnsResult).
	const sized = await sizeRailColumnsResult(layout, deps.cli);
	// The rail keeps the keyboard, as the tmux layout leaves it.
	const focused = await focusPaneResult(location.paneId, deps.cli);
	const named = await nameTab(location.tabId, 'pappardelle', deps.cli);
	for (const step of [sized, focused, named]) {
		if (!step.ok) log.warn(describeFailure(step.failure));
	}

	log.info(
		`Herdr window: rail ${location.paneId}, agent ${agentViewerPaneId}, companion ${companionViewerPaneId || '(none)'}, in space ${location.spaceId}, tab ${location.tabId}`,
	);
	return {kind: 'built', layout};
}

function defaultDesktopLayoutDeps(): DesktopLayoutDeps {
	return {
		cli: herdrAppCli,
		core: coreClient(),
		terminalId: process.env['HC_TERMINAL_ID'],
	};
}

/**
 * The rail's own pane plus the two viewer panes, in the shape the TUI expects.
 *
 * Returns null when this process is not inside the window, or the window or
 * core could not be asked, which is how the caller knows to keep another
 * backend.
 */
export async function setupDesktopLayout(
	deps: DesktopLayoutDeps = defaultDesktopLayoutDeps(),
): Promise<PaneLayout | null> {
	const done = startupTrace.current?.begin('layout-setup');
	const built = await buildDesktopLayout(deps);
	if (built.kind === 'failed') {
		log.error(`Failed to set up the Herdr window layout: ${built.reason}`);
		done?.('failed');
		return null;
	}

	done?.();
	return built.layout;
}
