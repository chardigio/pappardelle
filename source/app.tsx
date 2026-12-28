import {recordSupervision} from './supervise-log.ts';
import {resultName, submitPrompt} from './agent-send.ts';
import {stripVTControlCharacters} from 'node:util';
import {flushSync, useKeyboard, useRenderer} from '@opentui/react';
import {quitOnCtrlC, quitOnSignals} from './render-tui.ts';
import {quitTui} from './tui-quit.ts';
import {showSpace} from './show-space.ts';
import type {KeyEvent} from '@opentui/core';
import {typedText} from './key-press.ts';
import {terminalColor, dimText} from './tui-style.ts';
import React, {useEffect, useState, useCallback, useRef, useMemo} from 'react';

import TextInput from './components/TextInput.tsx';
import PaneFrame, {RailDivider} from './components/PaneFrame.tsx';
import {openPR, openRepo} from './open-pr.ts';
import {WorkspaceCloseTasks} from './workspace-close.ts';
import {WorkspaceRefresh} from './workspace-refresh.ts';
import {PANE_FRAME_SIZE} from './pane-frame-options.ts';
import {PaneLayoutTask, syncTerminalDimensions} from './pane-layout-task.ts';
import {scriptsDir, cliFilePath} from './runtime.ts';
import {homedir} from 'node:os';
import path from 'node:path';

import SpaceListItem, {ROW_PADDING_CELLS} from './components/SpaceListItem.tsx';
import PromptDialog from './components/PromptDialog.tsx';
import ConfirmDialog from './components/ConfirmDialog.tsx';
import HelpOverlay from './components/HelpOverlay.tsx';
import ErrorDialog from './components/ErrorDialog.tsx';
import UpdateBanner from './components/UpdateBanner.tsx';
import TruncatedLine from './components/TruncatedLine.tsx';
import {workspaceTitleRuns} from './workspace-title.ts';
import {runUpdateScript, type UpdateInfo} from './update-check.ts';
import {installedLaunchCommand} from './tui-sessions.ts';
import {DEFAULT_REPO_STATE_ROOT, clearDeadRestartLock} from './tui-marker.ts';
import {
	resolveUpdateKeyAction,
	buildUpdateConfirmContent,
} from './update-action.ts';
import {
	isCloseSpaceKey,
	isFocusAgentKey,
	isRailInputBlocked,
} from './rail-input.ts';
import {
	createLogger,
	isErrorEntry,
	setStderrTerminalPassthrough,
	type LogEntry,
} from './logger.ts';

const log = createLogger('app');
const partnerLog = createLogger('partners');

const SCRIPTS_DIR = scriptsDir;

// Spawn errors carry a whole command line; the header only has room for the
// part that names what went wrong.
const IDE_ERROR_HEADER_CHARS = 40;

import type {IssueReads} from './tracker.ts';
import type {IssueTrackerProvider} from './providers/types.ts';
import {
	filterByLabels,
	filterByKeyPrefixes,
	getNewWatchlistIssues,
	sortIssuesByCreatedAt,
	watchlistSourceId,
} from './watchlist.ts';
import {WorkspaceStatuses} from './workspace-status.ts';
import {normalizeIssueIdentifier} from './issue-checker.ts';
import {resolveSpaceKey} from './issue-utils.ts';
import {openIssueForKey} from './open-issue.ts';
import {
	applyStateChoice,
	choiceLabel,
	type StateChoice,
} from './close-state-choice.ts';
import CloseSpaceDialog from './components/CloseSpaceDialog.tsx';
import {buildGlobalHelpRows} from './components/help-rows.ts';
import {openPopup, runCommandPopup, type PopupHandlers} from './popup/host.ts';
import {viewIssue} from './popup/issue-viewer.ts';
import type {CloseSpacePopupProps, PopupSpec} from './popup/spec.ts';
import {
	routeSession,
	isPendingSessionResolved,
	buildNewSessionArgs,
	buildOpenWorkspaceArgs,
	extractIssueKeyFromIdowOutput,
	idowSkippedAgentOverride,
	type PendingSession,
} from './session-routing.ts';
import {
	sousChefLaunch,
	SOUS_CHEF_NAME,
	getMainEmoji,
	getSousChefEmoji,
	getBeadsPrefixes,
	loadBeadsIssuePrefix,
	readBeadsIssuePrefix,
	getTeamPrefix,
	getSousChefKey,
	getStatusNotifications,
	getKeybindings,
	getResolvedWatchlists,
	getAutoRemoveWhenDone,
	getListLayout,
	getListPrimary,
	getRailGroups,
	isRailGroupedByStatus,
	expandTemplate,
	buildWorkspaceTemplateVars,
	getIdeCommand,
	DEFAULT_IDE_COMMAND,
	resolvePendingProfileEmoji,
	getCompanionSplits,
	type ConfigLoad,
	type KeybindingConfig,
	type PappardelleConfig,
	type ResolvedCompanionSplit,
	type ResolvedWatchlist,
} from './config.ts';
import {seedCompanionSplits} from './companion.ts';
import {useSpaceSelection} from './use-space-selection.ts';
import {
	buildRailRows,
	drawnRailRows,
	flatRailRows,
	searchRailRows,
	isAgentSpace,
	isSpaceRow,
	nextSelectableRow,
	isOneLineRow,
	railRowHeight,
	resolveCursorRow,
	railSectionOf,
	sectionJumpRow,
	splitAgentRows,
	type RailRow,
	type RailSection,
} from './rail-groups.ts';
import RailGroupHeader from './components/RailGroupHeader.tsx';
import {findSpacesToAutoRemove} from './auto-remove.ts';
import {readStations} from './space-parents-sqlite.ts';
import {childrenOf, type Stations} from './station.ts';
import {
	buildKillDoneConfirmContent,
	findDoneSpaces,
	formatKillDoneResult,
	KILL_DONE_EMPTY_MESSAGE,
} from './kill-done-spaces.ts';
import {buildSpawnEnv} from './spawn-env.ts';
import {
	buildConfigFixConfirmContent,
	buildConfigMigrationConfirmContent,
	confirmConfigMigrations,
	dismissResolvedDeprecationWarnings,
	type ConfigMigration,
	type ConfigMigrationPlan,
	runConfigFix,
} from './config-migration.ts';
import {
	closeRefusalNotice,
	closeWithChildren,
	type CloseRefusal,
} from './close-children.ts';
import {
	closeHooksDeps,
	deinitSkipped,
	runCloseHooks,
	shouldAttach,
} from './close-space.ts';
import {useTuiServices} from './tui-services.tsx';
import {
	configSnapshotAtom,
	stateColorsAtom,
	type ConfigSnapshot,
} from './config-repository.ts';
import {reloadOutcome} from './config-reload.ts';
import {PartnerReconciler} from './partner-reconcile.ts';
import type {AutomationEvent} from './automation-events.ts';
import {
	hasAutomations,
	keepAutomationsChild,
	type AutomationsChild,
} from './automations-process.ts';
import {useAtomValue} from 'jotai/react';
import {
	followConfigReports,
	reportConfigEvent,
	reportConfigLoad,
} from './config-report.ts';
import {StartupQueue, scheduleWorkspaceStart} from './startup-queue.ts';
import {
	commandFailedMessage,
	exitCode,
	neverStarted,
	ProcessError,
	runProcess,
	startDetached,
	succeeded,
} from './subprocess.ts';
import {
	decideOpen,
	idowOpenFlags,
	recordChildStart,
	runGit,
} from './open-space-command.ts';
import {describeOpenRefusal, describeOrdinaryOpen} from './supervise-format.ts';
import {LatestTask} from './latest-task.ts';
import {
	sendToSelectedAgent,
	type SendToClaudeResult,
} from './send-to-claude.ts';
import {
	getWorktreePath,
	lookUpWorktree,
	getMainWorktreeInfo,
	runningAgentProfile,
	spaceAgentName,
	storeLaunchedAgentProfiles,
} from './tmux.ts';
import type {
	LayoutSession,
	ShowRequest,
	TerminalBackend,
} from './backend-port.ts';
import {
	PARTNER_REMOVED,
	resolveSpaceLaunch,
	spaceStartPolicies,
	storedLaunchOf,
} from './agent-launch.ts';
import {agentFrameTitle} from './config-launch-flags.ts';
import {layoutInputs, type PlannedLayout} from './layout-plan.ts';
import {SelectedCompanionWidth} from './selected-companion-width.ts';
import {spaceStatusReports, type StatusReporter} from './status-report.ts';
import type {LayoutAck} from './companion-width.ts';
import {isWorktreeDirty} from './git-status.ts';
import {
	BOX_FRAME_ROWS,
	COLLAPSED_AGENT_ROWS,
	NATIVE_CHROME_ROWS,
	STATUS_ROWS,
	agentCountLabel,
	agentWindow,
	firstSpaceLines,
	optionalRowFits,
	railWindow,
	spaceCountLabel,
} from './list-view-sizing.ts';
import {
	compareSpaceNames,
	MAIN_WORKTREE_KEY,
	tearDownSpace,
} from './space-utils.ts';
import {
	findPartnerAgent,
	heldPartners,
	partnerAgentRows,
	recordPartnerIdentities,
} from './partner-agents.ts';
import {
	filterSpaces,
	highlightedIndex,
	searchKeyStep,
	type RailSearch,
} from './rail-search.ts';
import {qaSimulatorCleanup} from './qa-simulator.ts';
import {listOpenSpaces} from './space-registry.ts';
import type {StateDaos} from './state-daos.ts';
import {forgetClosedSpace, forgetConversation} from './space-cleanup.ts';
import {partnerStartTarget, type StartTarget} from './start-target.ts';
import {
	type RailStatusPatch,
	findSpaceTranscript,
	extractRecapFromJsonl,
	resolveSpaceAgentKind,
} from './space-state.ts';
import {useRailStatusPolling} from './use-rail-status-polling.ts';
import {resolveSpaceEmoji, resolveSpaceProfileName} from './space-emoji.ts';
import {
	HIGHLIGHT_ACTION_FLOAT_MAIN,
	HIGHLIGHT_ACTION_FOCUS_RAIL,
	HIGHLIGHT_ACTION_NEXT_FIRE,
	HIGHLIGHT_ACTION_NEXT_SPACE,
	HIGHLIGHT_ACTION_PREV_SPACE,
	findAdjacentSpaceKey,
	findNextFireSpaceKey,
	findSpaceIndexByIssueKey,
	highlightShellCommand,
	parseHighlightAction,
} from './highlight.ts';
import {skillRoots, skillSnapshot} from './skill-completion.ts';
import {startupTrace} from './startup-trace.ts';
import type {SpaceData} from './types.ts';

/** A reader whose first answer was already asked for. */
function firstFrom<T>(
	first: Promise<T> | undefined,
	read: () => Promise<T>,
): () => Promise<T> {
	let pending = first;
	return async () => {
		const value = pending;
		pending = undefined;
		return value ?? read();
	};
}

function claimIssueInBackground(issues: IssueReads, issueKey: string): void {
	void issues.claimIssue(issueKey).then(claimed => {
		if (claimed) log.info(`Claimed ${issueKey} — removed from ready work`);
	});
}

// The viewer switches spaces faster than key repeat, so a space counts as
// looked at only once the selection has stayed on it this long: holding j/k
// past an unread space leaves it unread.
const VIEW_SETTLE_MS = 400;
const CONFIG_RELOADED_MS = 2000;

/** A space the user asked to close, and its open children, which close with it. */
type CloseTarget = {space: SpaceData; children: SpaceData[]};

function closeSpaceProps(
	{space, children}: CloseTarget,
	tracker: IssueTrackerProvider,
): CloseSpacePopupProps {
	return {
		tracker,
		spaceName: space.name,
		currentIssue: space.trackerIssue ?? space.linearIssue ?? null,
		childSpaces: children.map(child => ({
			key: child.name,
			title: child.trackerIssue?.title ?? child.linearIssue?.title ?? null,
		})),
	};
}

// Props passed from cli.tsx with pane layout info
interface AppProps {
	daos: StateDaos;
	backend: TerminalBackend;
	/** Reads started before the renderer loaded, for the first list drawn. */
	initialWorkspaces?: {
		registry: Promise<string[]>;
		mainWorktree: ReturnType<typeof getMainWorktreeInfo>;
	};
	/** Whether the config the TUI started on is on a format it offers to rewrite. */
	startupMigrationPlan: ConfigMigrationPlan;
	firstRailPaint?: Promise<void>;
	onFirstRailPaint?: () => void;
	/** The rail's laid-out screen, or null when the rail runs standalone. */
	layout: LayoutSession | null;
	/** Panes were asked for and could not be laid out. */
	isStandalone: boolean;
	/** Absent until git has answered, which is after the first paint. */
	commitSha?: string;
	installedVersion: string | null;
	// True when running a dev/worktree build (no reachable release tag); renders
	// the help-overlay version with a `-dev` marker (STA-1494).
	isDevBuild?: boolean;
	updateCheckPromise?: Promise<UpdateInfo | null>;
	statusReporter: StatusReporter;
}

export default function App({
	daos,
	backend,
	initialWorkspaces,
	startupMigrationPlan: plan,
	firstRailPaint,
	onFirstRailPaint,
	layout,
	isStandalone,
	commitSha,
	installedVersion,
	isDevBuild,
	updateCheckPromise,
	statusReporter,
}: AppProps) {
	const services = useTuiServices();
	const {
		config: repository,
		settings,
		checkout,
		providers,
		issues,
		errors,
		popups,
	} = services;
	const {
		registry,
		claudeStatus,
		spaceState,
		highlight,
		agentSessions,
		companionWidths,
		companionRequests,
		tuiMarker,
		restoredSpaces,
	} = daos;
	const renderer = useRenderer();
	const {stdout} = process;

	const {repoName, mainRoot} = checkout;
	const savedProfileFor = React.useCallback(
		(input: string, config: PappardelleConfig | null) => {
			const key = resolveSpaceKey(
				input,
				getTeamPrefix(config),
				providers.tracker.name,
				config ? getBeadsPrefixes(config, readBeadsIssuePrefix(mainRoot)) : [],
			);
			return key ? spaceState.read(key)?.profile : undefined;
		},
		[spaceState],
	);

	// The last config that loaded: an invalid edit leaves the rail as it was.
	const {config: configMemo} = useAtomValue(configSnapshotAtom);
	const railGrouped = isRailGroupedByStatus(configMemo);
	const railGroups = useMemo(() => getRailGroups(configMemo), [configMemo]);
	const drawRail = useCallback(
		(displaySpaces: readonly SpaceData[]) =>
			drawnRailRows({displaySpaces, grouped: railGrouped, groups: railGroups}),
		[railGrouped, railGroups],
	);
	const {
		spaces,
		setSpaces,
		selectedIndex,
		selectSpace,
		selectWhenListed,
		current: currentSelection,
		unread,
		setViewed,
		setTerminalFocused,
	} = useSpaceSelection(drawRail);
	const selectedSpaceNow = useCallback(() => {
		const {spaces, selectedIndex} = currentSelection();
		return spaces[selectedIndex];
	}, [currentSelection]);
	const spacesRef = useRef(spaces);
	spacesRef.current = spaces;
	const statusKeysRef = useRef(new Set<string>());
	const workspaceStatuses = useMemo(
		() => new WorkspaceStatuses(repoName, backend.runtime, claudeStatus),
		[repoName, backend, claudeStatus],
	);
	statusKeysRef.current = useMemo(
		() => new Set(spaces.map(space => space.statusKey ?? space.name)),
		[spaces],
	);
	const [loading, setLoading] = useState(true);
	const [backgroundReady, setBackgroundReady] = useState(!firstRailPaint);
	useEffect(() => {
		if (firstRailPaint)
			void firstRailPaint.then(() => setBackgroundReady(true));
	}, [firstRailPaint]);
	// The config the new-space dialog was opened with; null while it is closed.
	const [promptDialogConfig, setPromptDialogConfig] =
		useState<ConfigSnapshot | null>(null);
	const showPromptDialog = promptDialogConfig !== null;
	// Snapshotted at keypress like killDoneTargets below, so the 10s poll can't
	// move the selection onto a different space while the confirm is open.
	const [deleteTarget, setDeleteTarget] = useState<CloseTarget | null>(null);
	// The batch of done/canceled spaces the `K` shortcut is asking about
	// (STA-2111). Null means the dialog is closed. The list is snapshotted at
	// keypress time rather than recomputed on render, because the 10s
	// loadSpaces poll can land while the dialog is open — the user must close
	// exactly the set the user was shown a count for.
	const [killDoneTargets, setKillDoneTargets] = useState<SpaceData[] | null>(
		null,
	);
	const [showHelp, setShowHelp] = useState(false);
	const [showErrorDialog, setShowErrorDialog] = useState(false);
	const [configMigrations, setConfigMigrations] = useState<
		ConfigMigration[] | null
	>(null);
	const [pendingSession, setPendingSession] = useState<PendingSession | null>(
		null,
	);
	const [headerMessage, setHeaderMessage] = useState('');
	const headerGeneration = useRef(0);
	const [recentErrors, setRecentErrors] = useState<LogEntry[]>([]);
	const errorCount = recentErrors.filter(entry => isErrorEntry(entry)).length;
	const noticeCount = recentErrors.length - errorCount;
	const [runningCommand, setRunningCommand] = useState<string | null>(null);
	// A keybinding's command from its key press until it runs, while it reads
	// the config.
	const commandStarting = useRef<string | null>(null);
	const [search, setSearch] = useState<RailSearch | null>(null);
	const isSearching = search !== null;
	// Read by the highlight watch, which outlives the render it began in.
	const isSearchingRef = useRef(isSearching);
	isSearchingRef.current = isSearching;
	const displaySpacesRef = useRef<SpaceData[]>([]);
	const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
	// Whether the "Update Pappardelle?" confirm dialog is open. Reached via the
	// always-available U key (STA-1548) — the banner's U routes here too, so the
	// installer only ever runs after an explicit confirm.
	const [showUpdateConfirm, setShowUpdateConfirm] = useState(false);
	// Measured footprint of the update banner (outer Box height + its
	// marginBottom). Reported by UpdateBanner via onMeasure — the content
	// wraps at narrow pane widths so a fixed constant is wrong. Stays at 0
	// when the banner is hidden.
	const [bannerHeight, setBannerHeight] = useState(0);
	const headerTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			headerGeneration.current++;
			if (headerTimeoutRef.current) clearTimeout(headerTimeoutRef.current);
		},
		[],
	);

	// Resolve the update check in the background. Never throws — cli.tsx
	// installs a .catch() that swallows to null.
	useEffect(() => {
		if (!updateCheckPromise) return;
		let cancelled = false;
		updateCheckPromise.then(info => {
			if (!cancelled && info) {
				setUpdateInfo(info);
				log.info(
					`Update available: ${info.installedVersion} → ${info.latestVersion}`,
				);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [updateCheckPromise]);

	const showHeaderMessage = useCallback((msg: string) => {
		if (headerTimeoutRef.current) clearTimeout(headerTimeoutRef.current);
		// Messages often quote script output, whose color codes OpenTUI would
		// print as literal text.
		setHeaderMessage(stripVTControlCharacters(msg));
		return ++headerGeneration.current;
	}, []);

	const setHeaderWithTimeout = useCallback(
		(msg: string, ms: number) => {
			showHeaderMessage(msg);
			headerTimeoutRef.current = setTimeout(() => showHeaderMessage(''), ms);
		},
		[showHeaderMessage],
	);

	// Identifies the most recent `d` launch so a slow editor's failure can't
	// overwrite the header of whatever the user did after it.
	const ideLaunchCounter = useRef(0);
	const openPRRequest = useRef(0);

	useEffect(() => followConfigReports(repository), [repository]);
	/** The config now, with the rail saying again whether it is invalid. */
	const reportedConfigLoad = useCallback(() => {
		const {load} = repository.current();
		reportConfigLoad(load);
		return load;
	}, [repository]);

	// A config that reads as missing for a moment, or invalid from the start,
	// says nothing about which partners exist, so they keep the last one.
	const partnerConfig = useRef(configMemo);
	if (configMemo) partnerConfig.current = configMemo;
	useEffect(() => {
		let previous = repository.current();
		return repository.observe(next => {
			const outcome = reloadOutcome(previous, next);
			previous = next;
			if (outcome.kind !== 'changed') return;
			// Before the new widths relayout the panes.
			if (outcome.paneWidthsChanged) backend.layout.dropDraggedWidths();
			setHeaderWithTimeout('Config reloaded', CONFIG_RELOADED_MS);
		});
	}, [repository, backend.layout, setHeaderWithTimeout]);

	const [stackedLayout, setStackedLayout] = useState(false);
	const railNow = useCallback(() => {
		const {spaces, selectedIndex} = currentSelection();
		const rows = drawnRailRows({
			displaySpaces: [
				...spaces,
				...displaySpacesRef.current.filter(space => space.isPending),
			],
			grouped: railGrouped,
			groups: railGroups,
			headers: !stackedLayout,
		});
		return {rows, cursor: resolveCursorRow(rows, spaces[selectedIndex])};
	}, [railGrouped, railGroups, stackedLayout, currentSelection]);
	/** The same for a search, which draws no groups. */
	const flatRailNow = useCallback(() => {
		const {spaces, selectedIndex} = currentSelection();
		const rows = flatRailRows(spaces);
		return {rows, cursor: resolveCursorRow(rows, spaces[selectedIndex])};
	}, [currentSelection]);
	const mainLabel = sousChefLaunch(configMemo) ? SOUS_CHEF_NAME : undefined;
	/** What the rail shows in place of a space's key, if anything. */
	const railLabel = useCallback(
		(space: SpaceData) => (space.isMainWorktree ? mainLabel : undefined),
		[mainLabel],
	);

	const stateColors = useAtomValue(stateColorsAtom);
	const trackerStateColor = useCallback(
		(stateName: string) => providers.tracker.getWorkflowStateColor(stateName),
		[providers],
	);

	// Load custom keybindings from config (once at startup)
	const keybindings = React.useMemo<KeybindingConfig[]>(() => {
		if (!configMemo) return [];
		const kb = getKeybindings(configMemo);
		log.info(`Loaded ${kb.length} custom keybindings`);
		return kb;
	}, [configMemo]);

	// Load issue watchlists (once at startup): the top-level issue_watchlist plus
	// each profile's own issue_watchlist, all polled additively.
	const watchlists = React.useMemo<ResolvedWatchlist[]>(() => {
		if (!configMemo) return [];
		const resolved = getResolvedWatchlists(configMemo);
		if (resolved.length === 0) {
			log.debug('No issue_watchlist configured — watchlist polling disabled');
		} else {
			for (const {profileName, watchlist: wl} of resolved) {
				const source = profileName ? `profile "${profileName}"` : 'top-level';
				const assigneeInfo = wl.assignee ? `assignee=${wl.assignee}, ` : '';
				const labelInfo = wl.labels?.length
					? `, labels=[${wl.labels.join(', ')}]`
					: '';
				const prefixInfo = wl.key_prefixes?.length
					? `, key_prefixes=[${wl.key_prefixes.join(', ')}]`
					: '';
				const maxInfo =
					wl.max_workspaces === undefined ? '' : `, max=${wl.max_workspaces}`;
				log.info(
					`Issue watchlist (${source}): ${assigneeInfo}statuses=[${wl.statuses.join(', ')}]${labelInfo}${prefixInfo}${maxInfo}`,
				);
			}
		}

		return resolved;
	}, [configMemo]);

	// Build a lookup map: key char → keybinding config
	const keybindingMap = React.useMemo(() => {
		const map = new Map<string, KeybindingConfig>();
		for (const kb of keybindings) {
			map.set(kb.key, kb);
		}
		return map;
	}, [keybindings]);

	// Run the installer to update to the latest release, then restart. Invoked from
	// the update confirm dialog's onConfirm (STA-1548) — both the banner's U and
	// the always-available U funnel through that dialog.
	//
	// Order matters: if we kill the outer tmux session first, tmux SIGHUPs
	// pappardelle (its root command) before spawnSync can even fork bash, so the
	// installer never runs and the user just sees the TUI quit (STA-873).
	// Instead: release the alt screen + mouse tracking so the installer's stdout
	// is visible in the list pane, run it to completion with inherited stdio, and
	// only then tear down the outer session.
	const handleUpdateConfirmed = useCallback(async () => {
		log.info('Update keybinding triggered — running install.sh');
		// Leaving the alt screen: restore stderr→terminal forwarding (suppressed
		// while the TUI owned the screen, STA-1496) so the installer's diagnostics
		// are visible.
		setStderrTerminalPassthrough(true);
		await renderer.suspend();
		runUpdateScript({waitOnFailure: true});
		// Reruns the TUI through the shim the installer just rewrote (which
		// still points at the old build after a failed install).
		const relaunched = await layout?.relaunch(
			await installedLaunchCommand({
				execPath: process.execPath,
				cliPath: cliFilePath(),
				home: homedir(),
			}),
		);
		if (relaunched?.kind === 'closed')
			console.log('Run pappardelle to start the updated rail.');
		else if (
			relaunched?.kind === 'failed' ||
			relaunched?.kind === 'unavailable'
		)
			console.error(
				`Could not close the layout: ${relaunched.reason}. Run pappardelle to start the updated rail.`,
			);
		renderer.destroy();
	}, [layout, renderer]);

	// Tells `pappardelle restart` which build came up in this pane, so it waits
	// for the commit: restart prints the first marker it reads.
	useEffect(() => {
		if (!layout || !backgroundReady || commitSha === undefined) return;
		void clearDeadRestartLock(DEFAULT_REPO_STATE_ROOT, repoName)
			.then(async () =>
				tuiMarker.write({
					pid: process.pid,
					cliPath: cliFilePath(),
					sha: commitSha,
					paneId: layout.railRef,
					startedAt: Date.now(),
					backendEnv: backend.runtime.detachedEnv(),
				}),
			)
			.catch((error: unknown) => {
				log.warn(
					'Failed to write the TUI ready marker',
					error instanceof Error ? error : undefined,
				);
			});
	}, [layout, repoName, commitSha, backgroundReady, tuiMarker, backend]);

	// Track if panes have been initialized
	const panesInitialized = useRef(false);

	// STA-1553: spaces whose teardown is in flight. The selection-change effect
	// must not reattach to (and thereby respawn the just-killed sessions of) a
	// space being closed. Cleared once the space leaves the list (effect below).
	const closingSpacesRef = useRef(new Set<string>());
	const closeTasks = useRef(new WorkspaceCloseTasks());
	const workspaceRefresh = useRef<WorkspaceRefresh | null>(null);

	const nativeBorders = Boolean(backend.layout.nativeBorders);
	const [paneDimensions, setPaneDimensions] = useState({
		rows: stdout?.rows ?? 40,
		cols: stdout?.columns ?? 80,
	});
	const termDimensions = {
		cols: Math.max(
			1,
			paneDimensions.cols - (nativeBorders ? 0 : PANE_FRAME_SIZE),
		),
	};
	const [isRailFocused, setIsRailFocused] = useState(true);
	useEffect(() => {
		const focus = () => {
			setIsRailFocused(true);
		};

		const blur = () => {
			setIsRailFocused(false);
		};

		renderer.on('focus', focus);
		renderer.on('blur', blur);
		return () => {
			renderer.off('focus', focus);
			renderer.off('blur', blur);
		};
	}, [renderer]);

	const railDialogState = {
		showPromptDialog,
		showDeleteConfirm: deleteTarget !== null,
		killDoneTargets,
		showUpdateConfirm,
		showHelp,
		showErrorDialog,
		showConfigMigration: configMigrations !== null,
	};
	const railInputBlocked = isRailInputBlocked(railDialogState);

	const loadSpaces = useCallback(async () => {
		await workspaceRefresh.current?.refresh();
	}, []);

	/** Closes the spaces that may close now that their issue is done. */
	const removeDoneSpaces = useRef(() => {});
	/** Runs the partner reconciler again when its last run left something to do. */
	const retryPartners = useRef(() => {});
	const partnerReconciler = useRef<PartnerReconciler | null>(null);
	const earlyWorkspaces = useRef(initialWorkspaces);
	useEffect(() => {
		const early = earlyWorkspaces.current;
		earlyWorkspaces.current = undefined;
		const refresh = new WorkspaceRefresh({
			detailReady: firstRailPaint,
			readRegistry: firstFrom(early?.registry, async () => {
				await registry
					.settle({
						closing: closeTasks.current,
						liveSpaces: async () => backend.runtime.liveSpaces(repoName),
					})
					.catch((error: unknown) => {
						log.warn(
							'Could not settle unfinished spaces',
							error instanceof Error ? error : undefined,
						);
					});
				return registry.openSpaces();
			}),
			readStations: () => readStations(daos),
			statusReader: () => workspaceStatuses.reader(),
			async readWorktreePath(key) {
				const found = await lookUpWorktree(daos.spaceIdentities, key);
				// The refresh keeps the path it had for a worktree it can't read.
				if (found.kind === 'unreadable') throw found.error;
				return found.kind === 'found' ? found.path : null;
			},
			readMainWorktree: firstFrom(early?.mainWorktree, getMainWorktreeInfo),
			readDirty: isWorktreeDirty,
			statusKey: async key => claudeStatus.readableKey(repoName, key),
			readPartnerAgents() {
				const read = readStations(daos);
				const config = partnerConfig.current;
				return partnerAgentRows(
					config,
					mainRoot,
					config && read.kind === 'stations'
						? heldPartners(config, read.stations)
						: [],
				);
			},
			getCachedIssue: key => providers.tracker.getIssueCached(key),
			forgetIssue(key) {
				providers.tracker.forgetIssue(key);
			},
			fetchIssues: async keys => issues.getIssues(keys),
			async readEmoji(issueKey, cachedIssue) {
				return resolveSpaceEmoji({
					config: configMemo,
					spaceState,
					issueKey,
					cachedIssue,
				});
			},
			readMainEmoji: () => getMainEmoji(configMemo),
			setSpaces,
			onLoaded: () => setLoading(false),
			onError: err =>
				log.error(
					'Failed to refresh workspaces',
					err instanceof Error ? err : undefined,
				),
		});
		workspaceRefresh.current = refresh;
		void refresh.refresh();
		const interval = setInterval(() => {
			// A child whose start failed never had a row, so its parent may close
			// though no row changed.
			void refresh.refresh().then(() => {
				removeDoneSpaces.current();
				retryPartners.current();
			});
		}, 10_000);
		return () => {
			clearInterval(interval);
			refresh.stop();
			workspaceRefresh.current = null;
		};
	}, [configMemo, repoName, setSpaces, workspaceStatuses, firstRailPaint]);

	// A space opened, closed or moved to another station by another process,
	// such as `pappardelle <prompt>` or `pappardelle reparent`, shows without
	// waiting for the next refresh.
	useEffect(() => {
		const refresh = () => {
			void workspaceRefresh.current?.refresh();
		};

		const stopRegistry = registry.watch(refresh);
		const stopParents = daos.spaceParents.watch(refresh);
		return () => {
			stopRegistry();
			stopParents();
		};
	}, [registry, daos]);

	// Warm the skill list once the rail has painted, so the first new-session
	// prompt can offer completions without waiting on a scan of its own.
	useEffect(() => {
		if (loading || !backgroundReady) return;
		void skillSnapshot.refresh(skillRoots(checkout.repoRoot));
	}, [loading, backgroundReady, checkout]);

	useEffect(
		() =>
			workspaceStatuses.watch(
				updates => workspaceRefresh.current?.applyStatusUpdates(updates),
				workspaceName => statusKeysRef.current.has(workspaceName),
			),
		[workspaceStatuses],
	);

	// Watch for cross-terminal highlight requests (pappardelle highlight STA-XXX)
	const focusSpaceAgentRef = useRef((_issueKey: string) => {});
	useEffect(() => {
		const unwatch = highlight.watch(request => {
			highlight.clear().catch((error: unknown) => {
				log.warn(
					'Could not clear the highlight request',
					error instanceof Error ? error : undefined,
				);
			});
			const action = parseHighlightAction(request);
			switch (action.kind) {
				case 'float-main': {
					if (dialogOpenRef.current) return;
					void layout
						?.toggleFloatingSpace?.({
							repo: repoName,
							key: MAIN_WORKTREE_KEY,
						})
						.then(outcome => {
							if (outcome.kind === 'failed') {
								log.warn(
									`Could not toggle floating sous-chef: ${outcome.reason}`,
								);
							}
						});
					return;
				}

				case 'focus-rail': {
					if (dialogOpenRef.current) return;
					void layout?.focus('rail').then(outcome => {
						if (outcome.kind === 'failed') {
							log.warn(`Could not focus rail: ${outcome.reason}`);
						}
					});
					return;
				}

				case 'next-fire':
				case 'next-space':
				case 'prev-space': {
					if (dialogOpenRef.current) return;
					const {rows, cursor} = isSearchingRef.current
						? flatRailNow()
						: railNow();
					const targetKey =
						action.kind === 'next-fire'
							? findNextFireSpaceKey(rows, cursor)
							: findAdjacentSpaceKey(
									rows,
									cursor,
									action.kind === 'next-space' ? 1 : -1,
								);
					if (targetKey) focusSpaceAgentRef.current(targetKey);
					return;
				}

				case 'space': {
					switch (action.mode) {
						case 'focus': {
							focusSpaceAgentRef.current(action.issueKey);
							break;
						}

						case 'select-when-listed': {
							void selectWhenListed(action.issueKey, loadSpaces);
							break;
						}

						case 'select': {
							// Not a key, so nothing else commits it before the rail's next key.
							flushSync(() => {
								selectSpace(action.issueKey);
							});
						}
					}
				}
			}
		});

		return unwatch;
	}, [
		highlight,
		selectSpace,
		selectWhenListed,
		loadSpaces,
		layout,
		repoName,
		railNow,
		flatRailNow,
	]);

	// Subscribe to error count for header badge
	useEffect(() => {
		const unsubscribe = errors.subscribe(setRecentErrors);
		return unsubscribe;
	}, [errors]);

	// Auto-clear pending session when the new space appears in the list
	useEffect(() => {
		if (!pendingSession) return;
		const spaceNames = spaces.map(s => s.name);
		if (isPendingSessionResolved(pendingSession, spaceNames)) {
			setPendingSession(null);
		}
	}, [spaces, pendingSession]);

	const simulators = useMemo(() => qaSimulatorCleanup(registry), [registry]);
	const startupQueue = useMemo(() => new StartupQueue(2), []);
	const attachmentTask = useMemo(() => new LatestTask(), []);
	const viewSettleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const sendTask = useMemo(() => new LatestTask(), []);
	const [attachmentRevision, setAttachmentRevision] = useState(0);
	useEffect(
		() => () => {
			startupQueue.stop();
			attachmentTask.cancel();
		},
		[startupQueue, attachmentTask],
	);

	// The space whose programs the viewers last showed, which a send may
	// type into without waiting.
	const shownSpaceRef = useRef<string | null>(null);
	// The space the agent viewer is on: its agent, or why it is not shown.
	const agentViewerSpaceRef = useRef<string | null>(null);
	const showsQueued = useRef(0);

	useEffect(() => {
		if (!layout) return;
		const key = getSousChefKey(configMemo);
		const {dbPath} = daos;
		if (layout.bindGlobalKeys) {
			void layout.bindGlobalKeys(
				[
					{
						id: 'sous_chef',
						key,
						command: highlightShellCommand(repoName, dbPath, {
							issueKey: MAIN_WORKTREE_KEY,
							mode: 'focus',
						}),
					},
					{
						id: 'float_sous_chef',
						key: 'M-S',
						command: highlightShellCommand(repoName, dbPath, {
							issueKey: HIGHLIGHT_ACTION_FLOAT_MAIN,
							mode: 'focus',
						}),
					},
					{
						id: 'next_fire',
						key: 'M-f',
						command: highlightShellCommand(repoName, dbPath, {
							issueKey: HIGHLIGHT_ACTION_NEXT_FIRE,
							mode: 'focus',
						}),
					},
					{
						id: 'focus_rail',
						key: 'M-r',
						command: highlightShellCommand(repoName, dbPath, {
							issueKey: HIGHLIGHT_ACTION_FOCUS_RAIL,
							mode: 'focus',
						}),
					},
					{
						id: 'next_space',
						key: 'M-j',
						command: highlightShellCommand(repoName, dbPath, {
							issueKey: HIGHLIGHT_ACTION_NEXT_SPACE,
							mode: 'focus',
						}),
					},
					{
						id: 'prev_space',
						key: 'M-k',
						command: highlightShellCommand(repoName, dbPath, {
							issueKey: HIGHLIGHT_ACTION_PREV_SPACE,
							mode: 'focus',
						}),
					},
				],
				{sousChefEmoji: getSousChefEmoji(configMemo)},
			);
			return;
		}

		void layout.bindSousChefKey(
			key,
			highlightShellCommand(repoName, dbPath, {
				issueKey: MAIN_WORKTREE_KEY,
				mode: 'focus',
			}),
		);
	}, [layout, configMemo, repoName, daos]);

	// Not undone on unmount: quitting unmounts App, and a signal arriving during
	// that teardown must still find a listener.
	useEffect(() => {
		const quit = () => {
			void quitTui(renderer, {layout, popups, statusReporter});
		};

		quitOnCtrlC(renderer, quit);
		quitOnSignals(quit);
	}, [renderer, layout, statusReporter, popups]);

	const dialogRequest = useRef({zoomed: railInputBlocked, revision: 0});
	if (dialogRequest.current.zoomed !== railInputBlocked) {
		dialogRequest.current = {
			zoomed: railInputBlocked,
			revision: dialogRequest.current.revision + 1,
		};
	}
	const [settledRevision, setSettledRevision] = useState<number | null>(null);
	const isZooming = Boolean(
		layout && settledRevision !== dialogRequest.current.revision,
	);
	useEffect(() => {
		if (loading || isZooming || backgroundReady || !onFirstRailPaint) return;
		let fired = false;
		let timer: ReturnType<typeof setTimeout>;
		const afterFrame = () => {
			if (fired) return;
			fired = true;
			timer = setTimeout(onFirstRailPaint, 0);
		};
		renderer.addPostProcessFn(afterFrame);
		renderer.requestRender();
		return () => {
			renderer.removePostProcessFn(afterFrame);
			clearTimeout(timer);
		};
	}, [loading, isZooming, backgroundReady, onFirstRailPaint, renderer]);
	const syncingTerminalSize = useRef(false);
	const stackedLayoutRef = useRef(false);
	// Whether the most recent pane layout went through, for the ack a
	// `companion width` request waits on.
	const layoutSucceeded = useRef(true);
	// The plan of the most recent pane layout that went through.
	const laidOut = useRef<PlannedLayout | null>(null);
	const companionColumns = useRef<number | null>(null);
	const spaceWidth = useRef(new SelectedCompanionWidth());
	const paneInputs = useRef(() => layoutInputs(null, 0));
	paneInputs.current = () =>
		layoutInputs(
			configMemo,
			listOpenSpaces(registry).length,
			spaceWidth.current.width,
		);
	const layoutTasks = useMemo(
		() =>
			new PaneLayoutTask({
				queue: attachmentTask,
				async apply(zoomed) {
					if (!layout)
						return {rows: stdout?.rows ?? 40, cols: stdout?.columns ?? 80};
					const reconciled = await layout.reconcile(
						zoomed,
						paneInputs.current(),
					);
					if (reconciled.kind !== 'reconciled')
						throw new Error(reconciled.reason);
					const {plan} = reconciled;
					stackedLayoutRef.current = plan.stacked;
					companionColumns.current = reconciled.companionColumns;
					if (!zoomed) laidOut.current = plan;
					if (reconciled.rebuilt) {
						panesInitialized.current = false;
						shownSpaceRef.current = null;
						setAttachmentRevision(revision => revision + 1);
					}

					return reconciled.dimensions;
				},
				onReady(_zoomed, dimensions, revision) {
					layoutSucceeded.current = true;
					syncingTerminalSize.current = true;
					try {
						if (stdout) syncTerminalDimensions(stdout, dimensions);
						renderer.resize(dimensions.cols, dimensions.rows);
					} finally {
						syncingTerminalSize.current = false;
					}
					setPaneDimensions(dimensions);
					setStackedLayout(stackedLayoutRef.current);
					setSettledRevision(revision);
				},
				onError(error, revision) {
					layoutSucceeded.current = false;
					log.error(
						'Failed to update pane layout',
						error instanceof Error ? error : undefined,
					);
					// Settle anyway: while unsettled, the list and any open dialog
					// render nothing and the dialog cannot take keys.
					setSettledRevision(revision);
				},
			}),
		[attachmentTask, stdout, renderer, layout, configMemo, registry],
	);
	const dialogOpenRef = useRef(railInputBlocked);
	dialogOpenRef.current = railInputBlocked;
	useEffect(() => {
		if (layout) {
			const done = startupTrace.current?.begin('layout-request', {
				cause: 'state',
				loading,
				spaces: spaces.length,
				zoomed: railInputBlocked,
				revision: dialogRequest.current.revision,
			});
			void layoutTasks
				.request(railInputBlocked, dialogRequest.current.revision)
				.finally(() => done?.());
		}
	}, [layout, layoutTasks, railInputBlocked, loading, spaces.length]);
	useEffect(() => () => layoutTasks.stop(), [layoutTasks]);
	useEffect(() => {
		if (!stdout) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const requestLayout = () => {
			if (!layout) return;
			const done = startupTrace.current?.begin('layout-request', {
				cause: 'resize',
				zoomed: dialogOpenRef.current,
				revision: dialogRequest.current.revision,
				cols: stdout.columns,
				rows: stdout.rows,
			});
			void layoutTasks
				.request(dialogOpenRef.current, dialogRequest.current.revision, () => ({
					cols: stdout.columns ?? 80,
					rows: stdout.rows ?? 40,
				}))
				.finally(() => done?.());
		};

		// A single resize, such as a tiling window manager making room for a
		// window, is laid out at once. The window can change again while that
		// layout runs without this pane's size changing, so no further event
		// arrives; laying out once more after a pause covers that and a drag.
		const handleResize = () => {
			setPaneDimensions({rows: stdout.rows ?? 40, cols: stdout.columns ?? 80});
			if (syncingTerminalSize.current) return;
			if (timer === undefined) requestLayout();
			clearTimeout(timer);
			timer = setTimeout(() => {
				timer = undefined;
				requestLayout();
			}, 150);
		};
		stdout.on('resize', handleResize);
		return () => {
			stdout.off('resize', handleResize);
			clearTimeout(timer);
		};
	}, [stdout, layout, layoutTasks]);

	const selectedSpace = spaces[selectedIndex];
	const selectedSpaceName = selectedSpace?.name;
	// Read by the companion-width callbacks, which outlive the render they were
	// registered in.
	const selectedSpaceNameRef = useRef(selectedSpaceName);
	// The space highlighted last in the workspace box and in the rail box, where
	// PgUp and PgDown go back to.
	const sectionMemory = useRef<Partial<Record<RailSection, string>>>({});
	useEffect(() => {
		const {rows, cursor} = railNow();
		const row = rows[cursor];
		if (row?.kind === 'space')
			sectionMemory.current[railSectionOf(rows, cursor)] = row.space.name;
	}, [railNow, selectedSpaceName]);
	/** Shows the selected space again, starting what a show may start now. */
	const reshowSelected = useCallback(() => {
		// A held-back show still counts the space as on screen.
		const key = selectedSpaceNameRef.current;
		if (key) layout?.forget({repo: repoName, key});
		setAttachmentRevision(revision => revision + 1);
	}, [layout, repoName]);
	// Sessions held back while the config was invalid start once it loads.
	useEffect(() => {
		let wasInvalid = repository.current().load.kind === 'invalid';
		return repository.observe(({load}) => {
			if (wasInvalid && load.kind !== 'invalid') reshowSelected();
			wasInvalid = load.kind === 'invalid';
		});
	}, [repository, reshowSelected]);
	selectedSpaceNameRef.current = selectedSpaceName;
	const selectedWorktreePath = selectedSpace?.isMainWorktree
		? (selectedSpace.worktreePath ?? undefined)
		: undefined;
	const selectedIssueTitle =
		selectedSpace?.trackerIssue?.title ?? selectedSpace?.linearIssue?.title;

	// A space's own companion width applies only while that space is selected.
	useEffect(() => {
		if (!selectedSpaceName) return;
		if (
			!spaceWidth.current.select(
				selectedSpaceName,
				companionWidths.get(selectedSpaceName),
			)
		)
			return;
		if (layout)
			void layoutTasks.request(
				dialogOpenRef.current,
				dialogRequest.current.revision,
			);
	}, [companionWidths, selectedSpaceName, layout, layoutTasks]);

	// Requests from `pappardelle companion width`. The CLI has already stored
	// the width; this applies it when the space is showing and says whether
	// the pane really took it.
	useEffect(() => {
		const handled = new Set<string>();
		const ack = (ackValue: LayoutAck) => {
			companionRequests.answer(ackValue).catch((error: unknown) => {
				log.warn(
					'Failed to answer a companion width request',
					error instanceof Error ? error : undefined,
				);
			});
		};

		return companionRequests.watch(request => {
			if (handled.has(request.id)) return;
			handled.add(request.id);
			if (request.space !== selectedSpaceNameRef.current) {
				ack({id: request.id, result: 'stored'});
				return;
			}

			if (request.kind === 'layout') {
				void attachmentTask.exclusive(async () => {
					if (!layout) {
						ack({id: request.id, result: 'no-pane'});
						return;
					}

					const space = {repo: repoName, key: request.space};
					const synced = await layout.syncSplits(
						space,
						await backend.runtime.companionPanes.list(space),
					);
					ack({
						id: request.id,
						result: synced.kind === 'unavailable' ? 'failed' : synced.kind,
					});
				});
				return;
			}

			// Set even when nothing can show it yet, so the next layout of this
			// space (a wider window, a closed dialog) uses the new width.
			spaceWidth.current.store(
				request.space,
				companionWidths.get(request.space),
			);
			const noCompanion = () =>
				!layout || laidOut.current?.hasCompanion === false;
			if (noCompanion()) {
				ack({id: request.id, result: 'no-pane'});
				return;
			}

			// An open dialog zooms the rail, and the layout under it waits until
			// the dialog closes.
			if (dialogOpenRef.current) {
				ack({id: request.id, result: 'deferred'});
				return;
			}

			void (async () => {
				await layoutTasks.request(
					dialogOpenRef.current,
					dialogRequest.current.revision,
				);
				// The layout may have been rebuilt without a companion.
				if (noCompanion()) {
					ack({id: request.id, result: 'no-pane'});
					return;
				}

				const columns = layoutSucceeded.current
					? companionColumns.current
					: null;
				ack(
					columns === null
						? {id: request.id, result: 'failed'}
						: {id: request.id, result: 'applied', columns},
				);
			})();
		});
	}, [
		companionWidths,
		companionRequests,
		layout,
		layoutTasks,
		attachmentTask,
		repoName,
		backend.runtime.companionPanes,
	]);

	const showRequest = useCallback(
		(
			target: StartTarget & {signal: AbortSignal},
		): {
			request: ShowRequest;
			/** The splits the space's companion starts with, read only when it was never seeded. */
			configuredSplits: () => Promise<ResolvedCompanionSplit[] | undefined>;
		} => {
			const stored = () => storedLaunchOf(target.key, daos);
			const viewerTitle = (load: ConfigLoad) =>
				agentFrameTitle(
					spaceAgentName(spaceState, load, target.key, target.issueTitle),
					target.label ?? target.key,
				);
			let started: ConfigLoad | undefined;
			const request: ShowRequest = {
				signal: target.signal,
				label: viewerTitle(repository.current().load),
				async start() {
					const load = reportedConfigLoad();
					started = load;
					// Its config is gone: what still runs is shown, nothing starts.
					if (
						target.partner &&
						load.kind === 'valid' &&
						!findPartnerAgent(load.config, target.key)
					)
						return {
							agent: PARTNER_REMOVED,
							companion: PARTNER_REMOVED,
							title: () => viewerTitle(load),
						};

					return {
						...spaceStartPolicies(
							{repo: repoName, key: target.key},
							resolveSpaceLaunch(
								target.key,
								target.issueTitle,
								load,
								stored(),
								repoName,
							),
							target.worktreePath,
							{
								backend: backend.name,
								mainRepoRoot: () => mainRoot,
								worktreePath: async key =>
									getWorktreePath(daos.spaceIdentities, key),
								stateDb: daos.dbPath,
								states: spaceState,
							},
						),
						// After the launch, which records the profile it started.
						title: () => viewerTitle(load),
					};
				},
			};
			return {
				request,
				async configuredSplits() {
					const load = started ?? repository.current().load;
					return load.kind === 'valid'
						? getCompanionSplits(
								load.config,
								target.issueTitle,
								stored().profile,
							)
						: undefined;
				},
			};
		},
		[
			daos,
			spaceState,
			repository,
			reportedConfigLoad,
			repoName,
			mainRoot,
			backend.name,
		],
	);

	useEffect(() => {
		if (
			!layout ||
			!selectedSpaceName ||
			closingSpacesRef.current.has(selectedSpaceName) ||
			(selectedSpace?.isMainWorktree && !selectedWorktreePath)
		)
			return;
		const queued = startupTrace.current?.begin('attachment-queue');
		showsQueued.current++;
		void attachmentTask
			.run(async signal => {
				queued?.();
				if (closingSpacesRef.current.has(selectedSpaceName)) return;
				let registered: string[] | null;
				try {
					registered = registry.openSpaces();
				} catch {
					registered = null;
				}
				if (signal.aborted) return;
				if (
					!shouldAttach(
						{
							name: selectedSpaceName,
							isMainWorktree: selectedSpace?.isMainWorktree,
							isPartnerAgent: selectedSpace?.isPartnerAgent,
							isPending: selectedSpace?.isPending,
						},
						registered,
					)
				) {
					void workspaceRefresh.current?.refreshListOnly();
					return;
				}

				const space = {repo: repoName, key: selectedSpaceName};
				const {request, configuredSplits} = showRequest({
					key: selectedSpaceName,
					issueTitle: selectedIssueTitle,
					worktreePath: selectedWorktreePath,
					label: selectedSpace ? railLabel(selectedSpace) : undefined,
					partner: selectedSpace?.isPartnerAgent === true,
					signal,
				});
				const shown = await showSpace(layout, space, {
					...request,
					layout: paneInputs.current(),
				});
				shownSpaceRef.current =
					shown.kind === 'shown' ? selectedSpaceName : null;
				agentViewerSpaceRef.current =
					shown.kind === 'shown' ||
					(shown.kind !== 'cancelled' && shown.explained)
						? selectedSpaceName
						: null;
				// The companion may be new, or made by idow, and start its
				// configured splits now.
				if (shown.kind === 'shown' && !signal.aborted) {
					const seeded = await seedCompanionSplits(
						backend.runtime.companionPanes,
						space,
						configuredSplits,
					);
					if (seeded.kind === 'unavailable' || seeded.kind === 'incomplete') {
						log.warn(
							`Companion splits of ${space.key} not all started; tried again next time: ${seeded.reason}`,
						);
					}

					if (
						(seeded.kind === 'seeded' || seeded.kind === 'incomplete') &&
						seeded.started &&
						!signal.aborted
					) {
						await layout.syncSplits(
							space,
							await backend.runtime.companionPanes.list(space),
						);
					}
				}

				if (shown.kind === 'shown' && !signal.aborted) {
					viewSettleTimer.current = setTimeout(() => {
						setViewed(selectedSpaceName);
					}, VIEW_SETTLE_MS);
					panesInitialized.current = true;
					startupTrace.current?.attachmentReady();
				}
			})
			.catch((err: unknown) =>
				log.error(
					'Failed to attach workspace',
					err instanceof Error ? err : undefined,
				),
			);
		return () => {
			queued?.('cancelled');
			attachmentTask.cancel();
			clearTimeout(viewSettleTimer.current);
		};
	}, [
		selectedSpaceName,
		selectedWorktreePath,
		selectedSpace?.isMainWorktree,
		selectedSpace?.isPartnerAgent,
		selectedSpace?.isPending,
		selectedIssueTitle,
		railLabel,
		layout,
		repoName,
		showRequest,
		attachmentTask,
		attachmentRevision,
		setViewed,
		backend.runtime.companionPanes,
	]);

	// A restart of the runtime, or `restart --hard`, took spaces' programs
	// down. The selected space starts again as it is shown; the others start
	// here, unseen. Only a TUI started after `restart --hard` takes its record:
	// one still running then would find the programs up and drop it.
	const hardRestartTaken = useRef(false);
	/**
	 * Starts a space's agent and companion, with its configured splits, where
	 * they are not running, without showing it.
	 */
	const startSessions = useCallback(
		async (target: StartTarget) => {
			const ref = {repo: repoName, key: target.key};
			const {request, configuredSplits} = showRequest({
				...target,
				signal: new AbortController().signal,
			});
			const start = await request.start();
			const agent = await backend.runtime.ensureAgent(
				ref,
				target.relaunch && start.agent.kind === 'start'
					? {...start.agent, relaunch: true}
					: start.agent,
			);
			const companion = start.companion
				? await backend.runtime.ensureCompanion(ref, start.companion)
				: null;
			for (const outcome of [agent, companion])
				if (outcome?.kind === 'failed' || outcome?.kind === 'unavailable')
					log.warn(`Could not start ${target.key}: ${outcome.reason}`);
			const seeded = await seedCompanionSplits(
				backend.runtime.companionPanes,
				ref,
				configuredSplits,
			);
			if (seeded.kind === 'unavailable' || seeded.kind === 'incomplete')
				log.warn(
					`Companion splits of ${target.key} not all started; tried again when shown: ${seeded.reason}`,
				);
			return agent;
		},
		[backend.runtime, repoName, showRequest],
	);

	useEffect(() => {
		if (!layout || loading) return;
		const takeHardRestart = !hardRestartTaken.current;
		hardRestartTaken.current = true;
		void (async () => {
			// Each list is handed out once, so one taken is acted on even after
			// the spaces or the selection changed meanwhile.
			const restored = [
				...((await backend.runtime.takeRestoredSpaces?.(repoName)) ?? []),
				...(takeHardRestart ? await restoredSpaces.take() : []),
			];
			if (restored.length === 0) return;
			// By key, as their rows may not be listed yet: the reconciler starts
			// nothing for a key that isn't a launched partner's.
			for (const key of restored)
				if (key !== selectedSpaceNameRef.current)
					partnerReconciler.current
						?.ensureRunning(key, 'restarted')
						.catch((error: unknown) => {
							log.error(
								`Could not start partner ${key} again after a restart`,
								error instanceof Error ? error : undefined,
							);
						});
			let registered: string[] | null;
			try {
				registered = registry.openSpaces();
			} catch {
				registered = null;
			}

			const due = spacesRef.current.filter(
				space =>
					!space.isPartnerAgent &&
					restored.includes(space.name) &&
					space.name !== selectedSpaceNameRef.current &&
					!closingSpacesRef.current.has(space.name) &&
					shouldAttach(
						{
							name: space.name,
							isMainWorktree: space.isMainWorktree,
							isPending: space.isPending,
						},
						registered,
					),
			);
			for (const space of due) {
				log.info(`Starting ${space.name} again after its programs restarted`);
				await startSessions({
					key: space.name,
					issueTitle: space.trackerIssue?.title ?? space.linearIssue?.title,
					worktreePath: space.isMainWorktree
						? (space.worktreePath ?? undefined)
						: undefined,
					label: railLabel(space),
					partner: false,
				});
			}
		})().catch((error: unknown) => {
			log.error(
				'Failed to start spaces again after a restart',
				error instanceof Error ? error : undefined,
			);
		});
	}, [
		backend.runtime,
		layout,
		loading,
		spaces,
		selectedSpaceName,
		registry,
		repoName,
		restoredSpaces,
		startSessions,
	]);

	// Initialize panes with empty state message on first load
	useEffect(() => {
		if (!layout) return;
		if (panesInitialized.current) return;
		if (loading) return;

		if (spaces.length === 0) {
			void layout.showMessage(
				'agent',
				'No spaces found. Press n to create a new space.',
			);
			void layout.showMessage('companion', '');
			panesInitialized.current = true;
		}
	}, [layout, spaces, loading, attachmentRevision]);

	// Open the GitHub PR / GitLab MR in browser for the selected space
	// For main worktree, opens the repo page instead
	const handleOpenPR = () => {
		const space = selectedSpaceNow();
		if (!space || space.isPending) return;

		const openUrl = async (url: string) => {
			const launched = startDetached('open', [url]);
			if (launched.kind === 'started') return;
			const error = new ProcessError('open', [url], launched);
			log.error(`Failed to launch open: ${error.message}`, error);
			throw error;
		};

		if (space.isMainWorktree) {
			const request = ++openPRRequest.current;
			const generation = showHeaderMessage('Opening repo...');
			void openRepo({
				provider: providers.vcs,
				isLatest: () => openPRRequest.current === request,
				ownsHeader: () => headerGeneration.current === generation,
				openUrl,
				showMessage: message => setHeaderWithTimeout(message, 3000),
			});
			return;
		}

		const request = ++openPRRequest.current;
		const generation = showHeaderMessage(`Opening PR for ${space.name}...`);
		void openPR(space.name, {
			provider: providers.vcs,
			// link-pr appends, so the last link is the one recorded most recently.
			linked: spaceState.read(space.name)?.prLinks?.at(-1),
			isLatest: () => openPRRequest.current === request,
			ownsHeader: () => headerGeneration.current === generation,
			openUrl,
			showMessage: message => setHeaderWithTimeout(message, 3000),
		});
	};

	// Open the issue for the selected space — in a browser for trackers with a
	// web UI, in a tmux popup for local-only ones (beads).
	const handleOpenIssue = () => {
		const space = selectedSpaceNow();
		if (
			!space ||
			space.isPending ||
			space.isMainWorktree ||
			space.isPartnerAgent
		) {
			if (space?.isMainWorktree)
				setHeaderWithTimeout('No issue for main worktree', 2000);
			else if (space?.isPartnerAgent)
				setHeaderWithTimeout(`No issue for agent ${space.name}`, 2000);
			return;
		}

		void openIssueForKey(space.name, {
			tracker: providers.tracker,
			popupAvailable: backend.layout.popupAvailable(),
			showIssue(issue) {
				viewIssue(services, issue);
			},
		}).then(result => {
			setHeaderWithTimeout(result.message, 3000);
		});
	};

	// Open the configured editor at the worktree path for the selected space
	const handleOpenIDE = () => {
		const space = selectedSpaceNow();
		if (!space || space.isPending) return;

		const {worktreePath} = space;
		if (!worktreePath) {
			setHeaderWithTimeout('No worktree path found', 2000);
			return;
		}

		const profileName = resolveSpaceProfileName({
			config: configMemo,
			spaceState,
			issueKey: space.name,
			cachedIssue: space.trackerIssue ?? space.linearIssue ?? null,
		});
		const command = configMemo
			? getIdeCommand(configMemo, profileName)
			: DEFAULT_IDE_COMMAND;

		// An empty ide_command is the documented way to turn the key off.
		if (command.trim() === '') {
			setHeaderWithTimeout('No ide_command configured', 2000);
			return;
		}

		const vars = buildWorkspaceTemplateVars(
			space.name,
			worktreePath,
			configMemo,
			checkout,
			space.trackerIssue?.title ?? space.linearIssue?.title,
			profileName,
		);

		const launchId = ++ideLaunchCounter.current;
		// Unlike every other command template, the vars are not expandTemplate'd
		// in: bash expands them from the environment after parsing, so a worktree
		// path containing `$(...)` cannot run as the user.
		const args = ['-c', command];
		const launch = runProcess('bash', args, {
			cwd: worktreePath,
			detached: true,
			output: 'ignore',
			env: {...process.env, ...vars},
		});

		// A GUI editor can exit long after launch, so failures are reported by
		// launch identity instead of a time window: always log, but only touch
		// the header while this launch is still the most recent one.
		const reportFailure = (detail: string) => {
			log.error(`ide_command failed for ${space.name}: ${command} (${detail})`);
			if (ideLaunchCounter.current === launchId) {
				setHeaderWithTimeout(`✗ IDE: ${detail}`, 5000);
			}
		};

		void launch.then(result => {
			if (neverStarted(result)) {
				reportFailure(
					commandFailedMessage('bash', args, result).slice(
						0,
						IDE_ERROR_HEADER_CHARS,
					),
				);
			} else if (!succeeded(result)) {
				reportFailure(`exit ${exitCode(result)}`);
			}
		});
		setHeaderWithTimeout(`Opening IDE for ${space.name}`, 3000);
	};

	/** Starts a partner whose agent is back at its shell again, which showing it never does. */
	const relaunchExitedPartner = async (key: string) => {
		const agent = await startSessions({
			...partnerStartTarget(key),
			relaunch: true,
		});
		if (selectedSpaceNameRef.current !== key) return;
		// The viewer's attach ended with the session a relaunch replaced, this
		// one or `pappardelle <name>`. Committed now so the show it queues is
		// ahead of the focus.
		flushSync(() => {
			if (agent.kind === 'started') reshowSelected();
			else setAttachmentRevision(revision => revision + 1);
		});
	};

	// Focus the Claude viewer pane (Enter or right arrow)
	const handleFocusAgent = () => {
		const target = selectedSpaceNow();
		if (!layout || !target) return;

		// Attaching ends by selecting the rail pane, so focus goes after it.
		const focus = async () =>
			attachmentTask.exclusive(async () => {
				await layout.focus('agent');
			});
		if (!target.isPartnerAgent) {
			void focus();
			return;
		}

		void attachmentTask
			.exclusive(async () => relaunchExitedPartner(target.name))
			.catch((error: unknown) => {
				log.error(
					`Could not start partner ${target.name}`,
					error instanceof Error ? error : undefined,
				);
			})
			.then(async () => {
				if (selectedSpaceNow()?.name === target.name && !railInputBlockedNow())
					await focus();
			});
	};

	// While a dialog or prompt is open, the rail owns the keyboard.
	const railInputBlockedNow = useCallback(
		() =>
			dialogOpenRef.current ||
			popupOpening.current ||
			promptDialogOpening.current,
		[],
	);

	// Selects a space and focuses its agent, as the sous-chef key and `s` do.
	const focusSpaceAgent = (issueKey: string) => {
		// Moving focus away would leave the dialog open with the user's next
		// keys going to the agent.
		if (railInputBlockedNow()) return;
		// Committed now so the attachment it queues is ahead of the focus.
		flushSync(() => {
			selectSpace(issueKey);
		});
		const {spaces, selectedIndex} = currentSelection();
		// Before the rows load, or for an unknown key, the selection stays put
		// and focusing would land on another space's agent.
		if (findSpaceIndexByIssueKey(spaces, issueKey) === selectedIndex)
			handleFocusAgent();
	};

	focusSpaceAgentRef.current = focusSpaceAgent;

	// Git pull in the selected space's worktree
	const handleGitPull = () => {
		const space = selectedSpaceNow();
		if (!space || space.isPending) return;

		const {worktreePath} = space;
		if (!worktreePath) {
			setHeaderWithTimeout('No worktree path for this space', 2000);
			return;
		}

		if (runningCommand) {
			setHeaderWithTimeout(`Already running: ${runningCommand}`, 2000);
			return;
		}

		setRunningCommand('git pull');
		showHeaderMessage('Pulling...');

		void runHeaderCommand({
			name: 'git pull',
			failedToStart: 'git pull failed',
			command: 'git',
			args: ['pull'],
			cwd: worktreePath,
		});
	};

	/** Runs a rail command in a worktree and says in the header how it ended. */
	const runHeaderCommand = async ({
		name,
		failedToStart,
		command,
		args,
		cwd,
	}: {
		name: string;
		failedToStart: string;
		command: string;
		args: string[];
		cwd: string;
	}) => {
		const startTime = Date.now();
		const result = await runProcess(command, args, {
			cwd,
			detached: true,
			output: 'discard',
		});
		setRunningCommand(null);
		if (neverStarted(result)) {
			const error = new ProcessError(command, args, result);
			log.error(`${failedToStart}: ${error.message}`, error);
			setHeaderWithTimeout(`✗ ${name}: ${error.message.slice(0, 40)}`, 5000);
			return;
		}

		const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
		setHeaderWithTimeout(
			succeeded(result)
				? `✓ ${name} (${elapsed}s)`
				: `✗ ${name} failed (exit ${exitCode(result)})`,
			5000,
		);
	};

	// Send text to the agent pane for the selected workspace
	const handleSendToAgent = (text: string) => {
		if (!layout) {
			setHeaderWithTimeout('No pane layout available', 2000);
			return;
		}

		const targetSpace = selectedSpaceNow()?.name;
		if (!targetSpace) return;
		void sendToSelectedAgent({
			queue: attachmentTask,
			sends: sendTask,
			targetSpace,
			viewingSpace: () => shownSpaceRef.current,
			// Not through the viewer pane: its frame process holds a bracketed
			// paste briefly while plain keys pass, so Enter would arrive first.
			async send() {
				const result = await submitPrompt(
					backend.runtime,
					{repo: repoName, key: targetSpace},
					text,
				);
				const name = resultName(result);
				await recordSupervision(
					repoName,
					'tui',
					{action: 'send', key: targetSpace, sent: text, detail: name},
					new Date(),
				);
				if (result !== 'sent') {
					log.error(
						`Send to ${targetSpace}'s agent session: ${typeof result === 'string' ? result : result.reason}`,
					);
				}

				return name;
			},
		}).then(result => {
			setHeaderWithTimeout(sendResultMessage(result, targetSpace, text), 3000);
		});
	};

	// Execute a custom keybinding command for the selected workspace
	const handleCustomKeybinding = async (kb: KeybindingConfig) => {
		if (kb.send_to_claude) {
			handleSendToAgent(kb.send_to_claude);
			return;
		}

		const space = selectedSpaceNow();
		if (kb.send_skill) {
			if (!space || !configMemo) return;
			const agentProfile = runningAgentProfile(
				spaceState,
				configMemo,
				space.name,
				space.trackerIssue?.title ?? space.linearIssue?.title,
			);
			// The name opens codex's skill picker, even when pasted, and Enter in
			// the picker only inserts the skill. A space ends the name and closes
			// the picker.
			handleSendToAgent(`${agentProfile.skillPrefix}${kb.send_skill} `);
			return;
		}

		if (!space || space.isPending) return;

		const {worktreePath} = space;
		if (!worktreePath) {
			setHeaderWithTimeout('No worktree path for this space', 2000);
			return;
		}

		const running = runningCommand ?? commandStarting.current;
		if (running) {
			setHeaderWithTimeout(`Already running: ${running}`, 2000);
			return;
		}

		commandStarting.current = kb.name;
		// Read fresh so profile vars edited since startup reach the command.
		const load = reportedConfigLoad();
		commandStarting.current = null;
		if (load.kind === 'invalid') {
			setHeaderWithTimeout(`${kb.name} not run: the config is invalid`, 4000);
			return;
		}

		setRunningCommand(kb.name);
		showHeaderMessage(`Running: ${kb.name}...`);

		// Build template vars and expand the command
		const vars = buildWorkspaceTemplateVars(
			space.name,
			worktreePath,
			load.kind === 'valid' ? load.config : null,
			checkout,
			space.trackerIssue?.title ?? space.linearIssue?.title,
		);
		const expandedCommand = expandTemplate(kb.run!, vars);

		void runHeaderCommand({
			name: kb.name,
			failedToStart: 'Keybinding command failed',
			command: 'bash',
			args: ['-c', expandedCommand],
			cwd: worktreePath,
		});
	};

	// Only one popup at a time, and "at a time" lasts until its action has
	// finished: a close confirmed in a popup keeps running its deinit hooks
	// after the popup is gone, and a second x must not start another.
	const popupBusy = useRef(false);
	// Keys typed right after a popup opener (`x Enter`, `x n`) still reach the
	// rail until the popup is on screen, and would act behind the dialog.
	const popupOpening = useRef(false);
	// Keys typed after `n` while the config is read would act on the rail
	// behind the dialog.
	const promptDialogOpening = useRef(false);
	const showDialog = (
		spec: PopupSpec,
		handlers: PopupHandlers,
		showInline: () => void,
	) => {
		if (!backend.layout.popupAvailable()) {
			showInline();
			return;
		}

		if (popupBusy.current) {
			setHeaderWithTimeout('Still working on the last dialog', 2000);
			return;
		}

		popupBusy.current = true;
		popupOpening.current = true;
		void openPopup(services, spec, {
			...handlers,
			onShown() {
				popupOpening.current = false;
			},
		})
			.then(outcome => {
				// Committed before the gate below opens, so the rail's next key
				// finds the dialog open.
				if (outcome === 'unavailable') flushSync(showInline);
			})
			.finally(() => {
				popupBusy.current = false;
				popupOpening.current = false;
			});
	};

	// Opened straight through openPopup: it follows the rewrite confirm, whose
	// popup has already closed but still counts as busy until its action ends.
	const offerConfigFix = (reason: string) => {
		const warning = `Config not rewritten: ${reason}`;
		log.warn(warning);
		if (!backend.layout.popupAvailable()) return;
		openPopup(
			services,
			{kind: 'confirm', props: buildConfigFixConfirmContent(reason)},
			{
				closeBeforeConfirm: true,
				async onConfirm() {
					const exitCode = await runConfigFix(
						reason,
						async command =>
							runCommandPopup(popups, command, {
								cwd: process.cwd(),
								title: ' Fix pappardelle config ',
							}),
						repository.current().layers,
					);
					// Quitting ended claude, and nothing is left to show a reload.
					if (popups.isClosed) return;
					if (exitCode !== 0) {
						log.warn(`claude for the config fix exited with ${exitCode}`);
					}

					const {layers} = await repository.refresh();
					if (dismissResolvedDeprecationWarnings(layers)) {
						errors.dismiss(entry => entry.message === warning);
					}
				},
			},
		).catch((error: unknown) => {
			log.error(
				'Config fix offer failed',
				error instanceof Error ? error : undefined,
			);
		});
	};

	const handleConfigMigration = async (approved: ConfigMigration[]) => {
		const outcome = await confirmConfigMigrations(
			approved,
			agentSessions,
			spaceState,
			repository,
		);
		switch (outcome.kind) {
			case 'rewritten': {
				setHeaderWithTimeout('Config rewritten', 4000);
				break;
			}

			case 'changed': {
				setHeaderWithTimeout('Config changed; not rewritten', 4000);
				break;
			}

			case 'failed': {
				setHeaderWithTimeout('Config rewrite failed', 4000);
				offerConfigFix(outcome.reason);
				break;
			}
		}
	};

	useEffect(() => {
		if (!configMemo) return;
		storeLaunchedAgentProfiles(configMemo, agentSessions, spaceState).catch(
			(error: unknown) => {
				log.warn(
					'Could not store the agent profiles of running agents',
					error instanceof Error ? error : undefined,
				);
			},
		);
	}, [configMemo, agentSessions, spaceState]);

	// Offered once per launch; declining leaves the config and its warnings as
	// they are until the next start.
	// A ref keeps the first render's closure, the one the mount effect runs.
	const offerConfigMigration = useRef(() => {
		if (plan.kind === 'unsupported') offerConfigFix(plan.reason);
		if (plan.kind !== 'ready') return;
		const {migrations} = plan;
		showDialog(
			{
				kind: 'confirm',
				props: buildConfigMigrationConfirmContent(migrations),
			},
			{
				closeBeforeConfirm: true,
				async onConfirm() {
					await handleConfigMigration(migrations);
				},
			},
			() => {
				setConfigMigrations(migrations);
			},
		);
	});
	useEffect(() => {
		offerConfigMigration.current();
	}, []);

	// Returns whether search took the key.
	const handleSearchKey = (event: KeyEvent): boolean => {
		if (!search) return false;
		const step = searchKeyStep(search, displaySpacesRef.current, event);
		if (step.select) selectSpace(step.select);
		setSearch(step.search);
		return true;
	};

	// Handle keyboard input
	useKeyboard(event => {
		if (handleSearchKey(event)) return;
		if (railInputBlockedNow()) return;
		const input = typedText(event);

		// Check custom keybindings first — they can override default keys
		const kb = keybindingMap.get(input);
		if (kb) {
			if (!kb.disabled) {
				void handleCustomKeybinding(kb);
			}
			return;
		}

		const {rows, cursor} = railNow();
		const step =
			event.name === 'up' || input === 'k'
				? -1
				: event.name === 'down' || input === 'j'
					? 1
					: 0;
		if (step !== 0) {
			const row = rows[nextSelectableRow(rows, cursor, step)];
			if (row?.kind === 'space') selectSpace(row.space.name);
			return;
		}

		if (event.name === 'pageup' || event.name === 'pagedown') {
			const row =
				rows[
					sectionJumpRow(
						rows,
						cursor,
						event.name === 'pageup' ? 'up' : 'down',
						sectionMemory.current,
					)
				];
			if (row?.kind === 'space') selectSpace(row.space.name);
			return;
		}

		// Non-overridable built-in shortcuts
		if (isFocusAgentKey(event)) {
			handleFocusAgent();
		} else if (input === 'n') {
			promptDialogOpening.current = true;
			// After this key's commit, since the dialog opens in a flushSync of its own.
			queueMicrotask(() => {
				const snapshot = repository.current();
				const {load} = snapshot;
				// The new-space dialog picks a profile for every space, so it can't
				// open without one. An invalid config is left to the dialog to report.
				if (
					load.kind === 'valid' &&
					Object.keys(load.config.profiles).length === 0
				) {
					setHeaderWithTimeout(
						'Add a profile to .pappardelle.yml to create spaces',
						4000,
					);
				} else {
					const showInline = () => {
						setPromptDialogConfig(snapshot);
					};

					// Committed before the gate opens, so the next key finds the dialog.
					flushSync(() => {
						if (backend.layout.promptInPopup) {
							showDialog(
								{
									kind: 'prompt',
									props: {
										snapshot,
										tracker: providers.tracker,
										checkout,
										savedProfileFor,
										hasPopup: backend.layout.popupAvailable(),
									},
								},
								{
									closeBeforeConfirm: true,
									onConfirm(payload) {
										const submitted = payload?.promptSubmission;
										if (submitted) {
											handleNewSession(
												submitted.prompt,
												submitted.profileName,
												submitted.inputIsIssueKey,
												submitted.agentProfileName,
											);
										}
									},
								},
								showInline,
							);
						} else {
							showInline();
						}
					});
				}

				promptDialogOpening.current = false;
			});
		} else if (isCloseSpaceKey(event)) {
			// Backspace, Delete, or 'x' closes the selected space
			const space = selectedSpaceNow();
			if (space?.isMainWorktree) {
				setHeaderWithTimeout('Cannot close main worktree', 2000);
			} else if (space?.isPartnerAgent) {
				setHeaderWithTimeout(
					`Cannot close agent ${space.name}; remove it from agents: in the config`,
					3000,
				);
			} else if (space) {
				const target: CloseTarget = {
					space,
					children: currentSelection().spaces.filter(
						other => other.parent === space.name,
					),
				};
				if (mayCloseTarget(target)) {
					showDialog(
						{
							kind: 'close-space',
							props: closeSpaceProps(target, providers.tracker),
						},
						{
							onConfirm: async payload =>
								handleDeleteSpace(target, payload?.choice),
						},
						() => {
							setDeleteTarget(target);
						},
					);
				}
			}
		} else if (input === 'K') {
			// Shift+K closes every done/canceled space at once (STA-2111).
			// Checked before the switch below so it can't be shadowed by the
			// lowercase `k` navigation branch above.
			const read = readStations(daos);
			if (read.kind === 'unreadable') {
				setHeaderWithTimeout(
					'Could not read the space registry, so nothing was closed',
					5000,
				);
				return;
			}

			const targets = findDoneSpaces(currentSelection().spaces, read.stations);
			if (targets.length === 0) {
				setHeaderWithTimeout(KILL_DONE_EMPTY_MESSAGE, 2000);
			} else {
				showDialog(
					{
						kind: 'confirm',
						props: buildKillDoneConfirmContent(targets.length),
					},
					{onConfirm: async () => handleKillDoneSpaces(targets)},
					() => {
						setKillDoneTargets(targets);
					},
				);
			}
		} else
			switch (input) {
				case '/': {
					setSearch({query: '', index: 0});
					break;
				}
				case 'q': {
					void quitTui(renderer, {layout, popups, statusReporter});
					break;
				}
				case '?': {
					// Show help overlay
					showDialog(
						{
							kind: 'help',
							props: {
								customKeybindings: keybindings,
								globalShortcuts: buildGlobalHelpRows(
									getSousChefKey(configMemo),
									Boolean(layout?.bindGlobalKeys),
								),
								commitSha: commitSha ?? 'unknown',
								installedVersion,
								isDevBuild,
							},
						},
						{},
						() => {
							setShowHelp(true);
						},
					);

					// Default behaviors for overridable keys (only reached if not custom-bound)

					break;
				}
				case 'g': {
					handleOpenPR();

					break;
				}
				case 'i': {
					handleOpenIssue();

					break;
				}
				case 'd': {
					handleOpenIDE();

					break;
				}
				case 'o': {
					void handleOpenWorkspace();

					break;
				}
				case 'e': {
					if (recentErrors.length > 0) {
						showDialog(
							{kind: 'errors', props: {errors: errors.current()}},
							{
								onClearErrors: errors.clear,
								subscribeErrors: errors.subscribe,
							},
							() => {
								setShowErrorDialog(true);
							},
						);
					}

					break;
				}
				case 'p': {
					handleGitPull();

					break;
				}
				case 's': {
					focusSpaceAgent(MAIN_WORKTREE_KEY);

					break;
				}
				default: {
					const updateAction = resolveUpdateKeyAction(
						input,
						updateInfo !== null,
					);
					if (updateAction === 'open-confirm') {
						// U is always live (STA-1548): open the "are you sure?"
						// confirm dialog. The installer only runs once the user
						// confirms (handleUpdateConfirmed).
						showDialog(
							{kind: 'confirm', props: updateConfirmContent},
							{
								closeBeforeConfirm: true,
								onConfirm: handleUpdateConfirmed,
							},
							() => {
								setShowUpdateConfirm(true);
							},
						);
					} else if (updateAction === 'dismiss-banner') {
						// Dismiss the banner for this session. Next launch re-checks
						// against the cache on disk. Reset the measured height so
						// the mouse hit-test stops compensating for a banner that
						// is no longer rendered.
						setUpdateInfo(null);
						setBannerHeight(0);
					}
				}
			}
	});

	const spawnSession = useCallback(
		(
			pending: PendingSession,
			options?: {
				queued: boolean;
				/** Select the space once the rail lists it. */
				select?: boolean;
			},
		) => {
			// Show the pending row now, not when a queue slot frees up, so the
			// user sees the start at once (as on main).
			setPendingSession(pending);
			void scheduleWorkspaceStart(
				startupQueue,
				async () => {
					// Asks the tracker, so it waits until the pending row is up. The
					// config is read now, as idow and the agent's launch read it.
					const {load} = repository.current();
					const decision = await decideOpen(
						{
							opener: {kind: 'user'},
							...(pending.type === 'issue'
								? {issueKey: pending.name, parent: null}
								: {issueKey: null, parent: null}),
							stationChef: false,
							sousChefEnabled:
								load.kind === 'valid' &&
								load.config.sous_chef?.enabled === true,
						},
						{daos, tracker: providers.tracker, git: runGit},
					);
					if (decision.kind === 'unreadable') throw decision.error;
					if (decision.kind === 'refused')
						throw new Error(describeOpenRefusal(decision.reason, pending.name));
					if (pending.name && pending.inputIsIssueKey)
						claimIssueInBackground(issues, pending.name);
					log.info(`Starting idow for pending session: ${pending.name}`);
					const idow = path.join(SCRIPTS_DIR, 'idow');
					const idowArgs = buildNewSessionArgs(pending.idowArg, {
						profileName: pending.profileName,
						agentProfileName: pending.agentProfileName,
						...idowOpenFlags(decision),
						inputIsIssueKey: pending.inputIsIssueKey,
					});
					const result = await runProcess(idow, idowArgs, {
						cwd: checkout.repoRoot,
						env: buildSpawnEnv(checkout.repoRoot, mainRoot, backend.name),
						detached: true,
						onStarted(idowPid) {
							void recordChildStart(
								decision,
								{key: pending.name, idowPid},
								registry,
							);
						},
					});
					if (!succeeded(result)) {
						if (result.kind !== 'exited' && result.kind !== 'signaled')
							throw new ProcessError(idow, idowArgs, result);
						throw new Error(
							result.stderr.trim() ||
								result.stdout.match(/Error: .*/)?.[0] ||
								`idow exited with ${result.kind === 'signaled' ? result.signal : `code ${result.code}`}`,
						);
					}
					// Description routes only acquire an issue key once idow creates it.
					const spaceKey =
						pending.name || extractIssueKeyFromIdowOutput(result.stdout);
					if (spaceKey && !pending.name)
						claimIssueInBackground(issues, spaceKey);
					if (spaceKey) await registry.add(spaceKey);
					if (
						pending.agentProfileName &&
						idowSkippedAgentOverride(result.stdout)
					) {
						setHeaderWithTimeout(
							`Agent already running; ${pending.agentProfileName} not applied`,
							5000,
						);
					}

					const notice =
						decision.kind === 'ordinary'
							? describeOrdinaryOpen(decision.why, pending.name)
							: null;
					if (notice) {
						log.warn(notice.detail);
						setHeaderWithTimeout(notice.header, 5000);
					}

					await (spaceKey && options?.select
						? selectWhenListed(spaceKey, loadSpaces)
						: loadSpaces());
				},
				{queued: options?.queued ?? false},
			)
				.finally(async () => {
					if (!pending.watchlistSource) return;
					// A stale reservation only delays the next watchlist spawn; it must
					// not report a workspace that did start as failed.
					await registry
						.releaseWatchlistReservation(pending.name)
						.catch((err: unknown) => {
							log.warn(
								`Failed to release watchlist reservation for ${pending.name}`,
								err instanceof Error ? err : undefined,
							);
						});
				})
				.catch((err: unknown) => {
					setPendingSession(current => (current === pending ? null : current));
					const error = err instanceof Error ? err : new Error(String(err));
					log.error('Failed to start workspace', error);
					setHeaderWithTimeout(`Failed: ${error.message.slice(0, 40)}`, 5000);
				});
		},
		[startupQueue, loadSpaces, setHeaderWithTimeout, selectWhenListed, daos],
	);

	// Issue watchlist polling — auto-spawn workspaces for assigned issues
	// Track which issues we've already attempted to spawn (prevents re-spawning on every poll)
	const watchlistSpawnedRef = useRef(new Set<string>());
	// Use ref for spaces length so the effect doesn't re-run on every space change
	const spacesLengthRef = useRef(spaces.length);
	spacesLengthRef.current = spaces.length;

	useEffect(() => {
		if (watchlists.length === 0) return;

		// Poll immediately on first load, then every 30 seconds
		let pollInFlight = false;
		const pollAbort = new AbortController();

		const poll = async () => {
			if (pollInFlight) return;
			pollInFlight = true;
			log.debug('Watchlist: polling for assigned issues…');

			try {
				// A space started now would stop at idow's config check, and its issue
				// would not be picked up again until Pappardelle restarts.
				const load = reportedConfigLoad();
				if (load.kind === 'invalid') return;

				// Fetch the registered space set once per poll cycle; the
				// per-issue spawn guard (watchlistSpawnedRef) handles dedup both
				// across watchlists and across cycles.
				const currentSpaceNames = listOpenSpaces(registry);

				for (const {profileName, watchlist} of watchlists) {
					const {
						assignee,
						statuses,
						labels: watchLabels,
						key_prefixes: watchPrefixes,
					} = watchlist;

					let issues = await providers.tracker.searchAssignedIssues(
						assignee,
						statuses,
					);
					pollAbort.signal.throwIfAborted();

					// Restrict to configured issue-key prefixes (e.g. only STA-*).
					// For profile watchlists this is auto-derived from team_prefix.
					if (watchPrefixes && watchPrefixes.length > 0) {
						issues = filterByKeyPrefixes(issues, watchPrefixes);
					}

					// Apply label filter if configured
					if (watchLabels && watchLabels.length > 0) {
						issues = filterByLabels(issues, watchLabels);
					}

					if (issues.length === 0) continue;

					const newIssues = getNewWatchlistIssues(issues, currentSpaceNames);
					const source = profileName ? `profile "${profileName}"` : 'top-level';
					log.debug(
						`Watchlist (${source}): found ${issues.length} assigned issue(s), ${newIssues.length} new`,
					);

					// Skip issues we already attempted to spawn (e.g. one that also
					// matched another watchlist this cycle, or a prior one). First
					// match wins by iteration order — the top-level watchlist
					// precedes profile watchlists (see getResolvedWatchlists), so on
					// the rare overlap (a profile watching the same status as the
					// top-level) the issue keeps the top-level's no-profile spawn.
					const unclaimed = newIssues.filter(issue => {
						if (
							!watchlistSpawnedRef.current.has(issue.identifier.toUpperCase())
						) {
							return true;
						}

						log.debug(
							`Watchlist (${source}): ${issue.identifier} already claimed by this or another watchlist or instance — skipping`,
						);
						return false;
					});

					const max = watchlist.max_workspaces;
					const sourceId = watchlistSourceId(profileName);
					let toSpawn = unclaimed;
					if (max !== undefined && unclaimed.length > 0) {
						// Capacity is checked in the registry's write transaction.
						const sorted = sortIssuesByCreatedAt(unclaimed);
						const {reserved, occupied, claimedElsewhere} =
							await registry.tryReserveWatchlistSlots(
								sourceId,
								sorted.map(issue => issue.identifier),
								max,
							);
						if (pollAbort.signal.aborted) {
							await Promise.all(
								reserved.map(async key =>
									registry.releaseWatchlistReservation(key),
								),
							);
							return;
						}
						// Another instance or watchlist is spawning these. Claim them
						// here too, or this instance would respawn one as soon as its
						// owner's workspace is closed.
						for (const key of claimedElsewhere) {
							watchlistSpawnedRef.current.add(key.toUpperCase());
						}

						const reservedSet = new Set(reserved);
						const claimedSet = new Set(claimedElsewhere);
						toSpawn = sorted.filter(issue => reservedSet.has(issue.identifier));
						// Deferred issues stay unclaimed, so a later watchlist that also
						// matches may spawn them, and this one retries next poll.
						const deferred = sorted.filter(
							issue =>
								!reservedSet.has(issue.identifier) &&
								!claimedSet.has(issue.identifier),
						);
						if (deferred.length > 0) {
							log.info(
								`Watchlist (${source}): ${occupied + reserved.length}/${max} slots in use, deferring ${deferred.length} issue(s): ${deferred.map(issue => issue.identifier).join(', ')}`,
							);
						}
					}

					for (const issue of toSpawn) {
						watchlistSpawnedRef.current.add(issue.identifier.toUpperCase());
						log.info(
							`Watchlist (${source}): spawning workspace for ${issue.identifier} (${issue.title})`,
						);

						spawnSession(
							{
								type: 'issue',
								name: issue.identifier,
								idowArg: issue.identifier,
								inputIsIssueKey: true,
								pendingTitle: `Watchlist: ${issue.title}`,
								prevSpaceCount: spacesLengthRef.current,
								// Force the owning profile so idow runs the right
								// profile-specific setup and the pending row shows its
								// emoji. null (top-level watchlist) keeps the legacy
								// behavior: no --profile, idow resolves by project.
								profileName: profileName ?? undefined,
								profileEmoji: resolvePendingProfileEmoji(
									configMemo,
									profileName,
								),
								watchlistSource: max === undefined ? undefined : sourceId,
							},
							{queued: true},
						);
					}
				}
			} catch (err) {
				log.warn(
					'Watchlist poll failed',
					err instanceof Error ? err : undefined,
				);
			} finally {
				pollInFlight = false;
			}
		};

		// Initial poll after a short delay (let the UI settle first)
		const initialTimer = setTimeout(poll, 5_000);
		const interval = setInterval(poll, 30_000);

		return () => {
			pollAbort.abort();
			clearTimeout(initialTimer);
			clearInterval(interval);
		};
	}, [watchlists, configMemo, spawnSession]);

	const stationsForClose = useCallback(
		(space: string): Stations | null => {
			const read = readStations(daos);
			if (read.kind === 'stations') return read.stations;
			setHeaderWithTimeout(
				`Could not read the space registry — ${space} is still open`,
				5000,
			);
			return null;
		},
		[daos, setHeaderWithTimeout],
	);

	const refuseClose = useCallback(
		(space: string, refusal: CloseRefusal) => {
			const notice = closeRefusalNotice(space, refusal);
			log.warn(notice.detail);
			setHeaderWithTimeout(notice.header, 5000);
		},
		[setHeaderWithTimeout],
	);

	// Tear down a single space: run pre_workspace_deinit hooks, kill its tmux
	// sessions, remove it from the persisted registry, clear the viewer
	// panes if it was current, and optimistically prune it from local state.
	// Returns true on success, false if deinit aborted the removal.
	//
	// Shared by the user-pressed-`d` flow (handleDeleteSpace) and the
	// auto-remove-on-done flow.
	/** Ends a space's programs, so the next show of it starts them again. */
	const killSessions = useCallback(
		async (key: string) => {
			const killed = await backend.runtime.kill({repo: repoName, key});
			layout?.forget({repo: repoName, key});
			if (shownSpaceRef.current === key) shownSpaceRef.current = null;
			return killed;
		},
		[backend.runtime, layout, repoName],
	);

	const performDeleteSpace = useCallback(
		async (space: SpaceData): Promise<boolean> => {
			// The confirm closed the children it listed. One opened since, or
			// still being set up, keeps its parent open.
			const stations = stationsForClose(space.name);
			if (!stations) return false;
			const children = childrenOf(stations, space.name);
			if (children.length > 0) {
				refuseClose(space.name, {kind: 'open', children});
				return false;
			}

			const deinit = await runCloseHooks(
				{
					name: space.name,
					trackerIssue: space.trackerIssue ?? space.linearIssue,
				},
				closeHooksDeps(repository, checkout, daos.spaceIdentities),
			);
			if (deinit.kind === 'failed') {
				const failed = `${deinit.failedCommand ?? 'deinit hook'} failed`;
				// The header has room for little more than the key.
				log.warn(`${space.name} is still open: ${failed}`);
				setHeaderWithTimeout(`${space.name} still open: ${failed}`, 5000);
				return false;
			}

			if (deinit.kind === 'config-invalid')
				reportConfigEvent(deinitSkipped(space.name));

			// Prevent reattachment until the deleted space has left the list.
			closingSpacesRef.current.add(space.name);
			if (selectedSpaceNow()?.name === space.name) attachmentTask.cancel();
			return attachmentTask
				.exclusive(async () => {
					// STA-1420: kill tmux first, then update the registry. If the kill
					// fails (tmux hiccup, socket gone, race), leave the registry alone
					// so the user can retry — otherwise it advertises "closed" while
					// the inner-socket session is still alive, and post-STA-1416 there
					// is no `seedFromTmux` reaper to recover from that mismatch.
					const result = await tearDownSpace(space.name, {
						markClosing: async key => registry.markClosing(key),
						reopen: async key => registry.reopen(key),
						killSpaceSessions: killSessions,
						async removeSpace(key) {
							await registry.remove(key);
							void workspaceRefresh.current?.refreshListOnly();
						},
						async cleanup(key) {
							await forgetClosedSpace(daos, repoName, key);
							return simulators.delete(key);
						},
						onKillFailure: key =>
							setHeaderWithTimeout(
								`Failed to end ${key}'s programs — try again`,
								5000,
							),
					});
					if (result.outcome === 'mark-failed') {
						setHeaderWithTimeout(
							`Could not start closing ${space.name}. Try again`,
							5000,
						);
					}

					if (
						result.outcome === 'kill-failed' ||
						result.outcome === 'mark-failed'
					) {
						// The space stays open, so stop guarding it or its
						// legitimate reattach would be blocked forever.
						closingSpacesRef.current.delete(space.name);
						setAttachmentRevision(revision => revision + 1);
						return false;
					}

					if (result.outcome === 'unregister-failed') {
						// The sessions are gone and the space is recorded as
						// closing, which nothing reattaches to. The next refresh
						// removes it.
						log.error(
							`Closed ${space.name}, but could not remove it from the registry`,
							result.error instanceof Error ? result.error : undefined,
						);
						setHeaderWithTimeout(
							`Closed ${space.name}; removing it from the registry will be retried`,
							5000,
						);
					}

					if (layout && selectedSpaceNow()?.name === space.name) {
						await layout.closeSplits();
						await Promise.all([
							layout.showMessage('agent', 'Session closed'),
							layout.showMessage('companion', 'Session closed'),
						]);
					}

					// Optimistically prune from local state so the reattach useEffect
					// never sees the deleted space (loadSpaces is async, so relying on
					// it alone leaves a window where showing it would respawn the
					// killed session). The closingSpacesRef guard above covers the same
					// window belt-and-suspenders, in case these state updates don't batch.
					setSpaces(prev => prev.filter(s => s.name !== space.name));
					return true;
				})
				.catch((err: unknown) => {
					closingSpacesRef.current.delete(space.name);
					setAttachmentRevision(revision => revision + 1);
					log.error(
						`Failed to close ${space.name}`,
						err instanceof Error ? err : undefined,
					);
					return false;
				});
		},
		[
			setHeaderWithTimeout,
			attachmentTask,
			setSpaces,
			repoName,
			selectedSpaceNow,
			registry,
			daos,
			killSessions,
			simulators,
			layout,
			stationsForClose,
			refuseClose,
		],
	);

	/** Ends a partner's programs, keeping its viewers off them meanwhile. */
	const closePartnerSessions = useCallback(
		async (key: string) => {
			closingSpacesRef.current.add(key);
			if (selectedSpaceNow()?.name === key) attachmentTask.cancel();
			try {
				return await attachmentTask.exclusive(async () => {
					const killed = await killSessions(key);
					if (
						killed.kind === 'killed' &&
						layout &&
						selectedSpaceNow()?.name === key
					) {
						await layout.closeSplits();
						await Promise.all([
							layout.showMessage('agent', 'Session closed'),
							layout.showMessage('companion', 'Session closed'),
						]);
					}

					return killed;
				});
			} finally {
				closingSpacesRef.current.delete(key);
			}
		},
		[attachmentTask, killSessions, layout, selectedSpaceNow],
	);
	const partnerSessions = useRef({
		close: closePartnerSessions,
		start: startSessions,
		reshow: reshowSelected,
	});
	partnerSessions.current = {
		close: closePartnerSessions,
		start: startSessions,
		reshow: reshowSelected,
	};

	useEffect(() => {
		const reconciler = new PartnerReconciler(
			{
				repoName,
				readStations: () => readStations(daos),
				async agents() {
					// A show or relaunch under way may have read the config before
					// the edit, and has no terminal to list until it is done.
					await attachmentTask.idle();
					// Not `agentFacts`, which may answer from the last refresh: it
					// can name a shell that has since started the agent.
					return backend.runtime.agents(repoName);
				},
				async closeSessions(key) {
					const closed = await partnerSessions.current.close(key);
					// The close took the row off screen, and what it left up shows again.
					if (closed.kind !== 'killed' && selectedSpaceNameRef.current === key)
						setAttachmentRevision(revision => revision + 1);
					return closed;
				},
				async startSessions(key, options) {
					// The selected row starts as it is shown; starting it here as well
					// would race that start for the same tmux session. A relaunch ends
					// an agent back at its shell, which showing it never does.
					if (selectedSpaceNameRef.current === key && !options?.relaunch) {
						setAttachmentRevision(revision => revision + 1);
						return;
					}

					const start = async () =>
						partnerSessions.current.start({
							...partnerStartTarget(key),
							...options,
						});
					// In turn with the shows of the selected row, one of which may be queued.
					await (selectedSpaceNameRef.current === key
						? attachmentTask.exclusive(start)
						: start());
					// The viewer's attach ended with the session the relaunch replaced.
					if (selectedSpaceNameRef.current === key)
						partnerSessions.current.reshow();
				},
				forgetConversation: async key => forgetConversation(daos, key),
				raise: line => partnerLog.notice(line),
				dismiss(line) {
					errors.dismiss(entry => entry.message === line);
				},
				added(key) {
					if (selectedSpaceNameRef.current === key)
						partnerSessions.current.reshow();
				},
				now: Date.now,
			},
			repository.current().config,
		);
		partnerReconciler.current = reconciler;
		let unsettled = false;
		const reconcile = async () => {
			unsettled = false;
			const {config} = repository.current();
			if (!config) return;
			// A partner's sessions are found by these names, before anything
			// about it can be shown or started.
			await recordPartnerIdentities(daos.spaceIdentities, config, {
				repo: repoName,
				mainRoot,
				socket: settings.state.innerSocket,
			});
			unsettled = (await reconciler.reconcile(config)) === 'retry';
		};

		let automations: AutomationsChild | null = null;
		const onAutomationEvent = (event: AutomationEvent) => {
			switch (event.kind) {
				case 'raise': {
					partnerLog.notice(event.line);
					break;
				}

				case 'dismiss': {
					errors.dismiss(entry => entry.message === event.line);
					break;
				}

				case 'start-partner': {
					void reconciler
						.ensureRunning(event.partner, event.why)
						.catch((error: unknown) => {
							log.error(
								`Could not start partner ${event.partner} for its automations`,
								error instanceof Error ? error : undefined,
							);
						});
					break;
				}
			}
		};

		// One at a time, so a run that read an older config never lands last.
		let running = Promise.resolve();
		const follow = () => {
			running = running.then(reconcile).catch((error: unknown) => {
				unsettled = true;
				log.error(
					'Could not bring the partner agents in step with the config',
					error instanceof Error ? error : undefined,
				);
			});
			// It follows the config itself once started.
			if (!automations && hasAutomations(repository.current().config))
				automations = keepAutomationsChild({
					cwd: mainRoot,
					onEvent: onAutomationEvent,
				});
		};

		follow();
		retryPartners.current = () => {
			if (unsettled) follow();
		};

		const stopConfig = repository.observe(follow);
		const stopRegistry = registry.watch(follow);
		// A partner held for its children lets go once a move takes the last away.
		const stopParents = daos.spaceParents.watch(follow);
		return () => {
			stopConfig();
			stopRegistry();
			stopParents();
			retryPartners.current = () => {};
			partnerReconciler.current = null;
			automations?.stop();
		};
	}, [
		repository,
		settings,
		registry,
		daos,
		errors,
		repoName,
		mainRoot,
		backend.runtime,
		attachmentTask,
	]);

	const deleteSpace = useCallback(
		async (space: SpaceData): Promise<boolean> =>
			closeTasks.current.run(space.name, async () => {
				if (closingSpacesRef.current.has(space.name)) return true;
				return performDeleteSpace(space);
			}),
		[performDeleteSpace],
	);

	// STA-1553: once a closed space has actually left the list, drop its closing
	// tombstone. Tying cleanup to the space leaving `spaces` (rather than a timer)
	// keeps the guard active for exactly the respawn-prone window, while ensuring
	// a later genuine re-open of the same key isn't blocked.
	useEffect(() => {
		if (closingSpacesRef.current.size === 0) return;
		const live = new Set(spaces.map(s => s.name));
		for (const key of closingSpacesRef.current) {
			if (!live.has(key)) closingSpacesRef.current.delete(key);
		}
	}, [spaces]);

	// Auto-remove spaces whose tracker issue has reached a terminal state
	// (completed / canceled). Opt-in via top-level `auto_remove_when_done`.
	// Off by default; legacy behavior is preserved when the flag is absent.
	// Runs when the rows change and after each 10s refresh, so newly-Done
	// tickets disappear within a poll cycle. The in-flight ref prevents the
	// same space from being scheduled for removal twice while its deinit is
	// still running; the failed ref blocks retry storms when a space's
	// pre_workspace_deinit hook keeps failing — the tracker state stays
	// terminal across polls, so without this we'd re-fire deinit every cycle.
	const autoRemoveInFlightRef = useRef(new Set<string>());
	const autoRemoveFailedRef = useRef(new Set<string>());
	removeDoneSpaces.current = () => {
		if (!configMemo || !getAutoRemoveWhenDone(configMemo)) return;
		// Nobody asked for these closes, so they wait for a config that can
		// say which deinit commands to run.
		if (repository.current().load.kind === 'invalid') return;
		const read = readStations(daos);
		if (read.kind === 'unreadable') return;
		const candidates = findSpacesToAutoRemove(
			spacesRef.current,
			true,
			read.stations,
		);
		for (const space of candidates) {
			if (autoRemoveInFlightRef.current.has(space.name)) continue;
			if (autoRemoveFailedRef.current.has(space.name)) continue;
			autoRemoveInFlightRef.current.add(space.name);
			const stateName =
				space.trackerIssue?.state.name ??
				space.linearIssue?.state.name ??
				'done';
			log.info(`Auto-removing ${space.name} (tracker state: ${stateName})`);
			deleteSpace(space)
				.then(ok => {
					if (!ok) {
						autoRemoveFailedRef.current.add(space.name);
						return;
					}
					setHeaderWithTimeout(
						`Auto-removed ${space.name} (${stateName})`,
						4000,
					);
				})
				.finally(() => {
					autoRemoveInFlightRef.current.delete(space.name);
				});
		}
	};
	useEffect(() => {
		removeDoneSpaces.current();
	}, [spaces, configMemo]);

	const {vcs} = providers;
	const hasRailTargets = spaces.some(
		s =>
			!s.isMainWorktree &&
			!s.isPartnerAgent &&
			!s.isPending &&
			s.name.length > 0,
	);
	useRailStatusPolling(hasRailTargets && backgroundReady, async () => {
		try {
			const targets = spacesRef.current.filter(
				s =>
					!s.isMainWorktree &&
					!s.isPartnerAgent &&
					!s.isPending &&
					s.name.length > 0,
			);
			log.debug(
				`Rail status poll: ${targets.length} target(s) (${targets.map(t => t.name).join(', ')})`,
			);

			if (targets.length === 0) return;

			// Read here because the first poll runs before the rows have their
			// worktrees, and a space polled without one is looked up by its key,
			// which finds no PR when its branch has another name.
			const worktrees = await Promise.all(
				targets.map(async ({name}) => ({
					name,
					worktree: await lookUpWorktree(daos.spaceIdentities, name),
				})),
			);
			const worktreePaths = new Map<string, string>();
			for (const {name, worktree} of worktrees) {
				if (worktree.kind === 'found') worktreePaths.set(name, worktree.path);
				if (worktree.kind === 'unreadable')
					log.warn(
						`Could not read the worktree of ${name} for its rail status`,
						worktree.error instanceof Error ? worktree.error : undefined,
					);
			}

			// Single bulk GraphQL request for all workspaces — one API call
			// instead of N parallel calls, avoiding GitHub rate-limit pressure.
			// A space whose worktree can't be read keeps the status it has.
			const lookup = await vcs.getBulkRailStatus(
				worktrees
					.filter(({worktree}) => worktree.kind !== 'unreadable')
					.map(({name}) => name),
				worktreePaths,
			);

			// Empty Map means total failure (e.g. rate-limited) — keep old state.
			if (lookup.size === 0) return;

			for (const [name, status] of lookup) {
				log.debug(
					`Rail status ${name}: pipeline=${status.pipeline} unresolved=${status.unresolvedCommentCount} conflict=${status.hasConflict ?? false} pr=${status.prNumber ?? 'none'}`,
				);
			}

			setSpaces(prev =>
				prev.map(s => {
					if (s.isMainWorktree || s.isPending) return s;
					if (!lookup.has(s.name)) return s;
					const next = lookup.get(s.name);
					if (!next) return s;
					const prevRail = s.railStatus;
					if (
						prevRail &&
						prevRail.pipeline === next.pipeline &&
						prevRail.unresolvedCommentCount === next.unresolvedCommentCount &&
						prevRail.prNumber === next.prNumber &&
						(prevRail.hasConflict ?? false) === (next.hasConflict ?? false)
					) {
						return s;
					}

					return {...s, railStatus: next};
				}),
			);

			// Persist each space's state (rail-status + recap) so sous-chef
			// and other consumers can read cached data without re-fetching.
			// Transcript reads yield to input; unchanged files reuse cached recaps.
			const entries: Array<{key: string; patch: RailStatusPatch}> = [];
			for (const [name, rail] of lookup) {
				const worktreePath = worktreePaths.get(name) ?? null;
				const state = spaceState.read(name);
				const {kind} = resolveSpaceAgentKind(name, state, configMemo);
				const transcript = await findSpaceTranscript({
					issueKey: name,
					worktreePath,
					state,
					agentSessions,
					config: configMemo,
				});
				const recap = transcript
					? await extractRecapFromJsonl(transcript.file, transcript.format)
					: null;
				entries.push({
					key: name,
					patch: {
						pipeline: rail.pipeline,
						unresolvedCommentCount: rail.unresolvedCommentCount,
						prNumber: rail.prNumber,
						hasConflict: rail.hasConflict ?? false,
						...(recap ? {recap} : kind !== 'claude' ? {recap: undefined} : {}),
					},
				});
			}

			await spaceState.writeMany(entries);
		} catch (err) {
			log.warn(
				'Rail status poll failed',
				err instanceof Error ? err : undefined,
			);
		}
	});

	// Open workspace apps/links/etc for the selected space (runs idow --resume)
	const handleOpenWorkspace = async () => {
		const space = selectedSpaceNow();
		if (!space) return;
		if (space.isPending) return;
		if (space.isMainWorktree) {
			setHeaderWithTimeout('Cannot open main worktree', 2000);
			return;
		}

		if (space.isPartnerAgent) {
			setHeaderWithTimeout(`Cannot open agent ${space.name}`, 2000);
			return;
		}

		const load = reportedConfigLoad();
		if (load.kind === 'invalid') {
			setHeaderWithTimeout(
				`${space.name} not opened: the config is invalid`,
				4000,
			);
			return;
		}

		showHeaderMessage(`Opening ${space.name}...`);

		const idow = path.join(SCRIPTS_DIR, 'idow');
		const idowArgs = buildOpenWorkspaceArgs(space.name);
		void runProcess(idow, idowArgs, {
			detached: true,
			output: 'ignore',
			cwd: checkout.repoRoot,
			env: buildSpawnEnv(checkout.repoRoot, mainRoot, backend.name),
		}).then(result => {
			if (neverStarted(result)) {
				const error = new ProcessError(idow, idowArgs, result);
				log.error(`Failed to open workspace: ${error.message}`, error);
				setHeaderWithTimeout(`Failed: ${error.message.slice(0, 40)}`, 5000);
			} else if (result.kind === 'exited' && result.code !== 0) {
				setHeaderWithTimeout(`Open failed (exit ${result.code})`, 3000);
			} else {
				setHeaderWithTimeout(`Opened ${space.name}`, 3000);
			}
		});
	};

	// Handle new session creation.
	// profileName is whatever the PromptDialog displayed — we forward
	// it to idow via --profile so the runtime selection can't diverge from the
	// UI preview.
	const handleNewSession = async (
		input: string,
		profileName: string | null,
		inputIsIssueKey: boolean,
		agentProfileName: string | null,
	) => {
		setPromptDialogConfig(null);

		// Try to normalize as an issue identifier (supports bare numbers like '400')
		const load = reportedConfigLoad();
		if (load.kind === 'invalid') {
			const message = 'New space not created: the config is invalid';
			setHeaderWithTimeout(message, 5000);
			reportConfigEvent(message);
			return;
		}

		const config = load.kind === 'valid' ? load.config : null;

		const teamPrefix = getTeamPrefix(config);
		const normalizedIssueKey = inputIsIssueKey
			? input.trim()
			: normalizeIssueIdentifier(
					input,
					teamPrefix,
					providers.tracker.name,
					config
						? getBeadsPrefixes(config, await loadBeadsIssuePrefix(mainRoot))
						: [],
				);

		// Route the session: always pass just the issue key (or description) to idow.
		// idow handles both new and existing issues correctly with a bare issue key.
		const route = routeSession(normalizedIssueKey);
		const pending: PendingSession = {
			type: route.type,
			name: route.issueKey ?? '',
			idowArg: route.issueKey ?? input,
			inputIsIssueKey,
			pendingTitle: route.pendingTitle,
			// Read through the ref: a popup submits through the closure captured
			// when `n` was pressed, and the list can change while it is open.
			prevSpaceCount: spacesRef.current.length,
			profileName,
			agentProfileName,
			profileEmoji: resolvePendingProfileEmoji(config, profileName),
		};
		spawnSession(pending, {queued: false, select: true});
	};

	const writeIssueState = async (space: SpaceData, choice: StateChoice) => {
		let written = false;
		try {
			written = await applyStateChoice(providers.tracker, space.name, choice);
		} catch (error) {
			log.warn(
				`Failed to set ${space.name}'s issue state`,
				error instanceof Error ? error : undefined,
			);
		}

		if (!written) {
			setHeaderWithTimeout(
				`Closed ${space.name}, but could not set its issue to ${choiceLabel(choice)}`,
				5000,
			);
		}
	};

	// Asked when x is pressed and again at the confirm, on stations read fresh:
	// a child still being set up has no rail row, and one may open while the
	// dialog is up.
	const mayCloseTarget = ({space, children}: CloseTarget): boolean => {
		const stations = stationsForClose(space.name);
		if (!stations) return false;
		const ruling = closeWithChildren(
			stations,
			space.name,
			children.map(child => child.name),
		);
		if (ruling.kind === 'refused') refuseClose(space.name, ruling.reason);
		return ruling.kind === 'allowed';
	};

	// Handle user-triggered space deletion (the `x` key with confirm dialog).
	// STA-1373: keep the dialog mounted across the await so it can render its
	// "Closing space…" loading state — the pre_workspace_deinit hooks can run
	// for several seconds, and hiding the dialog up front made the TUI look
	// frozen. The issue-state write runs after the dialog closes: `bd close`
	// can take seconds after the row has already left the rail.
	// A parent's children close first, and a child that stays open stops the
	// rest. The chosen issue state is the parent's: a child's issue is left as
	// it is.
	const handleDeleteSpace = async (
		target: CloseTarget,
		choice?: StateChoice,
	) => {
		const {space, children} = target;
		try {
			if (!mayCloseTarget(target)) return;
			for (const child of children) {
				if (!(await deleteSpace(child))) return;
			}

			const ok = await deleteSpace(space);
			if (!ok) return;

			if (choice) void writeIssueState(space, choice);

			// Reconcile with tmux reality in the background
			loadSpaces();
		} finally {
			setDeleteTarget(null);
		}
	};

	// Close every done/canceled space in one pass (the `K` shortcut, STA-2111).
	// Runs sequentially rather than in parallel: each deleteSpace shells out to
	// the user's pre_workspace_deinit hooks, and firing a dozen of those at once
	// would fight over the same git worktree lock and flood the tracker API.
	const handleKillDoneSpaces = async (targets: SpaceData[]) => {
		try {
			let closed = 0;
			for (const space of targets) {
				const ok = await deleteSpace(space);
				if (ok) closed++;
			}

			setHeaderWithTimeout(formatKillDoneResult(closed, targets.length), 4000);

			// Reconcile with tmux reality in the background
			loadSpaces();
		} finally {
			setKillDoneTargets(null);
		}
	};

	const killDoneConfirmContent = buildKillDoneConfirmContent(
		killDoneTargets?.length ?? 0,
	);

	// Copy for the update confirm dialog (STA-1548). Shows the detected
	// installed→latest delta when the banner surfaced one, else the current
	// version as a fallback.
	const updateConfirmContent = buildUpdateConfirmContent(
		updateInfo,
		installedVersion,
	);

	// Build display list: real spaces + pending row (if any) at the correct position.
	// Also track the insert index so we can offset selectedIndex correctly.
	const {displaySpaces, pendingInsertIndex} = React.useMemo((): {
		displaySpaces: SpaceData[];
		pendingInsertIndex: number;
	} => {
		if (!pendingSession) return {displaySpaces: spaces, pendingInsertIndex: -1};

		// Don't show pending row if the real space already exists
		if (
			pendingSession.name &&
			spaces.some(s => s.name === pendingSession.name)
		) {
			return {displaySpaces: spaces, pendingInsertIndex: -1};
		}

		const pendingRow: SpaceData = {
			name: pendingSession.name,
			worktreePath: null,
			isPending: true,
			pendingTitle: pendingSession.pendingTitle,
			// Mirror real rows' emoji slot so the Claude thinking icon stays
			// vertically aligned while the session spins up. Stays undefined
			// (no slot rendered) when the user hasn't opted into the emoji
			// rail at all — preserves byte-identical master output.
			profileEmoji: pendingSession.profileEmoji,
		};

		if (pendingSession.type === 'issue') {
			const result = [...spaces];
			let insertIdx = result.findIndex(
				s =>
					!s.isMainWorktree &&
					compareSpaceNames(pendingSession.name, s.name) < 0,
			);
			if (insertIdx === -1) {
				insertIdx = result.length;
			}
			result.splice(insertIdx, 0, pendingRow);
			return {displaySpaces: result, pendingInsertIndex: insertIdx};
		}

		// Description route: insert right after main and the partner agents
		const insertIdx = spaces.filter(s => isAgentSpace(s)).length;
		const result = [...spaces];
		result.splice(insertIdx, 0, pendingRow);
		return {displaySpaces: result, pendingInsertIndex: insertIdx};
	}, [spaces, pendingSession]);

	displaySpacesRef.current = displaySpaces;

	const searchQuery = search?.query ?? '';
	const filteredDisplaySpaces = useMemo(
		() => filterSpaces(displaySpaces, searchQuery),
		[displaySpaces, searchQuery],
	);
	const searchSelectedIndex = search
		? highlightedIndex(search, filteredDisplaySpaces.length)
		: 0;
	const typeSearch = useCallback((query: string) => {
		setSearch(current =>
			current && current.query !== query ? {query, index: 0} : current,
		);
	}, []);

	// Map selectedIndex (which indexes into `spaces`) to the display list.
	// When a pending row is inserted before the selected item, shift by 1.
	const displaySelectedIndex =
		pendingInsertIndex >= 0 && selectedIndex >= pendingInsertIndex
			? selectedIndex + 1
			: selectedIndex;

	// Choose which list and index to use for scroll calculation
	const activeSpaces = isSearching ? filteredDisplaySpaces : displaySpaces;
	const activeSelectedIndex = isSearching
		? searchSelectedIndex
		: displaySelectedIndex;

	const listLayout = getListLayout(configMemo);
	const listPrimary = getListPrimary(configMemo);
	const linesPerItem = listLayout === 'two_line' ? 2 : 1;

	// The grouped rail interleaves group headers with spaces; search draws the
	// matches as they are, and the flat rail nests stations (`allRows`).
	const railRows = useMemo(
		() =>
			railGrouped && !isSearching
				? buildRailRows({
						displaySpaces,
						groups: railGroups,
						headers: !stackedLayout,
					})
				: null,
		[railGrouped, isSearching, displaySpaces, railGroups, stackedLayout],
	);
	const cursorRow = railRows
		? resolveCursorRow(railRows, spaces[selectedIndex])
		: -1;

	// Reported in the order the rail draws them without a search, which only
	// narrows what is drawn.
	const statusReports = useMemo(() => {
		const rows = drawnRailRows({
			displaySpaces,
			grouped: railGrouped,
			groups: railGroups,
			headers: false,
		});
		return spaceStatusReports(
			rows.filter(row => isSpaceRow(row)).map(row => row.space),
			unread.names,
			space => railLabel(space) ?? space.name,
			getStatusNotifications(configMemo),
		);
	}, [railGrouped, displaySpaces, railGroups, unread, railLabel, configMemo]);
	const statusReportsRef = useRef(statusReports);
	statusReportsRef.current = statusReports;
	useEffect(() => {
		statusReporter.update(statusReports);
	}, [statusReporter, statusReports]);
	useEffect(
		() =>
			layout?.watch({
				focus: setTerminalFocused,
				// The terminal announces every report it gets, so records are sent
				// again only when it may have missed or lost them, never on a timer.
				resync() {
					statusReporter.resync(statusReportsRef.current);
				},
				relayout() {
					void layoutTasks.request(
						dialogOpenRef.current,
						dialogRequest.current.revision,
					);
				},
				agentReplaced() {
					setAttachmentRevision(revision => revision + 1);
				},
				drag(key, columns) {
					spaceWidth.current.dragged(
						key,
						columns,
						selectedSpaceNameRef.current,
					);
					companionWidths
						.set(key, columns)
						.catch((error: unknown) =>
							log.warn(
								`Failed to store the companion width for ${key}`,
								error instanceof Error ? error : undefined,
							),
						);
				},
			}),
		[layout, setTerminalFocused, statusReporter, companionWidths, layoutTasks],
	);
	const allRows =
		railRows ??
		(isSearching ? searchRailRows(activeSpaces) : flatRailRows(activeSpaces));
	const activeSpace = activeSpaces[activeSelectedIndex];
	const allCursor = railRows
		? cursorRow
		: allRows.findIndex(row => isSpaceRow(row) && row.space === activeSpace);

	// Search and the stacked rail draw one box with every row; otherwise the
	// workspace box holds the agent rows above the rail box.
	const isMerged = isSearching || stackedLayout;
	const split = isMerged
		? {agents: [], spaces: allRows}
		: splitAgentRows(allRows);
	// The agent rows, with the partner agents' children under them.
	const agentRowCount = split.agents.length;
	const agentCount = spaces.filter(space => isAgentSpace(space)).length;
	const paneRows = paneDimensions.rows;
	const spaceHeights = split.spaces.map(row => ({
		height: railRowHeight(row, linesPerItem),
		isSpace: isSpaceRow(row),
	}));
	const nativeDiagnosticsBadge = nativeBorders
		? [
				isStandalone ? 'Standalone' : '',
				errorCount > 0
					? `${errorCount} error${errorCount === 1 ? '' : 's'}`
					: '',
				noticeCount > 0
					? `${noticeCount} notice${noticeCount === 1 ? '' : 's'}`
					: '',
			]
				.filter(Boolean)
				.join(' · ')
		: '';
	const statusShown = nativeBorders
		? isSearching || headerMessage !== '' || nativeDiagnosticsBadge !== ''
		: !stackedLayout || isSearching || headerMessage !== '';
	// With the selection in the rail box, the workspace box shows its first
	// rows only (see `agentWindow`).
	const agentsCollapsed =
		!(allCursor >= 0 && allCursor < agentRowCount) &&
		agentRowCount > COLLAPSED_AGENT_ROWS;
	// A message or error count takes a short rail's row before the divider does.
	const agentsDivider =
		nativeBorders &&
		!isMerged &&
		optionalRowFits(
			paneRows,
			bannerHeight,
			NATIVE_CHROME_ROWS +
				(agentsCollapsed ? COLLAPSED_AGENT_ROWS : agentCount) +
				(statusShown ? STATUS_ROWS : 0),
			firstSpaceLines(spaceHeights),
			0,
		);
	const chromeRows = nativeBorders
		? NATIVE_CHROME_ROWS + (agentsDivider ? 1 : 0)
		: 2 * BOX_FRAME_ROWS;
	const agentsShown = agentWindow({
		rows: agentRowCount,
		agents: split.agents.filter(
			row => isSpaceRow(row) && isAgentSpace(row.space),
		).length,
		cursorRow: allCursor,
		railLines: spaceHeights.reduce((sum, row) => sum + row.height, 0),
		paneRows,
		bannerHeight,
		chromeRows,
	});
	const agentsLabel = agentCountLabel(agentCount, agentsShown, agentRowCount);
	const agentRowElements = () =>
		split.agents
			.slice(
				agentsShown.scrollOffset,
				agentsShown.scrollOffset + agentsShown.visibleCount,
			)
			.map((row, index) =>
				renderRow(row, agentsShown.scrollOffset + index === allCursor),
			);
	const listCursor = allCursor - agentRowCount;
	const {statusFits, listRows, scrollOffset, visibleCount} = railWindow({
		merged: isMerged,
		rows: spaceHeights,
		cursorRow: listCursor,
		paneRows,
		bannerHeight,
		agentRows: agentsShown.visibleCount + (nativeBorders ? chromeRows : 0),
		frameRows: nativeBorders ? (isMerged ? NATIVE_CHROME_ROWS : 0) : undefined,
		statusShown,
	});
	const visibleRows = split.spaces.slice(
		scrollOffset,
		scrollOffset + visibleCount,
	);
	const visibleCursor = allCursor - agentRowCount - scrollOffset;
	const workspaceRowCount = (rows: readonly RailRow[]) =>
		rows.filter(row => isSpaceRow(row) && !isAgentSpace(row.space)).length;
	const shownWorkspaces = workspaceRowCount(visibleRows);
	const totalWorkspaces = workspaceRowCount(split.spaces);
	const firstShownWorkspace =
		workspaceRowCount(split.spaces.slice(0, scrollOffset)) + 1;
	const workspaceCountLabel = spaceCountLabel(
		firstShownWorkspace,
		shownWorkspaces,
		totalWorkspaces,
	);
	const matchCount = filteredDisplaySpaces.length;
	// A dialog takes the list's place, so its count would describe rows nobody sees.
	const isListShown = !railInputBlocked && !isZooming;
	const mergedTrailingLabel = () => {
		if (!isListShown) return undefined;
		if (!isSearching) return stackedLayout ? workspaceCountLabel : undefined;
		// With none, the body's "No matches." says it.
		if (matchCount === 0) return undefined;
		return `${matchCount} match${matchCount === 1 ? '' : 'es'}`;
	};

	/**
	 * Focuses the agent viewer once it is on the tapped space, unless the user
	 * has gone on to something else. It waits again when another show was queued
	 * meanwhile: a title that arrives cancels a show and begins it anew.
	 */
	const focusTappedAgent = useCallback(
		async (name: string) => {
			let showQueued: boolean;
			do {
				const seen = showsQueued.current;
				showQueued = await attachmentTask.exclusive(async () => {
					if (
						selectedSpaceNow()?.name !== name ||
						isSearchingRef.current ||
						railInputBlockedNow()
					)
						return false;
					if (agentViewerSpaceRef.current !== name)
						return showsQueued.current !== seen;
					await layout?.focus('agent');
					return false;
				});
			} while (showQueued);
		},
		[layout, attachmentTask, selectedSpaceNow, railInputBlockedNow],
	);

	// OpenTUI hit-tests the actual row, including wrapping banners and two-line
	// layouts. Select by identity so filtering and pending rows cannot shift clicks.
	const selectRow = useCallback(
		(name: string) => {
			if (railInputBlocked) return;
			// A click is not a key, so nothing else commits it before a key that
			// arrives with it in one write.
			flushSync(() => {
				if (!isSearching) {
					selectSpace(name);
					return;
				}

				const index = filteredDisplaySpaces.findIndex(
					space => space.name === name && !space.isPending,
				);
				if (index !== -1) setSearch(current => current && {...current, index});
			});
			if (isSearching) return;
			// On a phone the rail hides the agent, so a tap goes on to it. Only the
			// focus moves: showing a partner back at its shell never starts it.
			void layout?.singlePaneViewer?.().then(async viewer => {
				if (viewer.kind === 'attached') await focusTappedAgent(name);
			});
		},
		[
			railInputBlocked,
			isSearching,
			filteredDisplaySpaces,
			selectSpace,
			layout,
			focusTappedAgent,
		],
	);

	const renderRow = (row: RailRow, isSelected: boolean) =>
		row.kind === 'header' ? (
			<RailGroupHeader
				key={`group-${row.group.id}`}
				row={row}
				width={termDimensions.cols}
			/>
		) : (
			<SpaceListItem
				key={
					row.kind === 'pending' ? `pending-${row.space.name}` : row.space.name
				}
				space={row.space}
				onSelect={selectRow}
				isSelected={isSelected}
				width={termDimensions.cols}
				layout={isOneLineRow(row) ? 'single_line' : listLayout}
				primary={listPrimary}
				label={railLabel(row.space)}
				isUnread={unread.names.has(row.space.name)}
				place={row.kind === 'space' ? row.place : undefined}
				stateColors={stateColors}
				trackerStateColor={trackerStateColor}
			/>
		);

	const renderList = () => {
		if (split.spaces.length === 0) {
			return (
				<box
					flexDirection="column"
					paddingY={1}
					paddingLeft={ROW_PADDING_CELLS}
				>
					<text {...dimText()}>
						{isSearching ? 'No matches.' : 'No spaces found.'}
					</text>
					{!isSearching && (
						<text {...dimText()}>Press n to create a new space.</text>
					)}
				</box>
			);
		}

		return (
			<box
				flexDirection="column"
				maxHeight={Math.max(0, listRows)}
				overflow="hidden"
			>
				{visibleRows.map((row, index) =>
					renderRow(row, index === visibleCursor),
				)}
			</box>
		);
	};

	const popupAvailable = backend.layout.popupAvailable();
	const dialogHeight = listRows;

	if (loading && spaces.length === 0) {
		const loadingContent = (
			<box flexDirection="column" padding={1}>
				<text fg={terminalColor()} flexShrink={1}>
					Loading spaces...
				</text>
			</box>
		);
		return nativeBorders ? (
			<box flexDirection="column" width="100%" height="100%">
				{loadingContent}
			</box>
		) : (
			<PaneFrame isGrowing title="rail" isActive={isRailFocused}>
				{loadingContent}
			</PaneFrame>
		);
	}

	const searchRow = (
		/* Keep the slash at its natural width;
	   the native input scrolls its text within the remaining space. */
		<box flexDirection="row" width="100%">
			<box flexDirection="row" flexShrink={0}>
				<text
					flexShrink={1}
					fg={terminalColor('cyan')}
					wrapMode="none"
					height={1}
				>
					{'/ '}
				</text>
			</box>
			<box flexDirection="row" flexGrow={1} flexShrink={1} minWidth={1}>
				<TextInput
					value={searchQuery}
					onChange={typeSearch}
					placeholder="filter by key or title..."
				/>
			</box>
		</box>
	);
	const workspaceTitle = workspaceTitleRuns({
		repoName,
		isStandalone,
		errorCount,
		noticeCount,
	});
	const banner = updateInfo && (
		<UpdateBanner info={updateInfo} onMeasure={setBannerHeight} />
	);
	// One row, so list height calculations stay valid when a pane narrows.
	const statusRow = (
		<box
			flexDirection="row"
			height={1}
			overflow="hidden"
			paddingLeft={ROW_PADDING_CELLS}
			paddingRight={ROW_PADDING_CELLS}
		>
			{isSearching ? (
				searchRow
			) : headerMessage !== '' ? (
				<TruncatedLine
					runs={[{text: headerMessage, fg: terminalColor('yellow')}]}
				/>
			) : nativeDiagnosticsBadge !== '' ? (
				<TruncatedLine
					runs={[
						{
							text: `${nativeDiagnosticsBadge} (e)`,
							fg: terminalColor(errorCount > 0 ? 'red' : 'yellow'),
						},
					]}
				/>
			) : (
				<TruncatedLine runs={[{text: '', fg: terminalColor('yellow')}]} />
			)}
		</box>
	);
	const body = (
		<box flexDirection="column">
			{isZooming ? null : showUpdateConfirm ? (
				<ConfirmDialog
					title={updateConfirmContent.title}
					message={updateConfirmContent.message}
					detail={updateConfirmContent.detail}
					isDestructive={updateConfirmContent.isDestructive}
					onConfirm={handleUpdateConfirmed}
					onCancel={() => setShowUpdateConfirm(false)}
				/>
			) : configMigrations ? (
				<ConfirmDialog
					{...buildConfigMigrationConfirmContent(configMigrations)}
					onConfirm={() => {
						void handleConfigMigration(configMigrations);
						setConfigMigrations(null);
					}}
					onCancel={() => setConfigMigrations(null)}
				/>
			) : promptDialogConfig ? (
				<PromptDialog
					snapshot={promptDialogConfig}
					tracker={providers.tracker}
					checkout={checkout}
					onSubmit={handleNewSession}
					onCancel={() => setPromptDialogConfig(null)}
					savedProfileFor={savedProfileFor}
					availableWidth={termDimensions.cols}
					availableHeight={dialogHeight}
					hasPopup={popupAvailable}
				/>
			) : killDoneTargets !== null ? (
				<ConfirmDialog
					title={killDoneConfirmContent.title}
					message={killDoneConfirmContent.message}
					detail={killDoneConfirmContent.detail}
					processingMessage={killDoneConfirmContent.processingMessage}
					isDestructive={killDoneConfirmContent.isDestructive}
					onConfirm={async () => handleKillDoneSpaces(killDoneTargets)}
					onCancel={() => setKillDoneTargets(null)}
				/>
			) : deleteTarget ? (
				<CloseSpaceDialog
					{...closeSpaceProps(deleteTarget, providers.tracker)}
					area={{width: termDimensions.cols, height: dialogHeight}}
					onConfirm={async choice => handleDeleteSpace(deleteTarget, choice)}
					onCancel={() => setDeleteTarget(null)}
				/>
			) : showHelp ? (
				<HelpOverlay
					onClose={() => setShowHelp(false)}
					customKeybindings={keybindings}
					globalShortcuts={buildGlobalHelpRows(
						getSousChefKey(configMemo),
						Boolean(layout?.bindGlobalKeys),
					)}
					commitSha={commitSha ?? 'unknown'}
					installedVersion={installedVersion}
					isDevBuild={isDevBuild}
					availableHeight={dialogHeight}
				/>
			) : showErrorDialog ? (
				<ErrorDialog
					errors={recentErrors}
					onClose={() => setShowErrorDialog(false)}
					onClear={() => {
						errors.clear();
						setShowErrorDialog(false);
					}}
				/>
			) : (
				renderList()
			)}
		</box>
	);

	if (nativeBorders) {
		const dividerTrailing = isListShown
			? isSearching
				? mergedTrailingLabel()
				: workspaceCountLabel
			: undefined;

		return (
			<box flexDirection="column" width="100%" height="100%">
				{banner}
				<box
					height={1}
					overflow="hidden"
					paddingLeft={ROW_PADDING_CELLS}
					paddingRight={ROW_PADDING_CELLS}
				>
					<TruncatedLine
						runs={workspaceTitleRuns({
							repoName,
							isStandalone: false,
							errorCount: 0,
							noticeCount: 0,
						})}
					/>
				</box>
				{statusFits && statusRow}
				{agentsDivider && (
					<RailDivider
						title="agents"
						trailing={
							agentsShown.visibleCount < agentRowCount ? agentsLabel : undefined
						}
						isActive={isRailFocused}
					/>
				)}
				{/* The body gives up its rows before the agents do. */}
				<box flexDirection="column" flexShrink={0}>
					{!isMerged && agentRowElements()}
				</box>
				<RailDivider
					title="rail"
					trailing={dividerTrailing}
					isActive={isRailFocused}
				/>
				{body}
			</box>
		);
	}

	if (isMerged) {
		return (
			<PaneFrame
				isGrowing
				title={workspaceTitle}
				trailing={mergedTrailingLabel()}
				isActive={isRailFocused}
			>
				{banner}
				{statusFits && statusRow}
				{body}
			</PaneFrame>
		);
	}

	return (
		<box flexDirection="column" width="100%" height="100%">
			<PaneFrame
				title={workspaceTitle}
				trailing={agentsLabel}
				isActive={isRailFocused}
			>
				{banner}
				{statusFits && statusRow}
				{agentRowElements()}
			</PaneFrame>
			<PaneFrame
				isGrowing
				title="rail"
				trailing={isListShown ? workspaceCountLabel : undefined}
				isActive={isRailFocused}
			>
				{body}
			</PaneFrame>
		</box>
	);
}

function sendResultMessage(
	result: SendToClaudeResult,
	targetSpace: string,
	text: string,
): string {
	switch (result) {
		case 'sent': {
			return `Agent: ${text}`;
		}

		case 'busy': {
			return `✗ Not sent: another send to ${targetSpace} is still running`;
		}

		case 'wrong-space': {
			return `✗ Not sent: ${targetSpace} is not shown yet`;
		}

		case 'no-session': {
			return `✗ Not sent: ${targetSpace} has no agent session`;
		}

		case 'exited': {
			return `✗ Not sent: ${targetSpace}'s agent has exited`;
		}

		case 'prompt': {
			return `✗ Not sent: ${targetSpace} is waiting on a prompt; answer it there`;
		}

		case 'draft': {
			return `✗ Not sent: ${targetSpace}'s composer has text that would be cleared`;
		}

		case 'no-composer': {
			return `✗ Not sent: ${targetSpace} has a dialog open`;
		}

		case 'unsubmitted': {
			return `✗ Not submitted: the text is in ${targetSpace}'s composer`;
		}

		case 'unconfirmed': {
			return `✗ Not confirmed: the text may be in ${targetSpace}'s composer`;
		}

		case 'failed': {
			return '✗ Failed to send to the agent';
		}

		case 'unavailable': {
			return `✗ Not sent: could not reach ${targetSpace}'s agent`;
		}
	}
}
