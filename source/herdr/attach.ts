// Showing a space in the viewers under the herdr and herdr-app backends.
import {
	ensuredRunning,
	resolveSpaceLaunch,
	type SpaceLaunch,
	type StoredLaunch,
} from '../agent-launch.ts';
import type {SpaceRef, StartPolicy} from '../backend-port.ts';
import {getRepoName} from '../config.ts';
import {readReportedConfig} from '../config-report.ts';
import {createLogger} from '../logger.ts';
import {sessionNamesFor} from '../space-identity.ts';
import type {TraceOutcome} from '../startup-trace.ts';
import {showTerminalInPane, sizeRailColumnsInApp} from './app-layout.ts';
import {attachHerdrViewers} from './layout-setup.ts';
import {
	ensureHerdrAgentSession,
	ensureHerdrCompanionSession,
} from './sessions.ts';
import {findTerminal} from './terminals.ts';

const log = createLogger('herdr-attach');

/** The tmux.ts module state an attach reads and the viewed space it records. */
export type AttachState = {
	spaceStartPolicies: (
		issueKey: string,
		launch: SpaceLaunch,
		worktreePath: string | undefined,
	) => {agent: StartPolicy; companion: StartPolicy};
	storedLaunch: (issueKey: string) => StoredLaunch;
	getWorktreePath: (issueKey: string) => string | null;
	spaceRef: (issueKey: string) => SpaceRef;
	setCurrentlyViewingSpace: (issueKey: string) => void;
	clearCurrentlyViewingSpace: () => void;
};

/**
 * Show a space under the herdr backend: make sure its two terminals exist,
 * then point the viewers at them.
 *
 * The tmux path below reasons about nested clients, ttys and copy-mode; an hc
 * viewer has none of that. Its pane simply runs `hc attach`, so the work here
 * is the session side plus retargeting the panes, which mirrors what
 * `switch-client` did.
 */
export async function attachHerdrSpace(
	viewers: {
		agentViewerPaneId: string;
		companionViewerPaneId: string;
		issueKey: string;
		mainWorktreePath: string | undefined;
		issueTitle: string | undefined;
		name: string;
	},
	options: {signal?: AbortSignal},
	traceDone: ((outcome?: TraceOutcome) => void) | undefined,
	{
		spaceStartPolicies,
		storedLaunch,
		getWorktreePath,
		spaceRef,
		setCurrentlyViewingSpace,
		clearCurrentlyViewingSpace,
	}: AttachState,
): Promise<boolean> {
	const {signal} = options;
	const {
		agentViewerPaneId,
		companionViewerPaneId,
		issueKey,
		mainWorktreePath,
		issueTitle,
		name,
	} = viewers;
	// The names herdr/sessions.ts gives the space's terminals.
	const sessions = sessionNamesFor(issueKey, getRepoName());

	try {
		signal?.throwIfAborted();

		const launch = resolveSpaceLaunch(
			issueKey,
			issueTitle,
			readReportedConfig(),
			storedLaunch(issueKey),
		);
		const worktreePath =
			mainWorktreePath ?? getWorktreePath(issueKey) ?? undefined;
		if (!worktreePath) {
			log.warn(`No worktree for ${issueKey}; leaving the viewers as they are`);
			traceDone?.('failed');
			return false;
		}

		const policies = spaceStartPolicies(issueKey, launch, worktreePath);
		const [agentReady, companionReady] = await Promise.all([
			ensureHerdrAgentSession(spaceRef(issueKey), policies.agent).then(
				ensuredRunning,
			),
			companionViewerPaneId
				? ensureHerdrCompanionSession(
						spaceRef(issueKey),
						policies.companion,
					).then(ensuredRunning)
				: Promise.resolve(false),
		]);
		signal?.throwIfAborted();

		if (!agentReady) {
			traceDone?.('failed');
			return false;
		}

		await attachHerdrViewers({
			layout: {
				listPaneId: process.env['HERDR_PANE_ID'] ?? '',
				agentViewerPaneId,
				companionViewerPaneId,
			},
			agentTerminal: sessions.agent,
			companionTerminal: companionReady ? sessions.companion : '',
		});

		setCurrentlyViewingSpace(issueKey);
		log.info(`Showing ${name} (agent: ${sessions.agent})`);
		traceDone?.();
		return true;
	} catch (error) {
		clearCurrentlyViewingSpace();
		if (!signal?.aborted) {
			log.error(
				`Failed to attach to space ${issueKey}`,
				error instanceof Error ? error : undefined,
			);
		}

		traceDone?.(signal?.aborted ? 'cancelled' : 'failed');
		return false;
	}
}

/**
 * Show a space under the Herdr desktop backend.
 *
 * The rail's tab holds all three panes (see app-layout-setup.ts), so showing a
 * space is `terminal.show`: the space's agent goes in the agent pane and its
 * companion in the companion pane, exactly as `tmux attach` would put them in
 * the viewer panes. The rail stays beside them the whole time.
 *
 * A shown terminal takes the keyboard and stays shown across switches, so this
 * needs no tab selection and no reattach.
 */
export async function attachDesktopSpace(
	viewers: {
		agentViewerPaneId: string;
		companionViewerPaneId: string;
		issueKey: string;
		mainWorktreePath: string | undefined;
		issueTitle: string | undefined;
		name: string;
		/** The rail's own pane, whose width the 1/4 : 1/2 : 1/4 layout sets. */
		listPaneId?: string;
	},
	options: {signal?: AbortSignal},
	traceDone: ((outcome?: TraceOutcome) => void) | undefined,
	{
		spaceStartPolicies,
		storedLaunch,
		getWorktreePath,
		spaceRef,
		setCurrentlyViewingSpace,
		clearCurrentlyViewingSpace,
	}: AttachState,
): Promise<boolean> {
	const {signal} = options;
	const {agentViewerPaneId, companionViewerPaneId, issueKey, mainWorktreePath} =
		viewers;
	const {issueTitle, name, listPaneId} = viewers;
	// The names herdr/sessions.ts gives the space's terminals.
	const sessions = sessionNamesFor(issueKey, getRepoName());

	try {
		signal?.throwIfAborted();

		const launch = resolveSpaceLaunch(
			issueKey,
			issueTitle,
			readReportedConfig(),
			storedLaunch(issueKey),
		);
		const worktreePath =
			mainWorktreePath ?? getWorktreePath(issueKey) ?? undefined;
		if (!worktreePath) {
			log.warn(`No worktree for ${issueKey}; leaving the window as it is`);
			traceDone?.('failed');
			return false;
		}

		if (!agentViewerPaneId) {
			log.warn(`No agent pane in the Herdr window for ${issueKey}`);
			traceDone?.('failed');
			return false;
		}

		// No `appTab`: these terminals are shown in the rail's panes, not
		// adopted into tabs of their own. A space's tab per workspace is what
		// left the rail stranded in a tab by itself.
		const policies = spaceStartPolicies(issueKey, launch, worktreePath);
		const [agentReady, companionReady] = await Promise.all([
			ensureHerdrAgentSession(spaceRef(issueKey), policies.agent).then(
				ensuredRunning,
			),
			ensureHerdrCompanionSession(spaceRef(issueKey), policies.companion).then(
				ensuredRunning,
			),
		]);
		signal?.throwIfAborted();

		if (!agentReady) {
			traceDone?.('failed');
			return false;
		}

		// These terminals are not in the window's listing: the listing only has
		// terminals the window has adopted, and adopting would put each space
		// in a tab of its own. `terminal.show` takes a core address directly,
		// so the space's terminals need no listing entry to be shown.
		const agentTerminal = await findTerminal(sessions.agent);
		if (!agentTerminal) {
			log.warn(
				`No terminal for ${sessions.agent}, so ${issueKey} is not shown`,
			);
			traceDone?.('failed');
			return false;
		}

		const agentShown = await showTerminalInPane(
			agentTerminal.address,
			agentViewerPaneId,
		);
		if (!agentShown) {
			traceDone?.('failed');
			return false;
		}

		// The companion is optional: a space with none, or a layout too narrow
		// for its pane, still shows its agent.
		if (companionViewerPaneId && companionReady) {
			const companionTerminal = await findTerminal(sessions.companion);
			if (companionTerminal) {
				await showTerminalInPane(
					companionTerminal.address,
					companionViewerPaneId,
				);
			}
		}

		// Showing a space does not touch the panes' widths, and a person may
		// have dragged them, so the three columns are put back to 1/4 : 1/2 :
		// 1/4 here rather than only when the layout is first built.
		await sizeRailColumnsInApp({
			listPaneId: listPaneId ?? '',
			agentViewerPaneId,
			companionViewerPaneId,
		});

		setCurrentlyViewingSpace(issueKey);
		log.info(
			`Showing ${name} (agent: ${agentTerminal.address} in pane ${agentViewerPaneId}, companion: ${companionReady ? sessions.companion : 'none'})`,
		);
		traceDone?.();
		return true;
	} catch (error) {
		clearCurrentlyViewingSpace();
		if (!signal?.aborted) {
			log.error(
				`Failed to show space ${issueKey}`,
				error instanceof Error ? error : undefined,
			);
		}

		traceDone?.(signal?.aborted ? 'cancelled' : 'failed');
		return false;
	}
}
