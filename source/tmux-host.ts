// The tmux layout host: the rail in a `pappardelle-<repo>` session on the
// user's tmux server, with viewer panes split off it that attach to the
// space's sessions on the inner server.

import type {
	EnterOutcome,
	LayoutHost,
	LayoutSession,
	PaneRole,
	ReconcileOutcome,
	SetupOutcome,
	SyncOutcome,
	TuiLaunch,
} from './backend-port.ts';
import {BACKEND_ENV_VAR} from './backend.ts';
import type {LayoutInputs} from './layout-plan.ts';
import {routeDrops} from './drop-routing.ts';
import {createLogger} from './logger.ts';
import {
	commandFailedMessage,
	exitCode,
	neverStarted,
	runProcessSync,
	type ProcessOutcome,
} from './subprocess.ts';
import {startupSessionEnvArgs, startupTrace} from './startup-trace.ts';
import {TUI_TMUX_DEPTH} from './status-report.ts';
import {
	attachOuterSession,
	closeCompanionSplitPanes,
	companionColumnWidth,
	companionSplitPaneIds,
	defaultOuterTmuxRunner,
	defaultServerTmuxRunner,
	displayMessageInPaneAsync,
	dropDraggedWidths,
	connectTmuxControlClients,
	focusPane,
	forgetViewedSpace,
	getCurrentlyViewingSpace,
	installSousChefKey,
	killSession,
	newOuterSessionArgs,
	panePid,
	paneSession,
	parkingSession,
	prepareCompanionGraphics,
	removeStaleParking,
	reconcilePaneLayout,
	sessionExists,
	setSpaceCompanionDragHandler,
	setSpaceCompanionWidth,
	setupPappardellLayout,
	showInViewers,
	syncCompanionSplits,
	takePendingSplitSync,
	watchAgentViewerSize,
	watchStatusResync,
	watchTerminalFocus,
	type AsyncTmuxRunner,
	tmuxViewer,
	watchAgentReplaced,
	type PaneLayout,
	type TmuxSpaces,
	type TmuxViewer,
} from './tmux.ts';
import type {TmuxPlace} from './tmux-runtime.ts';
import {
	readTmuxVersion,
	tmuxTooOldMessage,
	tmuxVersionTooOld,
} from './tmux-version.ts';
import {
	closeTuiLayout,
	paneRespawned,
	restartOwnTui,
	reviveTui,
	tuiSessionNames,
	type CloseLayoutDeps,
	type RestartOwnTuiDeps,
} from './tui-sessions.ts';
import {
	DEFAULT_REPO_STATE_ROOT,
	isTuiDead,
	type TuiMarkerDao,
} from './tui-marker.ts';
import {tmuxArgv} from './tmux-argv.ts';

const log = createLogger('tmux-host');

export type TmuxHostDeps = {
	spaces: TmuxSpaces;
	/** The tmux server and pane this process runs in. */
	place: TmuxPlace;
	/** The rail's ready marker, which says whether a TUI still runs in its session. */
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	repo: string;
};

export type TmuxSessionDeps = {
	viewer: TmuxViewer;
	repo: string;
	closeLayout: CloseLayoutDeps;
	/** What a rerun after an install needs besides closing the layout. */
	relaunch: Omit<RestartOwnTuiDeps, keyof CloseLayoutDeps>;
	/** The pid the rail's pane started, or undefined when tmux did not say. */
	railPid: string | undefined;
	/** The user's tmux server the rail's window is on. */
	socket: string | null;
	run?: AsyncTmuxRunner;
};

function exitCodeOf(result: ProcessOutcome): number {
	if (neverStarted(result)) {
		console.error(
			`Could not run tmux: ${commandFailedMessage('tmux', [], result)}`,
		);
		return 1;
	}

	return exitCode(result) ?? 0;
}

/**
 * The env the rail's own session runs its command with. A server that already
 * runs gives a new session its own env, not this process's, so the backend
 * this process resolved is passed on, as a `PAPPARDELLE_BACKEND` set for one
 * run must hold for the rail it starts.
 */
export function outerSessionEnvArgs(): string[] {
	return [...startupSessionEnvArgs(), '-e', `${BACKEND_ENV_VAR}=tmux`];
}

/**
 * Outside tmux, the rail runs in its repo's own session: an existing one is
 * attached (its dead TUI rerun first), else one is made around `launch`.
 */
function enterSession(
	launch: TuiLaunch,
	tuiMarker: Pick<TuiMarkerDao, 'read'>,
): EnterOutcome {
	const outerDone = startupTrace.current?.begin('outer-bootstrap');
	let existing = tuiSessionNames(launch.repo).find(name => sessionExists(name));
	if (existing !== undefined && isTuiDead(tuiMarker)) {
		const revived = reviveTui({
			session: existing,
			command: launch.command,
			cwd: launch.cwd,
			envArgs: outerSessionEnvArgs(),
			markerPaneId: tuiMarker.read()?.paneId ?? null,
		});
		// The session is created again instead, which can race the server's
		// exit when it was the server's last session.
		if (!revived.ok) {
			log.warn(`Could not restart the TUI in ${existing}: ${revived.reason}`);
			killSession(existing);
			existing = undefined;
		}
	}

	if (launch.resumeReport) process.stdout.write(launch.resumeReport);
	if (existing !== undefined) {
		outerDone?.();
		startupTrace.current?.finish('delegated');
		return {
			kind: 'delegated',
			exitCode: exitCodeOf(attachOuterSession(existing)),
		};
	}

	const tmuxArgs = newOuterSessionArgs(
		launch.repo,
		outerSessionEnvArgs(),
		launch.command,
	);
	outerDone?.();
	startupTrace.current?.finish('delegated');
	return {
		kind: 'delegated',
		exitCode: exitCodeOf(
			runProcessSync('tmux', tmuxArgv(tmuxArgs), {
				stdin: 'inherit',
				output: 'inherit',
			}),
		),
	};
}

function waitForKey(): void {
	runProcessSync('bash', ['-c', 'read -rsn1 _ </dev/tty 2>/dev/null'], {
		stdin: 'inherit',
		output: 'inherit',
	});
}

export function tmuxLayoutHost(deps: TmuxHostDeps): LayoutHost {
	const {place} = deps;
	const viewer = tmuxViewer(deps.spaces);
	return {
		async enter(launch) {
			// Checked before the session is made, where the message stays on
			// screen; inside the new session it would vanish with the pane.
			const versionDone = startupTrace.current?.begin('tmux-version');
			const version = await readTmuxVersion();
			versionDone?.();
			if (version && tmuxVersionTooOld(version.version)) {
				return {
					kind: 'refused',
					message: tmuxTooOldMessage(version).join('\n'),
				};
			}

			return place.socket || !launch.laidOut
				? {kind: 'inside'}
				: enterSession(launch, deps.tuiMarker);
		},

		async setup(inputs): Promise<SetupOutcome> {
			connectTmuxControlClients(deps.spaces.innerSocket);
			// The viewer frames start with the layout, and their command line
			// says whether the terminal reads image files.
			await prepareCompanionGraphics(viewer);
			// Known before the layout is handed out: read later, it could be the
			// pid of a restart's TUI in the same pane.
			const [layout, railPid] = await Promise.all([
				setupPappardellLayout(viewer, inputs),
				place.pane ? panePid(place.pane) : undefined,
			]);
			void removeStaleParking();
			if (!layout) {
				return {
					kind: 'standalone',
					reason: 'Failed to set up tmux pane layout',
				};
			}

			if (place.pane && railPid === undefined)
				log.warn(
					"tmux did not name the rail pane's pid; a restart may end its own new session",
				);

			return {
				kind: 'ready',
				layout: tmuxLayoutSession(layout, {
					viewer,
					repo: deps.repo,
					closeLayout: {
						currentSession: () =>
							place.onDefault && place.pane
								? paneSession(place.pane, defaultServerTmuxRunner)
								: null,
						killSession,
						layoutTmux: defaultOuterTmuxRunner,
						splitPanes: () => companionSplitPaneIds(viewer),
						parkingSession,
					},
					relaunch: {
						tmux: defaultServerTmuxRunner,
						repoStateRoot: DEFAULT_REPO_STATE_ROOT,
						print(line) {
							process.stdout.write(`\n${line}\n`);
						},
						waitForKey,
					},
					railPid,
					socket: place.socket,
				}),
			};
		},

		popupAvailable() {
			return place.socket !== null;
		},

		statusReportDepth() {
			return place.socket ? TUI_TMUX_DEPTH : 0;
		},

		dropDraggedWidths() {
			dropDraggedWidths(viewer);
		},

		companionWidth: {kind: 'adjustable'},
	};
}

/** The rail's tmux window as one session the TUI shows spaces through. */
export function tmuxLayoutSession(
	initial: PaneLayout,
	deps: TmuxSessionDeps,
): LayoutSession {
	const {viewer} = deps;
	let layout = initial;
	let shownKey: string | null = null;
	let stopAgentSize: (() => void) | null = null;
	const paneOf = (role: PaneRole): string =>
		role === 'rail'
			? layout.listPaneId
			: role === 'agent'
				? layout.agentViewerPaneId
				: layout.companionViewerPaneId;

	// The shown space's own companion width beats a dragged one, and a drag
	// while it applies is that space's to store.
	const spaceWidth = ({spaceCompanionWidth: width}: LayoutInputs) =>
		shownKey === null || width === null ? null : {key: shownKey, width};

	const close = async () => {
		// `pappardelle restart` reruns the TUI in this pane: closing the layout
		// would kill the session its replacement just started in.
		if (
			deps.railPid &&
			paneRespawned(
				layout.listPaneId,
				deps.railPid,
				deps.closeLayout.layoutTmux,
			)
		)
			return {kind: 'done'} as const;
		closeTuiLayout(deps.repo, layout, deps.closeLayout);
		return {kind: 'done'} as const;
	};

	return {
		railRef: initial.listPaneId,

		async show(space, request) {
			shownKey = space.key;
			return showInViewers(viewer, layout, space.key, {
				signal: request.signal,
				run: deps.run,
				title: request.label ?? space.key,
				start: request.start,
				started: request.started,
			});
		},

		forget(space) {
			forgetViewedSpace(viewer, space.key);
		},

		async syncSplits(space): Promise<SyncOutcome> {
			if (!layout.companionViewerPaneId) return {kind: 'no-pane'};
			try {
				const synced = await syncCompanionSplits(viewer, layout, space.key, {
					run: deps.run,
				});
				return {kind: synced};
			} catch (error) {
				log.warn(
					`Failed to show the companion splits of ${space.key}`,
					error instanceof Error ? error : undefined,
				);
				return {kind: 'failed', reason: String(error)};
			}
		},

		async closeSplits() {
			await closeCompanionSplitPanes(viewer, deps.run);
			return {kind: 'done'};
		},

		async focus(role) {
			await focusPane(paneOf(role), deps.run);
			return {kind: 'done'};
		},

		async showMessage(role, message) {
			await displayMessageInPaneAsync(viewer, paneOf(role), message, deps.run);
			return {kind: 'done'};
		},

		async reconcile(zoomed, inputs): Promise<ReconcileOutcome> {
			setSpaceCompanionWidth(viewer, spaceWidth(inputs));
			try {
				const previous = layout;
				const reconciled = await reconcilePaneLayout(
					viewer,
					layout,
					zoomed,
					deps.run,
					inputs,
				);
				if (reconciled.layout === layout) {
					const viewing = getCurrentlyViewingSpace(viewer);
					if (!zoomed && takePendingSplitSync(viewer) && viewing)
						await syncCompanionSplits(viewer, layout, viewing, {run: deps.run});
				} else {
					layout = reconciled.layout;
					// The viewer it watched is gone.
					if (stopAgentSize) {
						stopAgentSize();
						stopAgentSize = watchAgentViewerSize(
							viewer,
							layout.agentViewerPaneId,
							deps.run,
						);
					}

					// The new viewers show the space again, splits included.
					takePendingSplitSync(viewer);
				}

				const companionColumns = companionColumnWidth(
					reconciled.geometry,
					layout,
				);
				return {
					kind: 'reconciled',
					rebuilt: reconciled.layout !== previous,
					dimensions: reconciled.dimensions,
					// A relayout never brings back a companion pane that was closed.
					plan:
						companionColumns === null
							? {...reconciled.plan, companionWidth: null, hasCompanion: false}
							: reconciled.plan,
					companionColumns,
				};
			} catch (error) {
				return {
					kind: 'failed',
					reason: error instanceof Error ? error.message : String(error),
				};
			}
		},

		watch(events) {
			const stopFocus = watchTerminalFocus(layout.listPaneId, events.focus);
			const stopResync = watchStatusResync(layout.listPaneId, () => {
				events.resync();
				events.relayout?.();
			});
			stopAgentSize = watchAgentViewerSize(
				viewer,
				layout.agentViewerPaneId,
				deps.run,
			);
			const stopReplaced = watchAgentReplaced(
				viewer,
				() => events.agentReplaced?.(),
				deps.run,
			);
			setSpaceCompanionDragHandler(viewer, events.drag ?? null);
			return () => {
				stopReplaced();
				stopFocus();
				stopResync();
				stopAgentSize?.();
				stopAgentSize = null;
				setSpaceCompanionDragHandler(viewer, null);
			};
		},

		companionWidth: {kind: 'adjustable'},

		close,

		async relaunch(command) {
			await restartOwnTui(
				{
					repoName: deps.repo,
					paneId: layout.listPaneId,
					command,
					paneLayout: layout,
				},
				{...deps.closeLayout, ...deps.relaunch},
			);
			return {kind: 'rerun'};
		},

		async bindSousChefKey(key, command) {
			await installSousChefKey(layout.listPaneId, key, command, deps.run);
			return key === null ? {kind: 'cleared'} : {kind: 'bound'};
		},

		routeDrops(renderer) {
			if (deps.socket)
				routeDrops(renderer, {
					socket: deps.socket,
					paneId: layout.listPaneId,
					isFocused: true,
				});
		},
	};
}
