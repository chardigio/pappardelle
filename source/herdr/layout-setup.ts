// Setting up the rail's pane layout under herdr.
//
// This is `setupPappardellLayout` in tmux.ts, expressed with herdr's pane
// calls. The shape it builds is identical -- rail, agent viewer, companion
// viewer, with the same width maths and the same narrow-screen fallback -- so
// the rest of the TUI sees the same three pane ids it always has.
//
// The viewers are panes that run `hc attach <terminal>`; under tmux they ran
// `tmux attach -t <session>`. Everything downstream (which pane shows which
// space) is a matter of retyping that command, exactly as `switch-client` used
// to retarget a nested tmux client.

import {createLogger} from '../logger.ts';
import {startupTrace} from '../startup-trace.ts';
import type {PaneLayout} from '../types.ts';
import {shellQuote} from '../shell-quote.ts';
import {calculateLayoutForSize, MIN_COMPANION_WIDTH} from '../layout-sizing.ts';
import {describeFailure, succeeded, type HerdrResult} from './failure.ts';
import {terminalName} from './terminals.ts';
import {
	closePane,
	currentHerdrWorkspace,
	focusPane,
	labelPane,
	paneGeometry,
	runInPaneResult,
	sendKeysToPane,
	splitPane,
	type HerdrPaneId,
} from './layout.ts';

/** hc's detach key for an attached viewer. */
export const DETACH_KEY = 'ctrl+backslash';

const log = createLogger('herdr-layout');

/** Label the rail's own pane, so a later run can find it again. */
const RAIL_LABEL = 'rail';
const AGENT_LABEL = 'agent';
const COMPANION_LABEL = 'companion';

/**
 * The command a viewer pane runs to show a space's terminal. It ends in a
 * login shell, the same way the tmux viewer does, so a detach leaves a usable
 * pane rather than a dead one.
 *
 * `hc attach` takes a terminal name or address, and hc's names are its own
 * (`agent-repo-sta-1-abc123`), so the space's session name is mapped the way
 * every other terminal lookup maps it.
 */
export function herdrViewerCommand(sessionName: string): string {
	return `hc attach ${shellQuote(terminalName(sessionName))} || exec "$SHELL" -l`;
}

/** The pane ids this function created, so a failed setup can undo them. */
type Created = {agent?: string; companion?: string};

/**
 * Split the rail's pane into the layout the screen has room for.
 *
 * Returns null when this process is not running under herdr, which is how the
 * caller knows to keep the tmux path.
 */
export async function setupHerdrLayout(
	spaceCount: number,
): Promise<PaneLayout | null> {
	const workspace = currentHerdrWorkspace();
	if (!workspace) {
		log.error('HERDR_PANE_ID environment variable not set');
		return null;
	}

	const done = startupTrace.current?.begin('layout-setup');
	const {paneId: listPaneId} = workspace;
	const created: Created = {};
	const split = await splitForLayout(listPaneId, spaceCount, created);
	if (!split.ok) {
		log.error(
			`Failed to set up pappardelle layout: ${describeFailure(split.failure)}`,
		);
		done?.('failed');
		// Leave the window as it was rather than half split.
		for (const paneId of [created.companion, created.agent]) {
			if (!paneId) continue;
			const closed = await closePane(paneId);
			if (!closed.ok) log.warn(describeFailure(closed.failure));
		}

		return null;
	}

	const focused = await focusPane(listPaneId);
	if (!focused.ok) log.warn(describeFailure(focused.failure));
	await labelPanes(listPaneId, created);

	done?.();
	log.info(
		`Set up pappardelle layout: list=${listPaneId}, agent=${created.agent}, companion=${created.companion ?? '(none)'}`,
	);

	return {
		listPaneId,
		agentViewerPaneId: created.agent!,
		companionViewerPaneId: created.companion ?? '',
	};
}

/** Split the rail's pane, recording each pane in `created` as it is made. */
async function splitForLayout(
	listPaneId: HerdrPaneId,
	spaceCount: number,
	created: Created,
): Promise<HerdrResult<void>> {
	const geometry = await paneGeometry(listPaneId);
	if (!geometry.ok) log.warn(describeFailure(geometry.failure));
	const measured = geometry.ok ? geometry.value : null;
	const totalWidth = measured?.cols ?? process.stdout.columns ?? 120;
	const totalHeight = measured?.rows ?? process.stdout.rows ?? 40;
	// Same maths as the tmux path: the space count decides the rail's
	// height, and the pinned main-worktree row is always drawn.
	const layout = calculateLayoutForSize(totalWidth, totalHeight, spaceCount);

	log.info(
		`Terminal size: ${totalWidth}x${totalHeight}, layout: ${layout.direction}`,
	);

	if (layout.direction === 'vertical') {
		// Rail on top, agent below, no companion.
		const agent = await splitPane(listPaneId, 'down', {
			ratio: share(layout.agentHeight ?? totalHeight / 2, totalHeight),
			cwd: process.cwd(),
		});
		if (!agent.ok) return agent;
		created.agent = agent.value;
		return succeeded(undefined);
	}

	const hasCompanion = (layout.companionWidth ?? 0) >= MIN_COMPANION_WIDTH;
	const agentWidth = layout.agentWidth ?? 40;
	const companionWidth = layout.companionWidth ?? 0;

	if (!hasCompanion) {
		log.info(
			`Not enough space for companion pane (need ${MIN_COMPANION_WIDTH}, have ${companionWidth})`,
		);
		const agent = await splitPane(listPaneId, 'right', {
			ratio: share(agentWidth + companionWidth, totalWidth),
			cwd: process.cwd(),
		});
		if (!agent.ok) return agent;
		created.agent = agent.value;
		return succeeded(undefined);
	}

	// First carve the agent + companion band off the rail, then split that
	// band so the companion takes the rightmost share.
	const bandWidth = agentWidth + companionWidth;
	const band = await splitPane(listPaneId, 'right', {
		ratio: share(bandWidth, totalWidth),
		cwd: process.cwd(),
	});
	if (!band.ok) return band;
	created.agent = band.value;
	const companion = await splitPane(band.value, 'right', {
		ratio: share(companionWidth, bandWidth),
		cwd: process.cwd(),
	});
	if (!companion.ok) return companion;
	created.companion = companion.value;
	return succeeded(undefined);
}

/**
 * A new pane's share of the space it is split from. herdr wants the fraction
 * the *target* keeps, which `splitPane` converts, so this stays in the terms
 * the layout maths speaks: cells out of the whole.
 */
function share(part: number, whole: number): number {
	if (whole <= 0) return 0.5;
	return part / whole;
}

/** Name the three panes so a reader can tell them apart in `herdr pane list`. */
async function labelPanes(listPaneId: string, created: Created): Promise<void> {
	const labels: Array<[string | undefined, string]> = [
		[listPaneId, RAIL_LABEL],
		[created.agent, AGENT_LABEL],
		[created.companion, COMPANION_LABEL],
	];
	for (const [paneId, label] of labels) {
		if (!paneId) continue;
		const labelled = await labelPane(paneId, label);
		if (!labelled.ok) log.warn(describeFailure(labelled.failure));
	}
}

/**
 * Show a space's agent and companion in the two viewer panes.
 *
 * Under tmux this was `switch-client` on the nested clients, which retargeted
 * an attached tmux client in place. An `hc attach` viewer has no equivalent
 * call, so it is detached (ctrl+backslash, hc's detach key) and the pane is
 * given the next `hc attach`. Typing the detach key into a pane that is already
 * at a shell prompt does nothing harmful, so the same sequence works before the
 * first attach and after any number of switches.
 */
export async function attachViewersResult(options: {
	layout: PaneLayout;
	agentTerminal: string;
	companionTerminal: string;
}): Promise<HerdrResult<void>> {
	const {layout, agentTerminal, companionTerminal} = options;

	const agent = await retargetViewer(layout.agentViewerPaneId, agentTerminal);
	if (!agent.ok || !layout.companionViewerPaneId || !companionTerminal) {
		return agent;
	}

	return retargetViewer(layout.companionViewerPaneId, companionTerminal);
}

/**
 * `attachViewersResult` for tmux.ts, whose caller counts a throw as a failed
 * attachment.
 */
export async function attachHerdrViewers(options: {
	layout: PaneLayout;
	agentTerminal: string;
	companionTerminal: string;
}): Promise<void> {
	const attached = await attachViewersResult(options);
	if (!attached.ok) throw new Error(describeFailure(attached.failure));
}

/** Detach whatever a viewer is showing, then attach it to `terminal`. */
async function retargetViewer(
	paneId: string,
	terminal: string,
): Promise<HerdrResult<void>> {
	// A viewer at a shell prompt has nothing to detach, so a failed detach
	// still leaves the pane ready for the attach.
	const detached = await sendKeysToPane(paneId, [DETACH_KEY]);
	if (!detached.ok) log.debug(describeFailure(detached.failure));
	return runInPaneResult(paneId, herdrViewerCommand(terminal));
}
