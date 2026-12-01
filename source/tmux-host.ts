// The tmux layout host: the rail in a `pappardelle-<repo>` session on the
// user's tmux server, with viewer panes split off it that attach to the
// space's sessions on the inner server.

import {spawnSync} from 'node:child_process';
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
import type {BackendEnv} from './backends.ts';
import {getRepoName} from './config.ts';
import type {LayoutInputs, LayoutPlan} from './layout-plan.ts';
import type {PaneWidth} from './layout-sizing.ts';
import {routeDrops} from './drop-routing.ts';
import {createLogger} from './logger.ts';
import {startupSessionEnvArgs, startupTrace} from './startup-trace.ts';
import {TUI_TMUX_DEPTH} from './status-report.ts';
import {
	attachOuterSession,
	closeCompanionSplitPanes,
	companionColumnWidth,
	companionSplitPaneIds,
	currentDefaultServerSession,
	defaultOuterTmuxRunner,
	defaultServerTmuxRunner,
	displayMessageInPaneAsync,
	enableTmuxControlClients,
	focusPane,
	forgetViewedSpace,
	getCurrentlyViewingSpace,
	installSousChefKey,
	killSession,
	newOuterSessionArgs,
	panePid,
	reconcilePaneLayout,
	sessionExists,
	setSpaceCompanionDragHandler,
	setSpaceCompanionWidth,
	setupPappardellLayout,
	showInViewers,
	syncCompanionSplits,
	takePendingSplitSync,
	watchStatusResync,
	watchTerminalFocus,
	type AsyncTmuxRunner,
	type PaneLayout,
} from './tmux.ts';
import type {WindowGeometry} from './tmux-geometry.ts';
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

const log = createLogger('tmux-host');

export type TmuxHostDeps = {
	env: BackendEnv;
	/** The rail's ready marker, which says whether a TUI still runs in its session. */
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
};

export type TmuxSessionDeps = {
	repo: string;
	closeLayout: CloseLayoutDeps;
	/** What a rerun after an install needs besides closing the layout. */
	relaunch: Omit<RestartOwnTuiDeps, keyof CloseLayoutDeps>;
	/** The rail process's pid as its pane started it, once read. */
	railPid: () => string | undefined;
	/** The companion width the config sets, which a shown space's own width replaces. */
	configuredCompanion: PaneWidth | null;
	/** The user's tmux server the rail's window is on. */
	socket: string | null;
	run?: AsyncTmuxRunner;
};

function exitCodeOf(result: ReturnType<typeof spawnSync>): number {
	if (result.error) {
		console.error(`Could not run tmux: ${result.error.message}`);
		return 1;
	}

	return result.status ?? 0;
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
			envArgs: startupSessionEnvArgs(),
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
		startupSessionEnvArgs(),
		launch.command,
	);
	outerDone?.();
	startupTrace.current?.finish('delegated');
	return {
		kind: 'delegated',
		exitCode: exitCodeOf(
			spawnSync('tmux', tmuxArgs, {stdio: 'inherit', env: process.env}),
		),
	};
}

function waitForKey(): void {
	spawnSync('bash', ['-c', 'read -rsn1 _ </dev/tty 2>/dev/null'], {
		stdio: 'inherit',
	});
}

export function tmuxLayoutHost(deps: TmuxHostDeps): LayoutHost {
	const {env} = deps;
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

			return env.tmux.socket || !launch.laidOut
				? {kind: 'inside'}
				: enterSession(launch, deps.tuiMarker);
		},

		async setup(inputs): Promise<SetupOutcome> {
			enableTmuxControlClients();
			const layout = await setupPappardellLayout();
			if (!layout) {
				return {
					kind: 'standalone',
					reason: 'Failed to set up tmux pane layout',
				};
			}

			let railPid: string | undefined;
			void panePid(layout.listPaneId).then(pid => {
				railPid = pid;
			});
			return {
				kind: 'ready',
				layout: tmuxLayoutSession(layout, {
					repo: getRepoName(),
					closeLayout: {
						currentSession: () => currentDefaultServerSession(process.env),
						killSession,
						layoutTmux: defaultOuterTmuxRunner,
						splitPanes: companionSplitPaneIds,
					},
					relaunch: {
						tmux: defaultServerTmuxRunner,
						repoStateRoot: DEFAULT_REPO_STATE_ROOT,
						print(line) {
							process.stdout.write(`\n${line}\n`);
						},
						waitForKey,
					},
					railPid: () => railPid,
					configuredCompanion: inputs.paneWidths.companion ?? null,
					socket: env.tmux.socket,
				}),
			};
		},

		popupAvailable() {
			return env.tmux.socket !== null;
		},

		statusReportDepth() {
			return env.tmux.socket ? TUI_TMUX_DEPTH : 0;
		},
	};
}

function planOf(
	geometry: WindowGeometry,
	layout: PaneLayout,
	stacked: boolean,
): LayoutPlan {
	const rail = geometry.panes.get(layout.listPaneId);
	const agent = geometry.panes.get(layout.agentViewerPaneId);
	const companionColumns = companionColumnWidth(geometry, layout);
	return {
		direction: stacked ? 'vertical' : 'horizontal',
		stacked,
		listWidth: rail?.cols ?? null,
		agentWidth: agent?.cols ?? null,
		companionWidth: companionColumns,
		listHeight: rail?.rows ?? null,
		agentHeight: agent?.rows ?? null,
		hasCompanion: companionColumns !== null,
	};
}

/** The rail's tmux window as one session the TUI shows spaces through. */
export function tmuxLayoutSession(
	initial: PaneLayout,
	deps: TmuxSessionDeps,
): LayoutSession {
	let layout = initial;
	let shownKey: string | null = null;
	const paneOf = (role: PaneRole): string =>
		role === 'rail'
			? layout.listPaneId
			: role === 'agent'
				? layout.agentViewerPaneId
				: layout.companionViewerPaneId;

	// The shown space's own companion width beats a dragged one, and a drag
	// while it applies is that space's to store.
	const spaceWidth = (inputs: LayoutInputs) => {
		const width = inputs.paneWidths.companion ?? null;
		return shownKey === null ||
			width === null ||
			width === deps.configuredCompanion
			? null
			: {key: shownKey, width};
	};

	const close = async () => {
		const pid = deps.railPid();
		// `pappardelle restart` reruns the TUI in this pane: closing the layout
		// would kill the session its replacement just started in.
		if (
			pid &&
			paneRespawned(layout.listPaneId, pid, deps.closeLayout.layoutTmux)
		)
			return {kind: 'done'} as const;
		closeTuiLayout(deps.repo, layout, deps.closeLayout);
		return {kind: 'done'} as const;
	};

	return {
		railRef: initial.listPaneId,

		async show(space, request) {
			shownKey = space.key;
			return showInViewers(layout, space.key, {
				signal: request.signal,
				run: deps.run,
				title: request.label ?? space.key,
				start: request.start,
				seedSplits: request.seedSplits,
			});
		},

		forget(space) {
			forgetViewedSpace(space.key);
		},

		async syncSplits(space): Promise<SyncOutcome> {
			if (!layout.companionViewerPaneId) return {kind: 'no-pane'};
			try {
				const synced = await syncCompanionSplits(layout, space.key, {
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
			await closeCompanionSplitPanes(deps.run);
			return {kind: 'done'};
		},

		async focus(role) {
			await focusPane(paneOf(role), deps.run);
			return {kind: 'done'};
		},

		async showMessage(role, message) {
			await displayMessageInPaneAsync(paneOf(role), message, deps.run);
			return {kind: 'done'};
		},

		async reconcile(zoomed, inputs): Promise<ReconcileOutcome> {
			setSpaceCompanionWidth(spaceWidth(inputs));
			try {
				const previous = layout;
				const reconciled = await reconcilePaneLayout(layout, zoomed, deps.run);
				if (reconciled.layout === layout) {
					const viewing = getCurrentlyViewingSpace();
					if (!zoomed && takePendingSplitSync() && viewing)
						await syncCompanionSplits(layout, viewing, {run: deps.run});
				} else {
					layout = reconciled.layout;
					// The new viewers show the space again, splits included.
					takePendingSplitSync();
				}

				return {
					kind: 'reconciled',
					rebuilt: reconciled.layout !== previous,
					dimensions: reconciled.dimensions,
					plan: planOf(reconciled.geometry, layout, reconciled.stacked),
					companionColumns: companionColumnWidth(reconciled.geometry, layout),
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
			const stopResync = watchStatusResync(layout.listPaneId, events.resync);
			setSpaceCompanionDragHandler(events.drag ?? null);
			return () => {
				stopFocus();
				stopResync();
				setSpaceCompanionDragHandler(null);
			};
		},

		companionWidth: {kind: 'adjustable'},

		close,

		async relaunch(command) {
			restartOwnTui(
				{
					repoName: deps.repo,
					paneId: layout.listPaneId,
					command,
					paneLayout: layout,
				},
				{...deps.closeLayout, ...deps.relaunch},
			);
			return {kind: 'done'};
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
