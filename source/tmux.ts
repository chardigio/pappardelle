// Tmux session attachment for pappardelle
// Attaches to existing agent-STA-XXX and companion-STA-XXX sessions created by idow
import {homedir} from 'node:os';
import {join} from 'node:path';
import {
	readProcess,
	runProcess,
	runProcessSync,
	succeeded,
	type ProcessOutcome,
} from './subprocess.ts';
import {
	answeredStdout,
	readTmux,
	refusedWith,
	tmuxFailedMessage,
	tmuxFailure,
	tmuxResult,
	tmuxStdout,
	type TmuxResult,
} from './tmux-result.ts';
import {tmuxArgv} from './tmux-argv.ts';

export type AsyncTmuxRunner = (args: string[]) => Promise<TmuxResult>;

// The command that starts a tmux server sets the server's working directory.
// Started from a worktree that is later removed, tmux next-3.9 starts every
// later session in that deleted directory, even with -c.
export const TMUX_SERVER_CWD = homedir();

/** How long tmux has to answer a command list before it reads as timed out. */
type TmuxTimeout = (args: readonly string[]) => number;

const tmuxTimeoutMs: TmuxTimeout = args =>
	args.includes('new-session') || args.includes('wait-for') ? 10_000 : 5000;

/** Runs each command list as a `tmux` process of its own. */
export function tmuxProcessRunner(
	timeoutMs: TmuxTimeout = tmuxTimeoutMs,
): AsyncTmuxRunner {
	return async args =>
		tmuxResult(
			await runProcess('tmux', tmuxArgv(args), {
				cwd: TMUX_SERVER_CWD,
				timeoutMs: timeoutMs(args),
			}),
		);
}

// One control-mode client per tmux server, keyed by the socket flags a call
// carries. A server that refuses one, or that one could crash, is left to
// processes.
const controlClients = new Map<string, Promise<TmuxControlClient | null>>();
let controlClientsEnabled = false;

/**
 * Send this process's tmux commands over long-lived control-mode clients
 * instead of a `tmux` process each, on servers that are safe to connect one
 * to. For the TUI, which sends them for as long as it runs; a one-shot
 * subcommand has nothing to gain from a second client.
 */
export function enableTmuxControlClients(): void {
	controlClientsEnabled = true;
}

/**
 * Enables control clients and connects to the rail's own server and the inner
 * one at once, as each first has to say its version.
 */
export function connectTmuxControlClients(innerSocket: string): void {
	enableTmuxControlClients();
	void controlClient([]);
	void controlClient(innerTmuxArgs([], innerSocket));
}
const CONTROL_FLAGS = 'ignore-size,no-output';

async function controlClient(
	server: string[],
): Promise<TmuxControlClient | undefined> {
	if (!controlClientsEnabled) return undefined;
	const key = server.join(' ');
	let connecting = controlClients.get(key);
	if (!connecting) {
		connecting = connectControlClient(server);
		controlClients.set(key, connecting);
	}

	const client = await connecting;
	return client?.usable ? client : undefined;
}

async function connectControlClient(
	server: string[],
): Promise<TmuxControlClient | null> {
	const pane = process.env['TMUX_PANE'];
	if (server.length === 0 && !(process.env['TMUX'] && pane)) return null;
	const running = await readTmuxVersion(server);
	if (!running || !controlClientSafe(running.version)) {
		log.info(
			`No control client for the ${server.join(' ') || "rail's own"} tmux server (version ${running?.version ?? 'unknown'}): running a tmux process per command`,
		);
		return null;
	}

	// The rail's own session is there to join on its server. Any other
	// server gets a session that lasts exactly as long as this client.
	const session = `pappardelle-control-${process.pid}`;
	return new TmuxControlClient(
		server.length === 0
			? ['-C', 'attach-session', '-f', CONTROL_FLAGS, '-t', pane!]
			: [
					...server,
					'-C',
					'new-session',
					'-f',
					CONTROL_FLAGS,
					'-s',
					session,
					'tail -f /dev/null',
					';',
					'set-option',
					'-t',
					exactSessionTarget(session),
					'destroy-unattached',
					'on',
				],
		{cwd: TMUX_SERVER_CWD},
	);
}

/**
 * Sends each command list over its server's control client once they are
 * enabled, else as a `tmux` process.
 */
export function tmuxRunner(
	timeoutMs: TmuxTimeout = tmuxTimeoutMs,
): AsyncTmuxRunner {
	const runTmuxProcess = tmuxProcessRunner(timeoutMs);
	return async args => {
		const hasSocket = args[0] === '-L' || args[0] === '-S';
		const server = hasSocket ? args.slice(0, 2) : [];
		const command = controlCommandLine(hasSocket ? args.slice(2) : args);
		const client =
			command === undefined ? undefined : await controlClient(server);
		if (!client) return runTmuxProcess(args);
		let timedOut = false;
		// A client that stops answering is not asked again, and every command
		// waiting on it times out with this one.
		const timer = setTimeout(() => {
			timedOut = true;
			client.stop(new ControlClientTimedOut('tmux did not answer in time'));
		}, timeoutMs(args));
		try {
			return await client.run(command!);
		} catch (error) {
			// A tmux too old for the client's flags refuses it after the first
			// commands are already queued.
			if (!timedOut && error instanceof ControlClientNeverStarted)
				return await runTmuxProcess(args);
			return {
				status: null,
				noStatus:
					timedOut || error instanceof ControlClientTimedOut
						? {
								kind: 'timed-out',
								timeoutMs: timeoutMs(args),
								stdout: '',
								stderr: '',
							}
						: {kind: 'control-closed'},
			};
		} finally {
			clearTimeout(timer);
		}
	};
}

const runTmux = tmuxRunner();
import {isPidAlive} from './file-lock.ts';
import {hangUpSession} from './process-tree.ts';
import {
	DEFAULT_RESOLVED_AGENT_PROFILE,
	checkAgentProfile,
	type ConfigLoad,
	getNamedAgentProfile,
	getSpaceAgentProfile,
	getListLayout,
	getPaneWidths,
	type PappardelleConfig,
	type ResolvedAgentProfile,
} from './config.ts';
import {AGENT_NAME_FALLBACK, agentDisplayName} from './config-launch-flags.ts';
import {
	buildShellLaunchArgs,
	companionLaunch,
	ensuredRunning,
	launchArgv,
	reportHeldBack,
	type LaunchContext,
} from './agent-launch.ts';
import type {
	EnsureOutcome,
	KillOutcome,
	PreparedLaunch,
	ShowOutcome,
	SpaceStart,
	StartPolicy,
} from './backend-port.ts';
import {
	FRAME_GRAPHICS_FILES_FLAG,
	drawsKittyGraphics,
	graphicsEnvironmentArgs,
	isRemoteTerminal,
	type OuterTerminal,
} from './companion-graphics-env.ts';
import {
	MAIN_PANE,
	SPLIT_LIST_FORMAT,
	owningCompanionSession,
	parseCompanionListing,
	splitOptionArgs,
	companionLayout,
	type CompanionLayout,
	type SplitPlacement,
	splitSessionName,
	splitSignature,
	type SplitSessionListing,
	type CompanionSplit,
	type SplitDirection,
} from './companion-splits.ts';
import {createLogger} from './logger.ts';
import type {RepoOfProcess} from './space-target.ts';
import type {ConfigRepository} from './config-repository.ts';
import {
	ControlClientNeverStarted,
	ControlClientTimedOut,
	TmuxControlClient,
	controlCommandLine,
	quoteTmuxArgument,
} from './tmux-control.ts';
import {
	CLIENT_TTY_OPTION,
	FRAME_COMMAND_OPTION,
	PANE_FRAME_SIZE,
	PANE_TITLE_OPTION,
	frameReadyChannel,
	frameStartedChannel,
} from './pane-frame-options.ts';
import {internalEntryCommand} from './runtime.ts';
import {startupTrace} from './startup-trace.ts';
import {
	paneGeometryArgs,
	parseWindowGeometry,
	paneGeometry,
	type PaneGeometry,
	type WindowGeometry,
} from './tmux-geometry.ts';
import {sameFile} from './same-file.ts';
import {tmuxFormatLiteral} from './tmux-format.ts';
import {shellQuote} from './shell-quote.ts';
import {
	BEFORE_TMUX_3_6,
	controlClientSafe,
	readTmuxVersion,
} from './tmux-version.ts';
import {listOpenSpaces, type SpaceRegistryDao} from './space-registry.ts';
import type {StateDaos} from './state-daos.ts';
import type {AgentSessionsDao} from './agent-sessions.ts';
import type {SpaceStateDao} from './space-state.ts';
import {
	legacyAgentSession,
	sessionPrefix,
	tmuxSessionRepo,
	type ProtectedSessions,
	SESSION_KINDS,
	type SpaceIdentity,
	type SpaceIdentityDao,
	type SpaceSessionNames,
} from './space-identity.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {MIN_CLAUDE_WIDTH, type PaneWidth} from './layout-sizing.ts';
import {
	DEFAULT_GEOMETRY,
	planLayout,
	type LayoutInputs,
	type PlannedLayout,
} from './layout-plan.ts';
import {nextSizeOverride, type WindowSize} from './pane-drag.ts';
import {ttyLeaderInFront} from './proxied-program.ts';
import {statusTmuxArgs} from './program-status-monitor.ts';
import type {ResumePane} from './program-resume.ts';
import {
	expiredFrames,
	nextExpiry,
	shareFrames,
	type ParkedFrame,
	type SplitFrame,
} from './split-frame-pool.ts';
import {
	launchFiles,
	type PaneLaunch,
	type PaneLaunchFiles,
} from './resume-launch.ts';
import type {SplitArrangement} from './resume-records-sqlite.ts';
import {ResumePanes} from './resume-panes.ts';
import {forgetClosedSpace} from './space-cleanup.ts';

const log = createLogger('tmux');

/** What tmux.ts reads to find a space's sessions and start its programs. */
export type TmuxSpaces = {
	daos: Pick<
		StateDaos,
		| 'registry'
		| 'spaceState'
		| 'spaceIdentities'
		| 'programStatus'
		| 'resumeRecords'
		| 'stateDir'
		| 'dbPath'
	>;
	resumePanes: ResumePanes;
	config: Pick<ConfigRepository, 'current'>;
	checkout: RepoOfProcess;
	/** The tmux server the spaces' sessions run on. */
	innerSocket: string;
};

export function tmuxSpaces(from: Omit<TmuxSpaces, 'resumePanes'>): TmuxSpaces {
	return {...from, resumePanes: new ResumePanes(from.daos)};
}

/**
 * Replace the program of a running companion pane. respawn-pane keeps the
 * pane's pipe open, so the old monitor's pipe is closed first and a new one
 * started with the new program's token. A replaced pane restores nothing,
 * and its records go once it runs the new program.
 */
export async function respawnCompanionPane(
	spaces: TmuxSpaces,
	identity: SpaceIdentity,
	pane: ResumePane,
	paneId: string,
	command: string,
	runner: SendTmuxRunner,
	arrangement?: SplitArrangement,
): Promise<TmuxResult> {
	const launch = await spaces.resumePanes.prepare(
		identity,
		pane,
		identity.worktreePath,
		false,
	);
	const respawn = [
		'respawn-pane',
		'-k',
		'-t',
		paneId,
		// #{session_path} keeps the command in the worktree even after the user
		// has cd'd elsewhere in the pane.
		'-c',
		'#{session_path}',
		...companionLaunchArgs(command, launchFiles(launch)),
	];
	const result = await runner(
		launch
			? [
					'pipe-pane',
					'-t',
					paneId,
					';',
					...respawn,
					';',
					...spaces.resumePanes.monitorPipeArgs(
						identity.key,
						identity.repo,
						paneId,
						launch,
					),
				]
			: respawn,
	);
	void spaces.resumePanes.finish(
		identity,
		launch,
		result.status === 0,
		arrangement && {...arrangement, command},
	);
	return result;
}

const reportedUnknown = new Set<string>();

/**
 * A space's stored identity, or null after logging why it has none. Callers
 * then fail the way they do when the space's session is missing.
 */
export function storedIdentity(
	identities: Pick<SpaceIdentityDao, 'get'>,
	issueKey: string,
): SpaceIdentity | null {
	const lookup = identities.get(issueKey);
	if (lookup.kind === 'identity') return lookup.identity;
	if (lookup.kind === 'unknown') logUnknownIdentity(issueKey);
	else
		log.warn(
			`Could not read the stored identity of ${issueKey}`,
			lookup.error instanceof Error ? lookup.error : undefined,
		);
	return null;
}

function logUnknownIdentity(issueKey: string): void {
	// The rail asks again on every refresh.
	if (!reportedUnknown.has(issueKey))
		log.warn(`No stored identity for ${issueKey}`);
	reportedUnknown.add(issueKey);
}

function sessionNamesOf(identity: SpaceIdentity): SpaceSessionNames {
	return {
		agent: identity.tmux.agentSession,
		companion: identity.tmux.companionSession,
	};
}

/** A space's stored session names, or null when it has none. */
export function spaceSessionNames(
	identities: Pick<SpaceIdentityDao, 'get'>,
	issueKey: string,
): SpaceSessionNames | null {
	const identity = storedIdentity(identities, issueKey);
	return identity && sessionNamesOf(identity);
}

/**
 * Prefix `['-L', innerSocket, ...]` onto a tmux argv. Every inner-session
 * call site must route through this helper so the -L flag can't be forgotten.
 */
export function innerTmuxArgs(
	args: readonly string[],
	innerSocket: string,
): string[] {
	return statusTmuxArgs([...args], innerSocket);
}

/** The rail's tmux window: its own pane and the two viewer panes split off it. */
export type PaneLayout = {
	listPaneId: string;
	agentViewerPaneId: string;
	/** Empty in the stacked layout, which has no companion viewer. */
	companionViewerPaneId: string;
};

/** The rail's viewer panes: what they show, and how wide the user made them. One per TUI. */
export type TmuxViewer = {
	spaces: TmuxSpaces;
	currentlyViewingSpace: string | null;
	/**
	 * The space the viewers last showed. Unlike `currentlyViewingSpace` it is
	 * kept while a show runs and when one is cut short.
	 */
	lastShownSpace: string | null;
	/** Settles, and never rejects, once the last show asked for has ended. */
	showing: Promise<unknown>;
	/** Whether each pane has a nested tmux client, rather than just a shell. */
	agentViewerHasClient: boolean;
	companionViewerHasClient: boolean;
	/** Their clients' ttys, for fast client switching. */
	agentViewerTty: string | null;
	companionViewerTty: string | null;
	viewerPaneIds: string | null;
	/**
	 * Side-pane widths the user set by hand, or null while the configured or
	 * derived width still applies.
	 *
	 * Never stored: STA-2040 asks for the choice to hold for the rest of the
	 * session and for every new pappardelle to open at the default.
	 * `rebuildLayout` must not clear them, because crossing the narrow/wide
	 * threshold and coming back is not the user changing their mind.
	 */
	railWidthOverride: number | null;
	companionWidthOverride: number | null;
	/**
	 * The selected space's own companion width, set by `pappardelle companion
	 * width`, or null when the space has none. It beats the drag override and
	 * the config. A hand-drag while it applies changes this width, and is handed
	 * to `onSpaceCompanionDrag` to store, instead of becoming the session-wide
	 * drag override.
	 */
	spaceCompanionWidth: {key: string; width: PaneWidth} | null;
	onSpaceCompanionDrag: ((key: string, columns: number) => void) | null;
	/**
	 * Window size and measured side-pane widths at the end of the previous
	 * relayout.
	 *
	 * Together they let `nextSizeOverride` separate a window resize from a
	 * hand-drag of a pane border. Measured, not requested, so tmux rounding never
	 * reads as a drag.
	 */
	lastWindowSize: WindowSize | null;
	lastRailWidth: number | null;
	lastCompanionWidth: number | null;
	/** Panes whose frame host started with the pane and has no program yet. */
	awaitingFrames: Set<string>;
	/**
	 * Companion viewer panes that have closed: the shell left in one after its
	 * program ends can be exited. The layout still names the pane until it is
	 * rebuilt, and a workspace then has only its agent to show.
	 */
	closedCompanionPanes: Set<string>;
	shownSplits: ShownSplit[];
	shownSplitSignature: string | null;
	/** How many cells across the grid on screen is. */
	shownGridColumns: number | null;
	/** The space whose splits are shown. */
	shownSplitsSpace: string | null;
	splitSizesWindow: WindowSize | null;
	splitSizesColumn: number | null;
	splitSyncPending: boolean;
	/** Most recently parked first. */
	parkedFrames: ParkedFrame[];
	parkedExpiry: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Whether this TUI's terminal reads image uploads from files. Each frame is
	 * told on its command line, as asking tmux from twelve frames starting at
	 * once took them seconds.
	 */
	terminalReadsFiles: boolean;
};

export function tmuxViewer(spaces: TmuxSpaces): TmuxViewer {
	return {
		spaces,
		currentlyViewingSpace: null,
		lastShownSpace: null,
		showing: Promise.resolve(),
		agentViewerHasClient: false,
		companionViewerHasClient: false,
		agentViewerTty: null,
		companionViewerTty: null,
		viewerPaneIds: null,
		railWidthOverride: null,
		companionWidthOverride: null,
		spaceCompanionWidth: null,
		onSpaceCompanionDrag: null,
		lastWindowSize: null,
		lastRailWidth: null,
		lastCompanionWidth: null,
		awaitingFrames: new Set(),
		closedCompanionPanes: new Set(),
		shownSplits: [],
		shownSplitSignature: null,
		shownGridColumns: null,
		shownSplitsSpace: null,
		splitSizesWindow: null,
		splitSizesColumn: null,
		splitSyncPending: false,
		parkedFrames: [],
		parkedExpiry: undefined,
		terminalReadsFiles: false,
	};
}

/** A `pane_widths` edit replaces what the user dragged: the next layout uses the config's widths. */
export function dropDraggedWidths(viewer: TmuxViewer): void {
	viewer.railWidthOverride = null;
	viewer.companionWidthOverride = null;
	// A drag no relayout has seen yet would be taken for a new one.
	viewer.lastWindowSize = null;
	viewer.lastRailWidth = null;
	viewer.lastCompanionWidth = null;
}

export function setSpaceCompanionWidth(
	viewer: TmuxViewer,
	value: {key: string; width: PaneWidth} | null,
): void {
	viewer.spaceCompanionWidth = value;
}

export function setSpaceCompanionDragHandler(
	viewer: TmuxViewer,
	handler: ((key: string, columns: number) => void) | null,
): void {
	viewer.onSpaceCompanionDrag = handler;
}

/**
 * Check if running inside tmux
 */
export function isInTmux(): boolean {
	return Boolean(process.env['TMUX']);
}

/**
 * A tmux target that only matches a session with exactly this name. A bare
 * name falls back to prefix matching when no session has it exactly, so a
 * lookup or kill for STA-1 would hit STA-12, and `pappardelle-pappa` would hit
 * `pappardelle-pappa-chex`. The trailing `:` ends the session part, so a `.` in
 * the repo name is not read as a window or pane separator.
 */
export function exactSessionTarget(sessionName: string): string {
	return `=${sessionName}:`;
}

/**
 * Check if a tmux session exists on the default socket. Used for the outer
 * `pappardelle-{repo}` session. Do not call for per-issue claude/companion
 * sessions — those live on the inner socket.
 *
 * The name is matched exactly: tmux otherwise falls back to a prefix match,
 * and the default-terminal launcher's viewer sessions share this socket.
 */
export function sessionExists(sessionName: string): boolean {
	const result = defaultOuterTmuxRunner([
		'has-session',
		'-t',
		exactSessionTarget(sessionName),
	]);
	return result.status === 0;
}

/**
 * The `respawn-pane` command for a viewer pane: the frame host running
 * `command`, then a login shell, inside the pane's frame. Starting it as the
 * pane's process rather than typing it keeps it out of the user's shell
 * history. `-k` kills the previous process, including any nested client
 * attached there. The client tty the previous host published is cleared first
 * so the rail never switches a client that is gone.
 */
function viewerRespawnArgs(
	viewer: TmuxViewer,
	paneId: string,
	command: string,
	title?: string,
): string[] {
	return [
		'set-option',
		'-p',
		'-u',
		'-t',
		paneId,
		CLIENT_TTY_OPTION,
		';',
		'respawn-pane',
		'-k',
		'-t',
		paneId,
		frameHostCommand(viewer, command, title),
	];
}

/**
 * The pane command for a viewer pane created before the rail knows what it
 * will show. The frame host's start-up, the longest part of bringing a viewer
 * up, then overlaps everything between pane setup and the first attachment.
 */
function awaitingFrameCommand(viewer: TmuxViewer, title: string): string {
	return [
		...internalEntryCommand('--internal-pane-frame', 'pane-frame-cli'),
		...frameGraphicsFlags(viewer),
		'--title',
		title,
		'--await',
	]
		.map(value => shellQuote(value))
		.join(' ');
}

/** `paneId` was created running `awaitingFrameCommand`. Exported for tests. */
export function registerAwaitingFrame(
	viewer: TmuxViewer,
	paneId: string,
): void {
	viewer.awaitingFrames.add(paneId);
}

/**
 * Start `command` in a viewer pane's frame. A frame that started with its
 * pane is already waiting for exactly this; any other pane is respawned.
 */
function viewerStartArgs(
	viewer: TmuxViewer,
	paneId: string,
	command: string,
	title?: string,
): string[] {
	if (!viewer.awaitingFrames.delete(paneId))
		return viewerRespawnArgs(viewer, paneId, command, title);
	// The frame takes its title from the window title its program sets.
	const titled =
		title === undefined
			? ''
			: `printf '\\033]2;%s\\033\\\\' ${shellQuote(title)}; `;
	return [
		'set-option',
		'-p',
		'-t',
		paneId,
		FRAME_COMMAND_OPTION,
		`${titled}${command}`,
		';',
		'wait-for',
		'-S',
		frameReadyChannel(paneId),
	];
}

/**
 * The shell command a viewer pane runs: the frame host around `command`, then
 * a login shell. A split's pane has no shell after it, so the pane closes
 * when the split's session ends instead of leaving a shell of no space.
 */
function frameHostCommand(
	viewer: TmuxViewer,
	command: string,
	title?: string,
	then: 'shell' | 'close' = 'shell',
): string {
	return [
		...internalEntryCommand('--internal-pane-frame', 'pane-frame-cli'),
		...frameGraphicsFlags(viewer),
		...(title === undefined ? [] : ['--title', title]),
		'--',
		'/bin/sh',
		'-c',
		then === 'shell' ? `${command}; exec "$SHELL" -l` : command,
	]
		.map(value => shellQuote(value))
		.join(' ');
}

function nestedAttachCommand(session: string, innerSocket: string): string {
	return [
		'tmux',
		...tmuxArgv(
			innerTmuxArgs(['attach', '-t', exactSessionTarget(session)], innerSocket),
		),
	]
		.map(value => shellQuote(value))
		.join(' ');
}

function viewerMessageCommand(message: string): string {
	return message ? `clear; printf '%s\\n' ${shellQuote(message)}` : 'clear';
}

// Selecting a space already tries to start its agent and companion, so
// reaching this means the start failed, and the reason was logged to the
// rail's error list.
function viewerNoSessionCommand(
	issueKey: string,
	program: 'agent' | 'companion',
): string {
	const format =
		`\\n  \\033[1m%s\\033[0;2m has no ${program} running\\033[0m\\n\\n` +
		'  \\033[1;7m e \\033[0;2m in the rail shows why\\033[0m\\n\\n';
	return `clear; printf ${shellQuote(format)} ${shellQuote(issueKey)}`;
}

const AGENT_PANE_TITLE = AGENT_NAME_FALLBACK;
const COMPANION_FRAME_TITLE = 'companion';

function paneTitleArgs(paneId: string, title: string): string[] {
	return ['set-option', '-p', '-t', paneId, PANE_TITLE_OPTION, title];
}

function viewerTitleArgs(
	agentViewerPaneId: string,
	companionViewerPaneId: string,
): string[] {
	const args = paneTitleArgs(agentViewerPaneId, AGENT_PANE_TITLE);
	if (companionViewerPaneId)
		args.push(
			';',
			...paneTitleArgs(companionViewerPaneId, COMPANION_FRAME_TITLE),
		);
	return args;
}

function agentTitleAndFocusArgs(
	agentViewerPaneId: string,
	frameTitle: string,
	listPaneId?: string,
): string[] {
	const args = paneTitleArgs(agentViewerPaneId, frameTitle);
	if (listPaneId) args.push(';', 'select-pane', '-t', listPaneId);
	return args;
}

/** On an inner session: the pid of the TUI that last showed it in its viewers. */
const SHOWN_BY_OPTION = '@pappardelle_shown_by';
const SHOWN_BY_THIS_TUI = String(process.pid);

// The frame host titles a viewer pane's frame with the nested session's window
// title, which tmux sends only while set-titles is on.
// The inner server loads the user's tmux config, and `detach-on-destroy off`
// there would move a viewer's nested client into another space's session when
// the viewed one ends, leaving the pane showing the wrong agent under the
// selected space's title. Detaching instead leaves the pane on `[exited]`.
function viewerSessionArgs(sessionName: string, title: string): string[] {
	const target = exactSessionTarget(sessionName);
	return [
		'set-option',
		'-t',
		target,
		SHOWN_BY_OPTION,
		SHOWN_BY_THIS_TUI,
		';',
		'set-option',
		'-t',
		target,
		'detach-on-destroy',
		'on',
		';',
		'set-option',
		'-t',
		target,
		'set-titles',
		'on',
		';',
		'set-option',
		'-t',
		target,
		'set-titles-string',
		tmuxFormatLiteral(title),
	];
}

// The frame host's embedded terminal understands modified keys such as
// Shift+Enter, but tmux enables them only for terminals it knows support
// them, and the frame's client identifies as plain xterm-256color. The
// feature is server-scope, and the inner server is Pappardelle's own.
export const FRAME_TERMINAL_FEATURE = 'xterm-256color:extkeys';

// Appended only when the server does not already carry it as a whole entry.
function frameTerminalFeaturesArgs(): string[] {
	return [
		'if-shell',
		'-F',
		`#{m:* ${FRAME_TERMINAL_FEATURE} *, #{terminal-features} }`,
		'',
		`set-option -sa terminal-features ',${FRAME_TERMINAL_FEATURE}'`,
	];
}

// tmux holds a lone Escape typed at a client for `escape-time` in case the
// rest of an escape sequence follows: 10 ms by default, 500 ms before tmux
// 3.5. The frame host writes each key to its client whole, so on the inner
// server the wait only delays Escape on its way to the agent.
const FRAME_ESCAPE_TIME_ARGS = ['set-option', '-s', 'escape-time', '0'];

// Each pane draws its own rounded frame, so tmux's border titles stay off. Set
// on pappardelle's own window only, so the user's other windows keep theirs.
function windowChromeArgs(listPaneId: string): string[] {
	return [
		...windowOptionArgs(listPaneId, 'pane-border-status', 'off'),
		';',
		// Left behind by builds that drew the titles in the border.
		...windowOptionArgs(listPaneId, 'pane-border-format', undefined),
	];
}

// The rail's status reports reach the terminal through tmux's passthrough.
// `all` passes them on while another window of the rail's session or a zoomed
// pane hides the rail. A client switched to another session gets none; the
// rail hooks resync it when it comes back. Set on the rail pane only, which
// Pappardelle draws itself.
export function railPassthroughArgs(listPaneId: string): string[] {
	return ['set-option', '-p', '-t', listPaneId, 'allow-passthrough', 'all'];
}

export function clearRailPassthroughArgs(listPaneId: string): string[] {
	return ['set-option', '-p', '-u', '-t', listPaneId, 'allow-passthrough'];
}

/** The wait-for channel the rail hooks signal when terminal focus may have changed. */
export function terminalFocusChannel(listPaneId: string): string {
	return `pappardelle-focus-${listPaneId}`;
}

/**
 * The wait-for channel the rail hooks signal when a client arrives on the
 * rail's session, attaching or switching back, having missed reports.
 */
export function statusResyncChannel(listPaneId: string): string {
	return `pappardelle-resync-${listPaneId}`;
}

// An index of its own in the hook arrays for each rail pane, so a hook the user
// set on the same session, or another TUI's in another pane, is left alone.
export function focusHookIndex(listPaneId: string): number {
	return 7_501_000 + Number(listPaneId.slice(1));
}

function railHooks(listPaneId: string): Array<[hook: string, command: string]> {
	const focus = `wait-for -S ${terminalFocusChannel(listPaneId)}`;
	const arrived = `${focus} ; wait-for -S ${statusResyncChannel(listPaneId)}`;
	// An attach fires client-session-changed as well as client-attached, so only
	// the first signals an arrival. tmux keeps one signal for a watcher that
	// isn't waiting yet, and a second signal clears it.
	return [
		['client-focus-in', focus],
		['client-focus-out', focus],
		['client-session-changed', arrived],
	];
}

export function railHookArgs(listPaneId: string): string[] {
	return railHooks(listPaneId).flatMap(([hook, command], index) => [
		...(index > 0 ? [';'] : []),
		'set-hook',
		'-t',
		listPaneId,
		`${hook}[${focusHookIndex(listPaneId)}]`,
		command,
	]);
}

export function clearRailHookArgs(listPaneId: string): string[] {
	return railHooks(listPaneId).flatMap(([hook], index) => [
		...(index > 0 ? [';'] : []),
		'set-hook',
		'-u',
		'-t',
		listPaneId,
		`${hook}[${focusHookIndex(listPaneId)}]`,
	]);
}

/**
 * Whether some terminal showing the rail's session has focus. Control-mode
 * clients, such as the one the TUI sends its own commands over, have no
 * terminal and always carry the focused flag.
 */
export async function readTerminalFocus(
	listPaneId: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<boolean> {
	const flags = await readTmux(run, [
		'list-clients',
		'-t',
		listPaneId,
		'-F',
		'#{client_flags}',
	]);
	return flags.split('\n').some(line => {
		const flag = line.split(',');
		return flag.includes('focused') && !flag.includes('control-mode');
	});
}

/**
 * Calls `onSignal` each time a rail hook signals `channel`. `wait-for`
 * blocks, so it runs in a process of its own rather than on the control
 * client every other command shares.
 */
function watchChannel(
	channel: string,
	onSignal: () => Promise<void> | void,
): () => void {
	let stopped = false;
	let waiter: AbortController | undefined;
	const waitForSignal = async () => {
		waiter = new AbortController();
		return succeeded(
			await runProcess('tmux', tmuxArgv(['wait-for', channel]), {
				cwd: TMUX_SERVER_CWD,
				output: 'ignore',
				signal: waiter.signal,
			}),
		);
	};

	const follow = async (): Promise<void> => {
		if (stopped) return;
		if (!(await waitForSignal())) {
			if (!stopped)
				log.warn(`Stopped following ${channel}: tmux wait-for failed`);
			return;
		}

		if (!stopped) await onSignal();
		return follow();
	};

	void follow();
	return () => {
		stopped = true;
		waiter?.abort();
	};
}

/** Calls `onChange` with the terminal focus now and whenever it may have changed. */
export function watchTerminalFocus(
	listPaneId: string,
	onChange: (focused: boolean) => void,
): () => void {
	let stopped = false;
	const read = async () => {
		try {
			const focused = await readTerminalFocus(listPaneId);
			if (!stopped) onChange(focused);
		} catch (error) {
			log.warn('Could not read terminal focus', error as Error);
		}
	};

	void read();
	const stop = watchChannel(terminalFocusChannel(listPaneId), read);
	return () => {
		stopped = true;
		stop();
	};
}

/** Calls `onArrival` when a client attaches or switches back to the rail's session. */
export function watchStatusResync(
	listPaneId: string,
	onArrival: () => void,
): () => void {
	return watchChannel(statusResyncChannel(listPaneId), onArrival);
}

// tmux's dividers become a blank gap between frames. A command of its own,
// because tmux drops the rest of a command list at the first error. `spaces`
// only arrived in tmux 3.6; older releases draw their dividers beside the
// frames unless the lines are concealed.
async function hideDividers(listPaneId: string): Promise<void> {
	const concealed = [
		...windowOptionArgs(listPaneId, 'pane-border-style', 'hidden'),
		';',
		...windowOptionArgs(listPaneId, 'pane-active-border-style', 'hidden'),
	].join(' ');
	const blank = windowOptionArgs(
		listPaneId,
		'pane-border-lines',
		'spaces',
	).join(' ');
	try {
		await readTmux(runTmux, [
			'if-shell',
			'-F',
			BEFORE_TMUX_3_6,
			concealed,
			blank,
		]);
	} catch (error) {
		log.warn(
			`Failed to hide the layout window's dividers`,
			error instanceof Error ? error : undefined,
		);
	}
}

function windowOptionArgs(
	paneId: string,
	name: string,
	value: string | undefined,
): string[] {
	return value === undefined
		? ['set-option', '-w', '-u', '-t', paneId, name]
		: ['set-option', '-w', '-t', paneId, name, value];
}

// The sous-chef key is a root-table binding on the outer server, which every
// window shares, so it only acts where Pappardelle's window says it may: the
// window must name this exact key, and it carries the command for its own repo.
// Anywhere else, the key goes on to the pane's program.
const SOUS_CHEF_KEY_OPTION = '@pappardelle-sous-chef-key';
const SOUS_CHEF_COMMAND_OPTION = '@pappardelle-sous-chef';

function sousChefKeyArgs(
	listPaneId: string,
	key: string,
	command: string,
): string[] {
	return [
		...windowOptionArgs(listPaneId, SOUS_CHEF_KEY_OPTION, key),
		';',
		...windowOptionArgs(listPaneId, SOUS_CHEF_COMMAND_OPTION, command),
		';',
		'bind-key',
		'-n',
		key,
		'if-shell',
		'-F',
		`#{==:#{${SOUS_CHEF_KEY_OPTION}},${key}}`,
		`run-shell -b "#{${SOUS_CHEF_COMMAND_OPTION}}"`,
		`send-keys ${quoteTmuxArgument(key)}`,
	];
}

export function clearSousChefKeyArgs(listPaneId: string): string[] {
	return [
		...windowOptionArgs(listPaneId, SOUS_CHEF_KEY_OPTION, undefined),
		';',
		...windowOptionArgs(listPaneId, SOUS_CHEF_COMMAND_OPTION, undefined),
	];
}

/**
 * Bind the sous-chef key for this window, or with no key, stop a binding left
 * by an earlier run from acting here.
 */
export async function installSousChefKey(
	listPaneId: string,
	key: string | null,
	command: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	try {
		await readTmux(
			run,
			key === null
				? clearSousChefKeyArgs(listPaneId)
				: sousChefKeyArgs(listPaneId, key, command),
		);
	} catch (error) {
		log.warn(
			`Failed to install the sous-chef key ${key ?? '(off)'}`,
			error instanceof Error ? error : undefined,
		);
	}
}

// Cold-starting two Bun pane-frame hosts in parallel can exceed 3s under load.
const CLIENT_TTY_WAIT_MS = 10_000;

const CLIENT_TTY_FORMAT = `#{${CLIENT_TTY_OPTION}}`;

/**
 * The tty of the nested tmux client inside a viewer pane's frame, which the
 * frame's child publishes on the pane as it starts its program.
 */
async function getViewerClientTty(
	paneId: string,
	run: AsyncTmuxRunner,
): Promise<string> {
	const output = await readTmux(run, [
		'display-message',
		'-p',
		'-t',
		paneId,
		CLIENT_TTY_FORMAT,
	]);
	return output.trim();
}

/**
 * The client tty of a frame that was just started, once its child signals
 * that it has published it. A signal left by a start nobody waited for wakes
 * the first wait before the tty is there, so an empty answer waits once more.
 */
async function awaitViewerClientTty(
	paneId: string,
	run: AsyncTmuxRunner,
): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<string>(resolve => {
		timer = setTimeout(resolve, CLIENT_TTY_WAIT_MS, '');
	});
	try {
		for (let attempt = 0; attempt < 2; attempt++) {
			const started = readTmux(run, [
				'wait-for',
				frameStartedChannel(paneId),
				';',
				'display-message',
				'-p',
				'-t',
				paneId,
				CLIENT_TTY_FORMAT,
			]);
			// Abandoned at the deadline, its own timeout still ends it later.
			started.catch(() => {});
			const output = await Promise.race([started, timedOut]);
			if (output.trim()) return output.trim();
		}

		return '';
	} finally {
		clearTimeout(timer);
	}
}

// What tmux prints when no server is behind the socket. A server exits when
// its last session is killed, and a command that reaches it on its way out
// gets the third.
const SERVER_GONE =
	/^(?:no server running on |error connecting to .* \(No such file or directory\)|server exited unexpectedly)/m;

/**
 * Snapshot the clients available to both viewers.
 * Nested clients created by the viewer-pane attach live on the inner socket,
 * so list-clients must target that socket.
 */
async function innerClientTtys(
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<Set<string>> {
	const args = innerTmuxArgs(
		['list-clients', '-F', '#{client_tty}'],
		innerSocket,
	);
	const listed = await run(args);
	if (refusedWith(listed, SERVER_GONE)) return new Set();
	return new Set(tmuxStdout(args, listed).trim().split('\n'));
}

/**
 * Whether the agent viewer's client has ended, as it does with a session
 * replaced from outside the TUI. A listing that failed counts as ended: the
 * attach that follows reports why.
 */
async function agentViewerLost(
	viewer: TmuxViewer,
	run: AsyncTmuxRunner,
): Promise<boolean> {
	if (!viewer.agentViewerHasClient || !viewer.agentViewerTty) return false;
	const ttys = await innerClientTtys(viewer.spaces.innerSocket, run).catch(
		() => new Set<string>(),
	);
	return !ttys.has(viewer.agentViewerTty);
}

/**
 * Whether the agent session listed as `sessionId` runs without this TUI ever
 * having shown it, while the agent viewer's client has ended. tmux is asked
 * for all of it in one call, as the listing can be a second old: the session
 * may have ended since, or be one whose client is still on its way.
 */
async function agentViewerLeftBehind(
	viewer: TmuxViewer,
	sessionId: string,
	run: AsyncTmuxRunner,
): Promise<boolean> {
	const {agentViewerTty} = viewer;
	if (!viewer.agentViewerHasClient || !agentViewerTty) return false;
	const listed = await run(
		innerTmuxArgs(
			[
				'has-session',
				'-t',
				sessionId,
				';',
				'show-options',
				'-qv',
				'-t',
				sessionId,
				SHOWN_BY_OPTION,
				';',
				'list-clients',
				'-F',
				'#{client_tty}',
			],
			viewer.spaces.innerSocket,
		),
	);
	if (missedSessionOrClient(listed) || refusedWith(listed, SERVER_GONE))
		return false;
	// A listing that failed counts too: the attach that follows reports why.
	const lines = answeredStdout(listed).split('\n');
	return !lines.includes(SHOWN_BY_THIS_TUI) && !lines.includes(agentViewerTty);
}

/**
 * Switch a tmux client to a different session.
 * The client lives on the inner socket (it was created by our `tmux -L
 * pappardelle_inner attach …`), and switch-client can only move a client
 * between sessions on the *same* socket — which is fine because every
 * per-issue session also lives on the inner socket.
 */
async function switchClientToSession(
	clientTty: string,
	sessionName: string,
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<void> {
	await readTmux(
		run,
		innerTmuxArgs(
			['switch-client', '-c', clientTty, '-t', exactSessionTarget(sessionName)],
			innerSocket,
		),
	);
	log.debug(`Switched client ${clientTty} to session ${sessionName}`);
}

/** The pid tmux started in a pane; it changes when the pane is respawned. */
export async function panePid(
	paneId: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<string | undefined> {
	const pid = await run(['display-message', '-p', '-t', paneId, '#{pane_pid}']);
	return pid.status === 0 ? pid.stdout.trim() : undefined;
}

/**
 * Kill a tmux session by name on the default socket.
 * Used for the outer `pappardelle-{repo}` session on Pappardelle quit.
 */
export function killSession(sessionName: string): boolean {
	if (!sessionExists(sessionName)) {
		log.debug(`Session ${sessionName} does not exist, nothing to kill`);
		return true;
	}

	const result = defaultOuterTmuxRunner([
		'kill-session',
		'-t',
		exactSessionTarget(sessionName),
	]);
	if (result.status !== 0) {
		log.error(`Failed to kill session ${sessionName}: ${tmuxFailure(result)}`);
		return false;
	}

	log.info(`Killed session: ${sessionName}`);
	return true;
}

/**
 * Kill a tmux session by name on the inner socket. Used for per-issue
 * claude/companion sessions. A session that is already gone counts as killed.
 */
export async function innerKillSession(
	sessionName: string,
	innerSocket: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<KillOutcome> {
	const args = innerTmuxArgs(
		['kill-session', '-t', exactSessionTarget(sessionName)],
		innerSocket,
	);
	const killed = await run(args);
	if (killed.status === 0) {
		log.info(`Killed inner session: ${sessionName}`);
		return {kind: 'killed'};
	}

	const said = killed.status === null ? '' : (killed.stderr ?? '');
	// Only tmux's explicit missing-target/server errors mean the session is gone.
	if (
		SERVER_GONE.test(said) ||
		/^(?:can't find session:|no current target)/m.test(said)
	)
		return {kind: 'killed'};
	log.error(
		`Failed to kill inner session ${sessionName}`,
		new Error(tmuxFailedMessage(args, killed)),
	);
	const reason = `tmux kill-session ${sessionName}: ${tmuxFailure(killed)}`;
	// tmux that never ran or never answered could not be asked.
	return killed.status === null
		? {kind: 'unavailable', reason}
		: {kind: 'failed', reason};
}

/**
 * Minimal runner surface for `cleanupOrphanedOuterSessions`. Exposed so tests
 * can inject a fake tmux without spawning real processes. The default runner
 * shells out via `spawnSync`.
 */
export type OuterTmuxRunner = (
	args: readonly string[],
	input?: string,
) => TmuxResult;

/** Same shape as `OuterTmuxRunner`; the TUI's own answers without blocking its input and rendering. */
export type SendTmuxRunner = (
	args: readonly string[],
	input?: string,
) => TmuxResult | Promise<TmuxResult>;

export function spawnTmuxRunner(
	toArgv: (args: readonly string[]) => string[],
	env?: () => NodeJS.ProcessEnv,
	timeoutMs = 5000,
): OuterTmuxRunner {
	return (args, input) =>
		tmuxResult(
			runProcessSync('tmux', tmuxArgv(toArgv(args)), {
				cwd: TMUX_SERVER_CWD,
				input,
				timeoutMs,
				env: env?.(),
			}),
		);
}

export const defaultOuterTmuxRunner = spawnTmuxRunner(args => [...args]);

// Outer TUI sessions are named `pappardelle-<repo>`.
export const OUTER_SESSION_PREFIX = 'pappardelle-';

export function outerSessionName(repoName: string): string {
	return `${OUTER_SESSION_PREFIX}${tmuxSessionRepo(repoName)}`;
}

// The rail's header already names the repo, so the user's status bar would
// only repeat it. Terminal tabs (Ghostty, iTerm2) show only title text, so the
// 🍝 there stands in for an app icon, whatever the user's own set-titles
// setting is.
export function newOuterSessionArgs(
	repoName: string,
	sessionEnvArgs: string[],
	command: string,
): string[] {
	const sessionName = outerSessionName(repoName);
	const target = exactSessionTarget(sessionName);
	return [
		'new-session',
		'-s',
		sessionName,
		...sessionEnvArgs,
		command,
		';',
		...outerDetachOnDestroyArgs(sessionName),
		';',
		'set-option',
		'-t',
		target,
		'status',
		'off',
		';',
		'set-option',
		'-t',
		target,
		'set-titles',
		'on',
		';',
		'set-option',
		'-t',
		target,
		'set-titles-string',
		tmuxFormatLiteral(`🍝 ${repoName}`),
	];
}

// With the user's `detach-on-destroy off`, quitting one repo's TUI would move
// the terminal into another repo's outer session instead of back to the shell.
export function outerDetachOnDestroyArgs(sessionName: string): string[] {
	return [
		'set-option',
		'-t',
		exactSessionTarget(sessionName),
		'detach-on-destroy',
		'on',
	];
}

export function attachOuterSession(sessionName: string): ProcessOutcome {
	return runProcessSync(
		'tmux',
		tmuxArgv(['attach-session', '-t', exactSessionTarget(sessionName)]),
		{stdin: 'inherit', output: 'inherit'},
	);
}

// Bare tmux talks to whichever server $TMUX names. From a claude pane that is
// the inner `pappardelle_inner` server, which holds no TUI sessions, so calls
// that must reach the default server drop TMUX (TMUX_TMPDIR still applies).
export function defaultServerTmuxEnv(
	env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const {TMUX: _tmux, TMUX_PANE: _pane, ...rest} = env;
	return rest;
}

export const defaultServerTmuxRunner = spawnTmuxRunner(
	args => [...args],
	() => defaultServerTmuxEnv(process.env),
);

async function envSocketIs(
	env: NodeJS.ProcessEnv,
	socketName: string,
): Promise<boolean> {
	const socket = env['TMUX']?.split(',')[0];
	if (!socket) return false;
	const uid = process.getuid?.() ?? 0;
	const selectedPath = socketName.startsWith('/')
		? socketName
		: join(env['TMUX_TMPDIR'] || '/tmp', `tmux-${uid}`, socketName);
	return sameFile(socket, selectedPath);
}

// True inside a claude/companion pane. Killing the inner server from there
// ends this process.
export async function isOnInnerServer(
	env: NodeJS.ProcessEnv,
	innerSocket: string,
): Promise<boolean> {
	return envSocketIs(env, innerSocket);
}

// True inside a pane of the user's default tmux server.
export async function isOnDefaultServer(
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	return envSocketIs(env, 'default');
}

// The default-server session this process runs in, or null when it runs
// outside tmux or on another server (an inner claude pane, where killing an
// outer session only detaches the client and leaves this process alive).
export async function currentDefaultServerSession(
	env: NodeJS.ProcessEnv,
	runner: OuterTmuxRunner = defaultServerTmuxRunner,
): Promise<string | null> {
	return currentSession(env, 'default', runner);
}

async function currentSession(
	env: NodeJS.ProcessEnv,
	socketName: string,
	runner: OuterTmuxRunner,
): Promise<string | null> {
	const pane = env['TMUX_PANE'];
	if (!pane || !(await envSocketIs(env, socketName))) return null;
	return paneSession(pane, runner);
}

/** The session `pane` is in, on the server `runner` reaches. */
export function paneSession(
	pane: string,
	runner: OuterTmuxRunner,
): string | null {
	const result = runner([
		'display-message',
		'-p',
		'-t',
		pane,
		'#{session_name}',
	]);
	if (result.status !== 0) return null;
	return result.stdout.trim() || null;
}

/**
 * Kill any leftover `agent-{repo}-*` / `claude-{repo}-*` and
 * `companion-{repo}-*` sessions still living on the default tmux socket from
 * a pre-STA-860 Pappardelle run. They can't be migrated (tmux doesn't move
 * sessions between servers), so we drop them and let idow/Pappardelle
 * recreate them on the inner socket.
 *
 * Intentionally targets the default socket (no `-L pappardelle_inner`) and
 * uses bare `kill-session` — this is the one inner-session-name operation
 * that must not route through `innerKillSession`. See STA-860.
 *
 * Returns the number of sessions killed.
 *
 * `runner` is exposed for tests only; production always uses the spawnSync
 * default.
 */
export function cleanupOrphanedOuterSessions(
	repo: string,
	runner: OuterTmuxRunner = defaultOuterTmuxRunner,
): number {
	try {
		const agentPrefix = sessionPrefix('agent', repo);
		const legacyAgentPrefix = sessionPrefix('claude', repo);
		const companionPrefix = sessionPrefix('companion', repo);
		// Pre-STA-1464 the companion pane was named `lazygit-{repo}-*`. Sweep that
		// legacy prefix too so an upgrade doesn't strand old git-UI sessions.
		const legacyCompanionPrefix = sessionPrefix('lazygit', repo);

		const result = runner(['list-sessions', '-F', '#{session_name}']);
		if (result.status !== 0) {
			return 0;
		}

		const orphans = result.stdout
			.trim()
			.split('\n')
			.filter(
				name =>
					name.startsWith(agentPrefix) ||
					name.startsWith(legacyAgentPrefix) ||
					name.startsWith(companionPrefix) ||
					name.startsWith(legacyCompanionPrefix),
			);

		let killed = 0;
		for (const name of orphans) {
			const k = runner(['kill-session', '-t', exactSessionTarget(name)]);
			if (k.status === 0) {
				killed++;
				log.info(`Killed orphaned outer-socket session: ${name}`);
			}
		}
		return killed;
	} catch {
		return 0;
	}
}

/**
 * Inner-socket runner: routes through `innerTmuxArgs` so calls hit
 * `tmux -L pappardelle_inner`. Same shape as `OuterTmuxRunner` so
 * `cleanupOrphanedInnerSessions` can share the injectable-runner test
 * harness without duplicating the fake-runner plumbing.
 */
export function innerTmuxRunner(innerSocket: string): OuterTmuxRunner {
	return spawnTmuxRunner(args => innerTmuxArgs(args, innerSocket));
}

export function socketTmuxRunner(socket: string): OuterTmuxRunner {
	return spawnTmuxRunner(
		args => statusTmuxArgs([...args], socket),
		() => defaultServerTmuxEnv(process.env),
	);
}

const ENDING_VERBS = new Set(['kill-server', 'kill-session', 'kill-pane']);

/**
 * Supervision reads and types into other spaces' sessions but never ends one.
 * A stray `kill-server` from inside the user's tmux has taken down every
 * session on the machine before, so these runners refuse it outright.
 */
function supervisionRunner(base: OuterTmuxRunner): OuterTmuxRunner {
	return (args, input) => {
		if (ENDING_VERBS.has(args[0] ?? '')) {
			throw new Error(`Supervision never runs tmux ${args[0]}`);
		}

		return base(args, input);
	};
}

export function supervisedInnerTmuxRunner(
	innerSocket: string,
): OuterTmuxRunner {
	return supervisionRunner(socketTmuxRunner(innerSocket));
}
export const supervisedServerTmuxRunner = supervisionRunner(
	defaultServerTmuxRunner,
);

/**
 * DEC 2026 "synchronized output": the terminal buffers everything between
 * `ESC [ ? 2026 h` and `ESC [ ? 2026 l` and presents it as one frame.
 */
export const SYNC_TERMINAL_FEATURE = '*:Sync';

/**
 * Make tmux batch each repaint into a single atomic frame.
 *
 * tmux only wraps a redraw in DEC 2026 when it believes the attached client's
 * terminal supports Sync, and it decides that from the client's TERM. Our panes
 * routinely run clients whose TERM is `tmux-256color`, which advertises no
 * Sync. That is the normal shape here: the claude and companion panes each host
 * a nested `tmux -L pappardelle_inner attach`, so the client is attached from
 * inside another tmux. tmux then streams every repaint out unbatched,
 * so the outer terminal can present a half-drawn frame. That is the flicker seen
 * while typing, worst when the zoomed list pane repaints full-screen per
 * keystroke.
 *
 * `terminal-features` is server-scope; tmux offers no session or window scope
 * for it, so on the outer socket this necessarily touches the whole tmux server.
 * Two things keep that safe: we append (`-ga`) instead of assigning, so any
 * user-configured features survive, and terminals that don't implement DEC 2026
 * ignore the private mode, which is what makes the blanket `*` workable.
 *
 * The append is conditional on the socket not already carrying the entry:
 * `-ga` alone adds another copy on every launch against a long-lived server.
 */
export function synchronizedOutputArgs(): string[] {
	const entry = SYNC_TERMINAL_FEATURE.replace('*', String.raw`\*`);
	return [
		'if-shell',
		'-F',
		`#{m:* ${entry} *, #{terminal-features} }`,
		'',
		`set-option -ga terminal-features ',${SYNC_TERMINAL_FEATURE}'`,
	];
}

/**
 * The inner socket is a separate tmux server with its own option table.
 * `run` is exposed for tests only.
 */
export async function enableInnerSynchronizedOutput(
	innerSocket: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	try {
		await readTmux(run, innerTmuxArgs(synchronizedOutputArgs(), innerSocket));
	} catch {
		// Purely a rendering nicety — never let it break layout setup.
		log.debug('Could not enable synchronized output on inner socket');
	}
}

// A session created while nobody views it, by the TUI or by idow, starts at
// the inner server's default-size, tmux's 80x24 unless set, and Claude Code
// hard-wraps its output to the width it started at. Setting it never resizes
// windows that already exist.
async function setInnerDefaultSize(
	{cols, rows}: Pick<PaneGeometry, 'cols' | 'rows'>,
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<void> {
	// A pane can be dragged down to its frame, and no window is 0 cells wide.
	const inside = (cells: number) => Math.max(1, cells - PANE_FRAME_SIZE);
	try {
		await readTmux(
			run,
			innerTmuxArgs(
				['set-option', '-g', 'default-size', `${inside(cols)}x${inside(rows)}`],
				innerSocket,
			),
		);
	} catch (error) {
		log.warn(
			'Could not set the default size on the inner socket',
			error instanceof Error ? error : undefined,
		);
	}
}

type FollowedFormat = {name: string; target: string; format: string};

/**
 * Calls `onValue` with what `format` gives on `target`, at first and each
 * time it changes: over the server's control client, or on a server without
 * one by asking as often as tmux checks a subscription. Only the TUI, which
 * enables control clients, follows anything. Stop following `name` before
 * following it again.
 */
function followFormat(
	server: string[],
	followed: FollowedFormat,
	onValue: (value: string) => void,
): () => void {
	const {name, target, format} = followed;
	const stopped = new AbortController();
	const follow = async () => {
		const client = await controlClient(server);
		if (stopped.signal.aborted) return;
		if (!client) {
			pollFormat(server, followed, onValue, stopped.signal);
			return;
		}

		client.onSubscription(name, onValue);
		stopped.signal.addEventListener('abort', () => {
			client.onSubscription(name, null);
		});
		// Not a caller's runner: tmux reports to the client that subscribed.
		await readTmux(runTmux, [
			...server,
			'refresh-client',
			'-B',
			`${name}:${target}:${format}`,
		]);
	};

	if (controlClientsEnabled)
		void follow().catch((error: unknown) => {
			log.warn(
				`Could not follow ${name}`,
				error instanceof Error ? error : undefined,
			);
		});
	return () => {
		stopped.abort();
	};
}

const FORMAT_POLL_MS = 1000;

function pollFormat(
	server: string[],
	{target, format}: FollowedFormat,
	onValue: (value: string) => void,
	stopped: AbortSignal,
): void {
	let last: string | undefined;
	let next: ReturnType<typeof setTimeout> | undefined;
	const poll = async () => {
		const answer = await runTmux([
			...server,
			'display-message',
			'-p',
			...(target ? ['-t', target] : []),
			format,
		]);
		if (stopped.aborted) return;
		if (answer.status === 0) {
			const value = answer.stdout.trimEnd();
			if (value !== last) onValue(value);
			last = value;
		}

		next = setTimeout(() => {
			void poll();
		}, FORMAT_POLL_MS);
		next.unref();
	};

	stopped.addEventListener('abort', () => {
		clearTimeout(next);
	});
	void poll();
}

// Empty while a pane is zoomed: a zoomed agent viewer is as large as the
// window only until it is unzoomed.
const AGENT_VIEWER_SIZE_FORMAT =
	'#{?window_zoomed_flag,,#{pane_width} #{pane_height}}';

/**
 * Keeps the inner default-size at the agent viewer's size when the border
 * between it and the companion moves, which leaves the rail's size alone and
 * so runs no reconcile.
 */
export function watchAgentViewerSize(
	viewer: TmuxViewer,
	agentViewerPaneId: string,
	run: AsyncTmuxRunner = runTmux,
): () => void {
	return followFormat(
		[],
		{
			name: 'agent-viewer-size',
			target: agentViewerPaneId,
			format: AGENT_VIEWER_SIZE_FORMAT,
		},
		size => {
			const [cols = 0, rows = 0] = size.split(' ').map(Number);
			// Beside a companion no layout makes it narrower, so it was dragged nearly shut.
			if (cols >= MIN_CLAUDE_WIDTH)
				void setInnerDefaultSize({cols, rows}, viewer.spaces.innerSocket, run);
		},
	);
}

const STARTUP_GATE_OPTION = '@pappardelle_startup_gate';

// Neither a session's name nor its id holds a colon.
const INNER_SESSIONS_FORMAT = `#{S:#{session_name}:#{session_id}:#{${STARTUP_GATE_OPTION}}:}`;

/**
 * The id of each session `INNER_SESSIONS_FORMAT` listed, by name. One whose
 * agent waits at its startup gate is left out: attaching to it would release
 * the gate before its launcher has given the pane its monitor.
 */
function startedSessions(listing: string): Map<string, string> {
	const fields = listing.split(':');
	const started = new Map<string, string>();
	for (let index = 0; index + 2 < fields.length; index += 3)
		if (!fields[index + 2]) started.set(fields[index]!, fields[index + 1]!);
	return started;
}

const VIEWER_SHELL_POLL_MS = 1000;

/**
 * Calls `onReplaced` when something outside the TUI ended the agent session of
 * the space on screen and made it again, which ended its viewer's client. A
 * session that only ends leaves its viewer alone, as does a client the user
 * detached. What the user runs in the shell the viewer left is waited for, as
 * attaching again ends it.
 */
export function watchAgentReplaced(
	viewer: TmuxViewer,
	onReplaced: () => void,
	run: AsyncTmuxRunner = runTmux,
): () => void {
	const {innerSocket, daos} = viewer.spaces;
	const watch = new AbortController();
	let known = new Map<string, string>();
	const check = async (before: ReadonlyMap<string, string>) => {
		// A session replaced during a show may have ended the client it attached.
		await viewer.showing;
		const key = viewer.currentlyViewingSpace;
		if (key === null) return;
		const agent = spaceSessionNames(daos.spaceIdentities, key)?.agent;
		const id = agent && known.get(agent);
		if (!id || id === before.get(agent)) return;
		const stillWanted = () =>
			!watch.signal.aborted &&
			viewer.currentlyViewingSpace === key &&
			known.get(agent) === id;
		while (stillWanted() && (await agentViewerLeftBehind(viewer, id, run))) {
			const tty = viewer.agentViewerTty;
			if (!tty || (await ttyLeaderInFront(tty))) {
				if (stillWanted()) onReplaced();
				return;
			}

			await Bun.sleep(VIEWER_SHELL_POLL_MS);
		}
	};

	const stop = followFormat(
		innerTmuxArgs([], innerSocket),
		{name: 'inner-sessions', target: '', format: INNER_SESSIONS_FORMAT},
		listing => {
			const before = known;
			known = startedSessions(listing);
			void check(before);
		},
	);
	return () => {
		watch.abort();
		stop();
	};
}

/**
 * Pane frames dim when their pane loses focus, and they learn that from the
 * focus reports tmux sends only while `focus-events` is on. The option is
 * server-scope, like `terminal-features` above; it only adds reports for
 * programs that ask for them.
 */
const FOCUS_EVENTS_ARGS = ['set-option', '-g', 'focus-events', 'on'];

/**
 * This repo's space sessions on the inner socket, each with the session that
 * owns it: a split's companion, and for a legacy name the session it was
 * renamed to. Null when tmux did not answer, which is not the same as none.
 */
function innerSpaceSessions(
	repo: string,
	runner: OuterTmuxRunner,
	knownRepos: string[],
): Array<{name: string; owner: string}> | null {
	const agentPrefix = sessionPrefix('agent', repo);
	const companionPrefix = sessionPrefix('companion', repo);
	// Before the agent- and companion- names the panes were claude- and, before
	// STA-1464, lazygit-. A hard-quit straddling an upgrade leaves those behind.
	const legacyAgentPrefix = sessionPrefix('claude', repo);
	const legacyCompanionPrefix = sessionPrefix('lazygit', repo);
	const longerRepoPrefixes = siblingRepoPrefixes(repo, knownRepos);

	const result = runner(['list-sessions', '-F', '#{session_name}']);
	if (result.status !== 0) {
		return null;
	}

	const sessions: Array<{name: string; owner: string}> = [];
	for (const name of result.stdout.trim().split('\n')) {
		if (longerRepoPrefixes.some(prefix => name.startsWith(prefix))) continue;
		if (name.startsWith(agentPrefix) || name.startsWith(legacyAgentPrefix)) {
			sessions.push({name, owner: name});
		} else if (name.startsWith(companionPrefix)) {
			sessions.push({name, owner: owningCompanionSession(name)});
		} else if (name.startsWith(legacyCompanionPrefix)) {
			sessions.push({
				name,
				owner: companionPrefix + name.slice(legacyCompanionPrefix.length),
			});
		}
	}

	return sessions;
}

/** Every session on the inner socket, or null when tmux did not answer. */
export async function liveInnerSessions(
	runner: SendTmuxRunner,
): Promise<Set<string> | null> {
	try {
		const result = await runner(['list-sessions', '-F', '#{session_name}']);
		if (result.status !== 0) return null;
		return new Set(result.stdout.trim().split('\n').filter(Boolean));
	} catch {
		return null;
	}
}

/**
 * STA-1420 layer 2: reap this repo's sessions on the inner socket that no
 * protected space owns. They accumulate when Pappardelle is hard-quit
 * (SIGKILL, terminal close, Ctrl-C during a slow `pre_workspace_deinit`)
 * between unregistering and killing. Symmetric to
 * `cleanupOrphanedOuterSessions`.
 *
 * `owned` names the spaces whose sessions have an owner, main's included, and
 * their stored session names (`protectedSessionNames`). A session is kept
 * when the session that owns it is one of them; nothing is parsed back into a
 * key.
 */
export function cleanupOrphanedInnerSessions(
	spaces: TmuxSpaces,
	owned: ProtectedSessions,
	repoName: string,
	runner: OuterTmuxRunner,
	knownRepos: string[],
): number {
	try {
		const sessions = innerSpaceSessions(repoName, runner, knownRepos);
		if (!sessions) return 0;
		const kept = new Set([
			...owned.names,
			...[...owned.names].map(name => legacyAgentSession(name)),
		]);
		const orphans = sessions.filter(session => !kept.has(session.owner));

		let killed = 0;
		const reapedKeys = new Set<string>();
		const failedKeys = new Set<string>();
		for (const {name} of orphans) {
			const key = sessionSpace(name, runner);
			const k = runner(['kill-session', '-t', exactSessionTarget(name)]);
			if (k.status === 0) {
				killed++;
				log.info(`Killed orphaned inner-socket session: ${name}`);
				if (key) reapedKeys.add(key);
			} else if (key) {
				failedKeys.add(key);
			}
		}

		// A stray session of a space that is still open is reaped, but the
		// status it reports is the space's own.
		for (const key of reapedKeys)
			if (!failedKeys.has(key) && !owned.keys.has(key))
				forgetClosedSpace(spaces.daos, repoName, key).catch(
					(error: unknown) => {
						log.warn(
							`Could not forget the state of closed space ${key}`,
							error instanceof Error ? error : undefined,
						);
					},
				);
		return killed;
	} catch {
		return 0;
	}
}

/**
 * The space a session was started for, from the PAPPARDELLE_SPACE its
 * creator set on it, or null when it has none. An orphan's space may have no
 * stored identity left to name it.
 */
function sessionSpace(name: string, runner: OuterTmuxRunner): string | null {
	const result = runner([
		'show-environment',
		'-t',
		exactSessionTarget(name),
		'PAPPARDELLE_SPACE',
	]);
	if (result.status !== 0) return null;
	const match = /^PAPPARDELLE_SPACE=(.+)$/m.exec(result.stdout);
	return match?.[1]?.trim() || null;
}

/** Kill both inner sessions without changing the workspace registry. */
export async function killSpaceSessions(
	spaces: TmuxSpaces,
	issueKey: string,
	options?: {
		run?: AsyncTmuxRunner;
	},
): Promise<KillOutcome> {
	const lookup = spaces.daos.spaceIdentities.get(issueKey);
	if (lookup.kind === 'unreadable') {
		log.warn(
			`Could not read the stored identity of ${issueKey}`,
			lookup.error instanceof Error ? lookup.error : undefined,
		);
		return {
			kind: 'failed',
			reason: `could not read the stored identity of ${issueKey}`,
		};
	}

	if (lookup.kind === 'unknown') {
		// Any sessions it has are owned by no stored space, so the reaper
		// removes them at the next start.
		log.warn(`${issueKey} has no stored session names; no sessions to end`);
		return {kind: 'killed'};
	}

	const sessions = sessionNamesOf(lookup.identity);
	// Keep the agent running until companion teardown succeeds. Reattaching
	// after a companion failure must not recreate Claude with --continue.
	const run = options?.run ?? runTmux;
	const {splits} = await listCompanion(
		sessions.companion,
		spaces.innerSocket,
		run,
	);
	for (const session of [
		...splits.map(split => split.session),
		sessions.companion,
	]) {
		const killed = await innerKillSession(session, spaces.innerSocket, run);
		if (killed.kind !== 'killed') return killed;
	}

	return killAgentSession(sessions.agent, spaces.innerSocket, run);
}

/** Ends a space's agent session alone, leaving its companion running. */
async function killAgentSession(
	agentSession: string,
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<KillOutcome> {
	// kill-session hangs up only the terminal's foreground job, the agent. The
	// interactive shell running `agent --continue || agent <prompt>` would
	// read that as a failed resume and start a fresh conversation, so the
	// whole pane session goes first.
	const agentPid = await panePid(exactSessionTarget(agentSession), async args =>
		run(innerTmuxArgs(args, innerSocket)),
	);
	if (agentPid && /^\d+$/.test(agentPid)) await hangUpSession(Number(agentPid));

	const killed = await innerKillSession(agentSession, innerSocket, run);
	// Also address the legacy name: a space whose session hasn't been
	// migrated yet would otherwise survive its own teardown (innerKillSession
	// finds nothing to kill for a missing session, so the agent-name kill
	// "succeeds").
	const legacyKilled = await innerKillSession(
		legacyAgentSession(agentSession),
		innerSocket,
		run,
	);
	return killed.kind === 'killed' ? legacyKilled : killed;
}

/** Ends the agent session of a space whose agent is back at its shell, so the next start launches it again. */
export async function endAgentSession(
	spaces: TmuxSpaces,
	issueKey: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<KillOutcome> {
	const identity = storedIdentity(spaces.daos.spaceIdentities, issueKey);
	if (!identity)
		return {kind: 'failed', reason: `${issueKey} has no stored session names`};
	return killAgentSession(identity.tmux.agentSession, spaces.innerSocket, run);
}

/**
 * Rename one legacy `claude-*` session to its `agent-*` name. `rename-session`
 * leaves panes and running processes untouched, so an in-flight conversation
 * survives.
 */
function renameLegacySession(
	legacyName: string,
	target: string,
	runner: OuterTmuxRunner,
): boolean {
	const r = runner(legacyRenameArgs(legacyName, target));
	if (r.status !== 0) {
		return false;
	}
	log.info(`Migrated legacy session ${legacyName} → ${target}`);
	return true;
}

function legacyRenameArgs(legacyName: string, target: string): string[] {
	return ['rename-session', '-t', exactSessionTarget(legacyName), target];
}

/**
 * The inner socket is shared by every repo, and `agent-proj-` also prefixes
 * the sessions of a repo named proj-x.
 */
function siblingRepoPrefixes(repo: string, knownRepos: string[]): string[] {
	const own = `${tmuxSessionRepo(repo)}-`;
	return knownRepos
		.map(other => tmuxSessionRepo(other))
		.filter(other => other.startsWith(own))
		.flatMap(other => SESSION_KINDS.map(kind => `${kind}-${other}-`));
}

export async function focusPane(
	paneId: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	try {
		await readTmux(run, ['select-pane', '-t', paneId]);
	} catch (error) {
		log.warn(`Failed to focus pane ${paneId}`, error as Error);
	}
}

/**
 * An inner-socket runner for the startup maintenance passes, which each begin
 * by listing the sessions. The listing is reused until a pass renames or kills
 * a session.
 */
export function sharedSessionListingRunner(
	run: OuterTmuxRunner,
): OuterTmuxRunner {
	let listing: ReturnType<OuterTmuxRunner> | undefined;
	return (args, input) => {
		if (args[0] !== 'list-sessions') {
			listing = undefined;
			return run(args, input);
		}

		listing ??= run(args, input);
		return listing;
	};
}

/**
 * Rename live legacy `claude-{repo}-{key}` sessions on the inner socket to
 * their `agent-{repo}-{key}` names. The tmux runtime runs it when the TUI
 * starts, before the orphan reap, and before it first reads or types into an
 * agent, which a CLI verb can do before the TUI restarts.
 * start-agent-session.sh does the same for the one space idow opens.
 *
 * A legacy session whose `agent-` name is already taken (an old and a new
 * build both launched the space during the upgrade) is killed: pappardelle
 * only ever attaches the `agent-` session, and the orphan reaper keeps both
 * for a registered key, so the legacy process would otherwise run unseen
 * forever.
 *
 * Returns the number of sessions renamed.
 */
export function migrateLegacyAgentSessions(
	repo: string,
	runner: OuterTmuxRunner,
	knownRepos: string[],
): number {
	try {
		const agentPrefix = sessionPrefix('agent', repo);
		const legacyPrefix = sessionPrefix('claude', repo);
		const siblingPrefixes = siblingRepoPrefixes(repo, knownRepos);

		const result = runner(['list-sessions', '-F', '#{session_name}']);
		if (result.status !== 0) {
			return 0;
		}

		const sessions = result.stdout.trim().split('\n');
		const existing = new Set(sessions);
		let renamed = 0;
		for (const name of sessions) {
			if (!name.startsWith(legacyPrefix)) continue;
			if (siblingPrefixes.some(prefix => name.startsWith(prefix))) continue;
			const target = `${agentPrefix}${name.slice(legacyPrefix.length)}`;
			if (existing.has(target)) {
				runner(['kill-session', '-t', exactSessionTarget(name)]);
				log.warn(
					`Killed legacy session ${name}: ${target} already exists and is the one pappardelle attaches`,
				);
				continue;
			}
			if (renameLegacySession(name, target, runner)) {
				renamed++;
			}
		}
		return renamed;
	} catch {
		return 0;
	}
}

/**
 * Detach from any tmux session running in a pane
 * This sends the detach command (prefix + d) to the nested tmux
 */
// ============================================================================
// Tmux Dimension Helpers
// ============================================================================

/**
 * Build the `tmux display-message` argv for reading a pane format variable.
 */
export function paneQueryArgs(format: string, paneId?: string): string[] {
	const args = ['display-message', '-p'];
	if (paneId) args.push('-t', paneId);
	args.push(format);
	return args;
}

async function recordPaneSampleAsync(
	viewer: TmuxViewer,
	layout: PaneLayout,
	run: AsyncTmuxRunner,
): Promise<WindowGeometry> {
	const geometry = parseWindowGeometry(
		await readTmux(run, paneGeometryArgs(layout.listPaneId)),
	);
	recordGeometry(viewer, geometry, layout);
	return geometry;
}

// tmux rounds split sizes; sample the resulting window and side panes together
// so rounding or a concurrent window resize cannot masquerade as a hand-drag.
function recordGeometry(
	viewer: TmuxViewer,
	snapshot: WindowGeometry,
	layout: PaneLayout,
): void {
	viewer.lastWindowSize = snapshot.window;
	viewer.lastRailWidth = paneGeometry(snapshot, layout.listPaneId).cols;
	viewer.lastCompanionWidth = companionColumnWidth(snapshot, layout);
}

async function readPaneSize(paneId: string): Promise<PaneGeometry | undefined> {
	const read = await runTmux(paneGeometryArgs(paneId));
	return read.status === 0
		? parseWindowGeometry(read.stdout).panes.get(paneId)
		: undefined;
}

/**
 * Get the number of active spaces from the persisted registry.
 * Uses the space registry (JSON file) as the single source of truth,
 * rather than querying tmux sessions directly. This ensures correct
 * counts even when pappardelle starts after a tmux server kill/reboot.
 */
export function getActiveSpaceCount(registry: SpaceRegistryDao): number {
	return listOpenSpaces(registry).length;
}

/**
 * What the layout depends on, read from the repo's config and the space
 * registry: for a layout no host passed its inputs to.
 */
async function storedLayoutInputs(viewer: TmuxViewer): Promise<LayoutInputs> {
	const {config} = viewer.spaces.config.current();
	return {
		spaceCount: getActiveSpaceCount(viewer.spaces.daos.registry),
		paneWidths: config ? getPaneWidths(config) : {},
		spaceCompanionWidth: null,
		listLines: config && getListLayout(config) === 'two_line' ? 2 : 1,
	};
}

/**
 * The plan for a window of `geometry` cells, with the user's drags and the
 * shown space's own companion width. A dragged width replaces the configured
 * one for that pane. Once either side has been dragged, claude takes whatever
 * is left, the same as under the mouse.
 */
function planWindow(
	viewer: TmuxViewer,
	geometry: {cols: number; rows: number},
	inputs: LayoutInputs,
): PlannedLayout {
	const dragged =
		viewer.railWidthOverride !== null || viewer.companionWidthOverride !== null;
	return planLayout(geometry, {
		...inputs,
		paneWidths: {
			rail: viewer.railWidthOverride ?? inputs.paneWidths.rail,
			companion: viewer.companionWidthOverride ?? inputs.paneWidths.companion,
			claude: dragged ? null : inputs.paneWidths.claude,
		},
		spaceCompanionWidth:
			viewer.spaceCompanionWidth?.width ?? inputs.spaceCompanionWidth ?? null,
	});
}

/**
 * The viewer panes a plan splits off the rail, each taking its cells from the
 * rail's pane. The rightmost is made first, so no split needs another's id:
 * rail on top and the agent below, or rail, agent and companion from left to
 * right.
 */
export function viewerSplits(
	plan: PlannedLayout,
): Array<{role: 'agent' | 'companion'; flag: '-h' | '-v'; cells: number}> {
	if (plan.stacked)
		return [{role: 'agent', flag: '-v', cells: plan.agentHeight}];
	const agent = {role: 'agent', flag: '-h', cells: plan.agentWidth} as const;
	return plan.companionWidth === null
		? [agent]
		: [{role: 'companion', flag: '-h', cells: plan.companionWidth}, agent];
}

/**
 * Set up the pane layout for pappardelle
 * Returns pane IDs for [list, agentViewer, companionViewer]
 *
 * Layout depends on screen width:
 * - Narrow screens (< 90 chars): Vertical layout [list on top] [agent below], no companion
 * - Wide screens (>= 90 chars): Horizontal layout [list] [claude] [companion]
 *
 * Asynchronous so the caller can load the renderer while tmux works.
 */
export async function setupPappardellLayout(
	viewer: TmuxViewer,
	inputs?: LayoutInputs,
): Promise<PaneLayout | null> {
	const done = startupTrace.current?.begin('layout-setup');
	try {
		const listPaneId = process.env['TMUX_PANE'];
		if (!listPaneId) {
			log.error('TMUX_PANE environment variable not set');
			done?.('failed');
			return null;
		}

		const cwd = process.cwd();

		// Before the splits the rail's own terminal is the whole pane.
		const {columns, rows} = process.stdout;
		const initial =
			columns && rows ? {cols: columns, rows} : await readPaneSize(listPaneId);
		const size = initial ?? DEFAULT_GEOMETRY;
		const layout = planWindow(
			viewer,
			size,
			inputs ?? (await storedLayoutInputs(viewer)),
		);

		log.info(
			`Terminal size: ${size.cols}x${size.rows}, layout: ${layout.direction}`,
		);

		// A split makes its new pane the target of an untargeted command that
		// follows it in the same list, which is how each pane gets its title
		// before its id is known.
		const splits = viewerSplits(layout).flatMap(
			({role, flag, cells}, index) => {
				const title =
					role === 'agent' ? AGENT_PANE_TITLE : COMPANION_FRAME_TITLE;
				return [
					...(index === 0 ? [] : [';']),
					'split-window',
					flag,
					'-t',
					listPaneId,
					'-c',
					tmuxFormatLiteral(cwd),
					'-l',
					String(cells),
					'-P',
					'-F',
					'#{pane_id}',
					awaitingFrameCommand(viewer, title),
					';',
					'set-option',
					'-p',
					PANE_TITLE_OPTION,
					title,
				];
			},
		);
		const {hasCompanion} = layout;

		// Ordered so the measurements are taken before the two server options,
		// the likeliest to be refused.
		const windowSetup = [
			...paneTitleArgs(listPaneId, RAIL_PANE_TITLE),
			';',
			...windowChromeArgs(listPaneId),
			';',
			'select-pane',
			'-t',
			listPaneId,
			';',
			...paneGeometryArgs(listPaneId),
			';',
			...railPassthroughArgs(listPaneId),
			';',
			...railHookArgs(listPaneId),
			';',
			...FOCUS_EVENTS_ARGS,
			';',
			...synchronizedOutputArgs(),
		];

		const panesDone = startupTrace.current?.begin('setup-panes');
		const [created] = await Promise.all([
			runSetup([...splits, ';', ...windowSetup]),
			hideDividers(listPaneId),
			enableInnerSynchronizedOutput(viewer.spaces.innerSocket),
		]);
		const lines = created.stdout.trim().split('\n');
		const paneIds = lines.filter(line => /^%\d+$/.test(line));
		// tmux stops at the first split that fails, so a single id from two
		// splits is the pane that was to be the companion. It hosts the agent.
		const agentViewerPaneId = paneIds.at(-1);
		const companionViewerPaneId =
			hasCompanion && paneIds.length === 2 ? paneIds[0]! : '';
		if (!agentViewerPaneId) {
			log.error(`Failed to create agent viewer pane: ${created.stderr}`);
			panesDone?.('failed');
			done?.('failed');
			return null;
		}

		for (const paneId of paneIds) registerAwaitingFrame(viewer, paneId);
		let geometry = lines.filter(line => !paneIds.includes(line)).join('\n');
		if (!created.ok) {
			// The list stopped part-way, so the window is set up on its own.
			log.error(`Failed to create a viewer pane: ${created.stderr}`);
			const retried = await runSetup(windowSetup);
			geometry = retried.stdout;
			if (!retried.ok)
				log.warn(
					`Failed to finish setting up the layout window: ${retried.stderr}`,
				);
		}

		panesDone?.();
		log.info(
			layout.stacked
				? `Vertical layout: list=${layout.listHeight} rows, agent=${layout.agentHeight} rows`
				: `Horizontal layout: list=${layout.listWidth}, agent=${layout.agentWidth}, companion=${layout.companionWidth}`,
		);
		log.info(
			`Set up pappardelle layout: list=${listPaneId}, agent=${agentViewerPaneId}, companion=${
				companionViewerPaneId || '(none)'
			}`,
		);

		try {
			const snapshot = parseWindowGeometry(geometry);
			recordGeometry(viewer, snapshot, {
				listPaneId,
				agentViewerPaneId,
				companionViewerPaneId,
			});
			await setInnerDefaultSize(
				paneGeometry(snapshot, agentViewerPaneId),
				viewer.spaces.innerSocket,
				runTmux,
			);
		} catch {
			viewer.lastWindowSize = null;
			viewer.lastRailWidth = null;
			viewer.lastCompanionWidth = null;
		}

		done?.();
		void closeOrphanedViewerPanes(listPaneId, paneIds);

		return {listPaneId, agentViewerPaneId, companionViewerPaneId};
	} catch (err) {
		log.error(
			'Failed to set up pappardelle layout',
			err instanceof Error ? err : undefined,
		);
		done?.('failed');
		return null;
	}
}

const RAIL_PANE_TITLE = 'rail';

/**
 * The viewer panes a rail left behind when it was killed or crashed: frame
 * hosts in this rail's window that it did not create, and frame hosts in a
 * window of the session that no rail runs in. `listing` is one line per pane
 * of the session: window id, pane id, pane title option and start command,
 * tab-separated. Exported for tests.
 */
export function orphanedViewerPanes(
	listing: string,
	listPaneId: string,
	viewerPaneIds: readonly string[],
): string[] {
	const panes = listing
		.split('\n')
		.filter(Boolean)
		.map(line => {
			const [windowId, paneId, title, ...command] = line.split('\t');
			return {windowId, paneId: paneId!, title, command: command.join('\t')};
		});
	const ownWindow = panes.find(pane => pane.paneId === listPaneId)?.windowId;
	const railWindows = new Set(
		panes
			.filter(pane => pane.title === RAIL_PANE_TITLE)
			.map(pane => pane.windowId),
	);
	return panes
		.filter(
			pane =>
				/--internal-pane-frame|pane-frame-cli/.test(pane.command) &&
				!viewerPaneIds.includes(pane.paneId) &&
				(pane.windowId === ownWindow || !railWindows.has(pane.windowId)),
		)
		.map(pane => pane.paneId);
}

async function closeOrphanedViewerPanes(
	listPaneId: string,
	viewerPaneIds: readonly string[],
): Promise<void> {
	const listed = await runSetup([
		'list-panes',
		'-s',
		'-t',
		listPaneId,
		'-F',
		`#{window_id}\t#{pane_id}\t#{${PANE_TITLE_OPTION}}\t#{pane_start_command}`,
	]);
	if (!listed.ok) return;
	const orphans = orphanedViewerPanes(listed.stdout, listPaneId, viewerPaneIds);
	if (orphans.length === 0) return;
	log.info(
		`Closing viewer panes left by an earlier rail: ${orphans.join(' ')}`,
	);
	await runSetup(
		orphans.flatMap((paneId, index) => [
			...(index === 0 ? [] : [';']),
			'kill-pane',
			'-t',
			paneId,
		]),
	);
}

// A command list that stops part-way has still printed what its earlier
// commands had to say, which the caller needs.
async function runSetup(
	args: string[],
): Promise<{ok: boolean; stdout: string; stderr: string}> {
	const result = await runTmux(args);
	if (result.status !== null) {
		return {
			ok: result.status === 0,
			stdout: result.stdout,
			stderr: result.stderr ?? '',
		};
	}

	const {noStatus} = result;
	return {
		ok: false,
		stdout: 'stdout' in noStatus ? noStatus.stdout : '',
		stderr: tmuxFailure(result),
	};
}

/** A switch that missed because the session or the viewer's client is gone. */
function missedSessionOrClient(result: TmuxResult): boolean {
	return refusedWith(result, /^can't find (?:session|client):/m);
}

/** The profile a space was created with; the main space has none. */
function savedSpaceProfile(
	states: Pick<SpaceStateDao, 'read'>,
	issueKey: string,
): string | undefined {
	return issueKey === MAIN_WORKTREE_KEY
		? undefined
		: states.read(issueKey)?.profile;
}

/**
 * The agent profile running in a space: the one its agent session was last
 * started with, else the one its profile selects. A stored name the config no
 * longer defines falls back too.
 */
export function runningAgentProfile(
	states: Pick<SpaceStateDao, 'read'>,
	config: PappardelleConfig,
	issueKey: string,
	issueTitle?: string,
): ResolvedAgentProfile {
	const state = states.read(issueKey);
	return getSpaceAgentProfile(config, issueKey, {
		agentProfile: state?.agentProfile,
		issueTitle,
		profile: savedSpaceProfile(states, issueKey),
		stationChef: state?.stationChef,
	});
}

/**
 * The name the agent viewer's frame gives a space's agent. Without a config
 * the built-in claude profile runs; an invalid one holds the agent back.
 */
export function spaceAgentName(
	states: Pick<SpaceStateDao, 'read'>,
	load: ConfigLoad,
	issueKey: string,
	issueTitle?: string,
): string {
	switch (load.kind) {
		case 'valid': {
			return agentDisplayName(
				runningAgentProfile(states, load.config, issueKey, issueTitle),
			);
		}

		case 'missing': {
			return agentDisplayName(DEFAULT_RESOLVED_AGENT_PROFILE);
		}

		case 'invalid': {
			return AGENT_NAME_FALLBACK;
		}
	}
}

/**
 * Agents launched before spaces stored the agent profile they started with
 * told their hook in the session env instead, so their hook records nothing
 * until it is stored. The agent that started last is the one running. A space
 * whose agent never recorded an id stays unknown until it relaunches.
 */
export async function storeLaunchedAgentProfiles(
	config: PappardelleConfig,
	sessions: Pick<AgentSessionsDao, 'keys' | 'latestProfile'>,
	states: Pick<SpaceStateDao, 'read' | 'write'>,
): Promise<void> {
	for (const key of sessions.keys()) {
		if (states.read(key)?.agentProfile) continue;
		const name = sessions.latestProfile(key);
		if (!name || checkAgentProfile(config, name).kind !== 'known') continue;
		const {isClaude} = getNamedAgentProfile(config, name);
		await states.write(key, {agentProfile: {name, isClaude}});
	}
}

/** What showing a space needs from the TUI. */
export type ViewerRequest = {
	signal?: AbortSignal;
	run?: AsyncTmuxRunner;
	/** The agent frame's title on a switch that starts nothing. */
	title: string;
	start: () => Promise<SpaceStart>;
	started?: () => Promise<void>;
};

// What tmux says of a pane that no longer exists; the wording depends on the
// command.
const PANE_GONE = /^(?:can't find pane|no such pane):/m;

function notShown(
	signal: AbortSignal | undefined,
	reason: string,
): ShowOutcome {
	return signal?.aborted ? {kind: 'cancelled'} : {kind: 'failed', reason};
}

function failureText(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return error.cause === undefined
		? error.message
		: `${error.message}: ${failureText(error.cause)}`;
}

/**
 * Attach viewer panes to a space's sessions
 *
 * Uses tmux switch-client for instant, invisible session switching when a nested
 * client already exists in the viewer pane. Falls back to respawning the pane
 * with an attach command for the initial attachment.
 */
export async function showInViewers(
	viewer: TmuxViewer,
	layout: PaneLayout,
	issueKey: string,
	request: ViewerRequest,
): Promise<ShowOutcome> {
	const show = attachViewers(viewer, layout, issueKey, request);
	viewer.showing = Promise.allSettled([show]);
	return show;
}

async function attachViewers(
	viewer: TmuxViewer,
	layout: PaneLayout,
	issueKey: string,
	request: ViewerRequest,
): Promise<ShowOutcome> {
	const {agentViewerPaneId} = layout;
	const companionViewerPaneId = viewer.closedCompanionPanes.has(
		layout.companionViewerPaneId,
	)
		? ''
		: layout.companionViewerPaneId;
	const traceDone = startupTrace.current?.begin('attachment');
	const {signal} = request;

	const run: AsyncTmuxRunner = async args => {
		signal?.throwIfAborted();
		const result = await (request.run ?? runTmux)(args);
		signal?.throwIfAborted();
		return result;
	};
	if (signal?.aborted) {
		traceDone?.('cancelled');
		return {kind: 'cancelled'};
	}
	const paneIds = JSON.stringify([agentViewerPaneId, companionViewerPaneId]);
	if (viewer.viewerPaneIds !== paneIds) {
		clearCurrentlyViewingSpace(viewer);
		viewer.viewerPaneIds = paneIds;
	}
	if (
		viewer.currentlyViewingSpace === issueKey &&
		!(await agentViewerLost(viewer, request.run ?? runTmux))
	) {
		traceDone?.();
		return {kind: 'shown'};
	}
	// A viewer attached again for the space on screen leaves the focus where the
	// user has it, which may be the companion.
	const focusPaneId =
		viewer.lastShownSpace === issueKey ? undefined : layout.listPaneId;
	// An interrupted switch may have moved only one pane. Never let the
	// previous space's cache short-circuit the next request in that case.
	viewer.currentlyViewingSpace = null;
	const sessions = spaceSessionNames(
		viewer.spaces.daos.spaceIdentities,
		issueKey,
	);
	if (!sessions) {
		traceDone?.('failed');
		return {kind: 'failed', reason: `${issueKey} has no stored session names`};
	}

	// A split that fails to show leaves the agent and companion attached.
	// `listing` is the session listing the attach asked for along with its own
	// commands, which saves this a tmux call of its own.
	const syncSplitsAfterAttach = async (
		listing?: string,
	): Promise<ShowOutcome> => {
		try {
			await syncCompanionSplits(
				viewer,
				{agentViewerPaneId, companionViewerPaneId},
				issueKey,
				{
					// Not cut short by a newer selection: half-made split panes would
					// stay on screen. The next attach's sync waits for this one.
					run: request.run ?? runTmux,
					listing,
				},
			);
		} catch (err) {
			if (signal?.aborted) return {kind: 'cancelled'};
			log.warn(
				`Failed to show the companion splits of ${issueKey}`,
				err instanceof Error ? err : undefined,
			);
		}

		return {kind: 'shown'};
	};
	if (
		viewer.agentViewerHasClient &&
		viewer.agentViewerTty &&
		(!companionViewerPaneId ||
			(viewer.companionViewerHasClient && viewer.companionViewerTty))
	) {
		const fastAgentTitle = request.title;
		const fastAgentTty = viewer.agentViewerTty;
		const fastSwitch = async (): Promise<ShowOutcome | 'missed'> => {
			const commands = [
				'switch-client',
				'-c',
				fastAgentTty,
				'-t',
				exactSessionTarget(sessions.agent),
			];
			if (companionViewerPaneId)
				commands.push(
					';',
					'has-session',
					'-t',
					exactSessionTarget(sessions.companion),
				);
			// After the switch, so a session not created yet still fails as a
			// missing session.
			commands.push(
				';',
				...viewerSessionArgs(sessions.agent, fastAgentTitle),
				';',
				...SPLIT_LIST_ARGS,
			);
			// Existing clients can switch directly. tmux validates both targets;
			// an exited client or missing session falls back to setup below.
			const switchArgs = innerTmuxArgs(commands, viewer.spaces.innerSocket);
			const switched = await run(switchArgs);
			if (missedSessionOrClient(switched)) return 'missed';
			const listing = tmuxStdout(switchArgs, switched);
			await readTmux(
				run,
				agentTitleAndFocusArgs(agentViewerPaneId, fastAgentTitle, focusPaneId),
			);
			// Not cut short by a newer selection once the companion has left for
			// the placeholder: it would stay there, blank, under this space.
			const switchCompanion = async (): Promise<'switched' | 'missed'> => {
				if (!companionViewerPaneId) return 'switched';
				const args = innerTmuxArgs(
					[
						'switch-client',
						'-c',
						viewer.companionViewerTty!,
						'-t',
						exactSessionTarget(sessions.companion),
						';',
						...viewerSessionArgs(sessions.companion, COMPANION_FRAME_TITLE),
					],
					viewer.spaces.innerSocket,
				);
				const result = await (request.run ?? runTmux)(args);
				if (missedSessionOrClient(result)) return 'missed';
				tmuxStdout(args, result);
				return 'switched';
			};
			// Splits on either side change main's size. Its client waits on a
			// placeholder meanwhile, so neither space's program is resized twice.
			const rearranged =
				companionViewerPaneId &&
				(viewer.shownSplits.length > 0 ||
					parseCompanionListing(listing, sessions.companion).splits.length > 0);
			if (!rearranged) {
				if ((await switchCompanion()) === 'missed') return 'missed';
			} else {
				await ensureParking(viewer.spaces.innerSocket, run);
				const parkArgs = innerTmuxArgs(
					[
						'switch-client',
						'-c',
						viewer.companionViewerTty!,
						'-t',
						exactSessionTarget(COMPANION_PLACEHOLDER_SESSION),
					],
					viewer.spaces.innerSocket,
				);
				const parked = await run(parkArgs);
				if (missedSessionOrClient(parked)) return 'missed';
				tmuxStdout(parkArgs, parked);
			}

			viewer.currentlyViewingSpace = issueKey;
			viewer.lastShownSpace = issueKey;
			let shown: ShowOutcome;
			try {
				shown = await syncSplitsAfterAttach(listing);
			} catch (error) {
				if (rearranged) await switchCompanion();
				throw error;
			}

			if (rearranged && (await switchCompanion()) === 'missed') return 'missed';
			return shown;
		};

		// Sessions are created on first visit, so a workspace that hasn't been
		// opened yet always misses here, as does a viewer whose client left
		// when the session it showed ended.
		const message = `Fast workspace switch to ${issueKey} failed; retrying with session discovery`;
		try {
			const shown = await fastSwitch();
			if (shown !== 'missed') {
				traceDone?.(shown.kind === 'shown' ? undefined : 'cancelled');
				return shown;
			}

			if (signal?.aborted) {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			log.debug(message);
		} catch (err) {
			if (signal?.aborted) {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			log.warn(message, err instanceof Error ? err : undefined);
		}

		clearCurrentlyViewingSpace(viewer);
		viewer.viewerPaneIds = paneIds;
	}
	let splitListing: string | undefined;
	try {
		const policies = await request.start();
		// Complete session creation and command launch together so a superseded
		// selection can't leave an existing session with no agent running.
		// A broken config would start the space's programs with the wrong
		// commands, and they keep running after the config is fixed.
		const prepared = await Promise.allSettled([
			ensureAgentSession(
				viewer.spaces,
				issueKey,
				policies.agent,
				request.run ?? runTmux,
			),
			companionViewerPaneId && policies.companion
				? ensureCompanionSession(
						viewer.spaces,
						issueKey,
						policies.companion,
						request.run ?? runTmux,
					)
				: Promise.resolve(null),
		]);
		signal?.throwIfAborted();
		const [agent, companion] = prepared;
		if (agent.status === 'rejected')
			throw new Error('Agent preparation failed', {cause: agent.reason});
		if (companion.status === 'rejected')
			throw new Error('Companion preparation failed', {
				cause: companion.reason,
			});
		await request.started?.();
		const hasAgentSession = ensuredRunning(agent.value);
		const hasCompanionSession =
			companion.value !== null && ensuredRunning(companion.value);
		// After the launch, which records the profile it started.
		const agentTitle = policies.title();

		const viewersDone = startupTrace.current?.begin('viewer-attachment');
		try {
			// A frame still waiting for its first program has no client to find.
			const unstarted =
				viewer.awaitingFrames.has(agentViewerPaneId) &&
				(!companionViewerPaneId ||
					viewer.awaitingFrames.has(companionViewerPaneId));
			const [agentTty, companionTty, clients] = unstarted
				? ['', companionViewerPaneId ? '' : null, new Set<string>()]
				: await Promise.all([
						viewer.agentViewerTty || getViewerClientTty(agentViewerPaneId, run),
						companionViewerPaneId
							? viewer.companionViewerTty ||
								getViewerClientTty(companionViewerPaneId, run)
							: null,
						innerClientTtys(viewer.spaces.innerSocket, run),
					]);
			const hasClient = (tty: string | null) =>
				Boolean(tty && clients.has(tty));
			// One call on the inner socket: the features a new client needs, which
			// apply when it attaches, then each session's own options.
			const sessionSetup = [
				...((hasAgentSession && !hasClient(agentTty)) ||
				(hasCompanionSession && !hasClient(companionTty))
					? [frameTerminalFeaturesArgs(), FRAME_ESCAPE_TIME_ARGS]
					: []),
				...(hasAgentSession
					? [viewerSessionArgs(sessions.agent, agentTitle)]
					: []),
				...(hasCompanionSession
					? [viewerSessionArgs(sessions.companion, COMPANION_FRAME_TITLE)]
					: []),
			];
			// Listed with the setup only when there is a session, and so a server.
			if (sessionSetup.length > 0)
				splitListing = await readTmux(
					run,
					innerTmuxArgs(
						joinCommands([...sessionSetup, SPLIT_LIST_ARGS]),
						viewer.spaces.innerSocket,
					),
				);

			const attach = async (
				paneId: string,
				tty: string | null,
				session: string,
				exists: boolean,
				title: string,
				program: 'agent' | 'companion',
			): Promise<{attached: boolean; tty: string} | 'pane-gone'> => {
				if (exists && hasClient(tty)) {
					await switchClientToSession(
						tty!,
						session,
						viewer.spaces.innerSocket,
						run,
					);
					return {attached: true, tty: tty!};
				}
				const command = exists
					? nestedAttachCommand(session, viewer.spaces.innerSocket)
					: viewerNoSessionCommand(issueKey, program);
				const startArgs = viewerStartArgs(viewer, paneId, command, title);
				const started = await run(startArgs);
				if (refusedWith(started, PANE_GONE)) return 'pane-gone';
				tmuxStdout(startArgs, started);
				// The fast path finds the respawned frame's nested client by its tty.
				return {
					attached: exists,
					tty: exists ? await awaitViewerClientTty(paneId, run) : '',
				};
			};
			const attached = await Promise.allSettled([
				attach(
					agentViewerPaneId,
					agentTty,
					sessions.agent,
					hasAgentSession,
					agentTitle,
					'agent',
				),
				companionViewerPaneId
					? attach(
							companionViewerPaneId,
							companionTty,
							sessions.companion,
							hasCompanionSession,
							COMPANION_FRAME_TITLE,
							'companion',
						)
					: Promise.resolve(null),
			]);
			signal?.throwIfAborted();
			const [agentAttachment, companionAttachment] = attached;
			if (agentAttachment.status === 'rejected')
				throw new Error('Agent attachment failed', {
					cause: agentAttachment.reason,
				});
			if (agentAttachment.value === 'pane-gone')
				throw new Error('Agent attachment failed: its viewer pane has closed');
			if (companionAttachment.status === 'rejected')
				throw new Error('Companion attachment failed', {
					cause: companionAttachment.reason,
				});
			if (companionAttachment.value === 'pane-gone') {
				viewer.closedCompanionPanes.add(companionViewerPaneId);
				log.info(
					`Companion pane ${companionViewerPaneId} has closed; showing the agent only`,
				);
			}

			await readTmux(
				run,
				agentTitleAndFocusArgs(agentViewerPaneId, agentTitle, focusPaneId),
			);
			({attached: viewer.agentViewerHasClient, tty: viewer.agentViewerTty} =
				agentAttachment.value);
			if (
				companionAttachment.value &&
				companionAttachment.value !== 'pane-gone'
			) {
				({
					attached: viewer.companionViewerHasClient,
					tty: viewer.companionViewerTty,
				} = companionAttachment.value);
			}
			viewersDone?.();
		} catch (error) {
			viewersDone?.(signal?.aborted ? 'cancelled' : 'failed');
			throw error;
		}
		viewer.currentlyViewingSpace = issueKey;
		viewer.lastShownSpace = issueKey;
		const shown = await syncSplitsAfterAttach(splitListing);
		traceDone?.(shown.kind === 'shown' ? undefined : 'cancelled');
		return shown;
	} catch (err) {
		// A respawn can recycle a pty even when its sibling attachment fails.
		clearCurrentlyViewingSpace(viewer);
		traceDone?.(signal?.aborted ? 'cancelled' : 'failed');
		// showSpace puts the reason in the rail's error list.
		return notShown(
			signal,
			`could not attach the viewers to ${issueKey}: ${failureText(err)}`,
		);
	}
}

// ============================================================================
// Companion splits in the outer window
// ============================================================================

/**
 * A companion split the TUI shows in an outer pane of its own, with its own
 * frame. Only the space on screen has these panes; switching to a space whose
 * splits are arranged the same way moves their clients instead.
 */
type ShownSplit = {
	name: string;
	session: string;
	split: SplitDirection;
	order: number;
	paneId: string;
	tty: string;
	/** Its size along its axis when the TUI last moved the panes. */
	size: number | null;
	/** Its stored size when the TUI last showed it, to tell a new one apart. */
	stored: PaneWidth | null;
};

export function companionSplitPaneIds(viewer: TmuxViewer): string[] {
	return viewer.shownSplits.map(split => split.paneId);
}

/** True once after a sync was put off because a dialog had the rail zoomed. */
export function takePendingSplitSync(viewer: TmuxViewer): boolean {
	const pending = viewer.splitSyncPending;
	viewer.splitSyncPending = false;
	return pending;
}

/**
 * The companion column is everything right of the agent pane, so a split
 * beside main counts toward `companion width` as main does.
 */
export function companionColumnWidth(
	geometry: WindowGeometry,
	layout: Pick<PaneLayout, 'agentViewerPaneId' | 'companionViewerPaneId'>,
): number | null {
	// The companion pane closes when the shell left in it exits.
	if (!geometry.panes.has(layout.companionViewerPaneId)) return null;
	const agent = geometry.panes.get(layout.agentViewerPaneId);
	return agent ? geometry.window.width - agent.right - 2 : null;
}

export async function measureCompanionColumnWidth(
	layout: Pick<PaneLayout, 'agentViewerPaneId' | 'companionViewerPaneId'>,
	run: AsyncTmuxRunner = runTmux,
): Promise<number | null> {
	if (!layout.companionViewerPaneId) return null;
	return companionColumnWidth(
		parseWindowGeometry(
			await readTmux(run, paneGeometryArgs(layout.companionViewerPaneId)),
		),
		layout,
	);
}

function alongSplit(pane: PaneGeometry, split: SplitDirection): number {
	return split === 'right' ? pane.cols : pane.rows;
}

/**
 * A split whose size changed while the window's didn't had its border moved
 * by hand. The size is kept on its session, in cells, so the split opens at
 * it next time, and in `splits`, the listing this sync lays out.
 */
async function rememberSplitDrags(
	viewer: TmuxViewer,
	measured: WindowGeometry,
	column: number | null,
	splits: CompanionSplit[],
	run: AsyncTmuxRunner,
): Promise<void> {
	// A split that closed gave its cells to a neighbour; that's no drag.
	if (viewer.shownSplits.some(split => !measured.panes.has(split.paneId)))
		return;
	for (const split of viewer.shownSplits) {
		// A grid cell evens out again at the next layout, so its drag is not kept.
		if (split.stored === null) continue;
		// A new column width moves every split beside main with it; that is
		// `companion width` or the agent pane's border, not this split's.
		if (split.split === 'right' && column !== viewer.splitSizesColumn) continue;
		const listed = splits.find(each => each.session === split.session);
		// A size set since it was shown (companion resize) wins over a drag.
		if (listed && listed.size !== split.stored) continue;
		const pane = measured.panes.get(split.paneId)!;
		const dragged = nextSizeOverride({
			previousWindow: viewer.splitSizesWindow,
			currentWindow: measured.window,
			previousSize: split.size,
			currentSize: alongSplit(pane, split.split),
			currentOverride: null,
		});
		if (dragged === null) continue;
		split.size = dragged;
		split.stored = dragged;
		if (listed) listed.size = dragged;
		log.info(`Companion split ${split.session} resized by hand: ${dragged}`);
		// The splits listed may be another space's, the one being switched to,
		// so the arrangement kept is the shown split's own.
		if (viewer.shownSplitsSpace)
			viewer.spaces.resumePanes.keepArrangement(viewer.shownSplitsSpace, split);
		try {
			await readTmux(
				run,
				innerTmuxArgs(
					splitOptionArgs(split.session, 'size', dragged),
					viewer.spaces.innerSocket,
				),
			);
		} catch (err) {
			log.warn(
				`Failed to keep the size of ${split.session}`,
				err instanceof Error ? err : undefined,
			);
		}
	}
}

function recordSplitSizes(
	viewer: TmuxViewer,
	measured: WindowGeometry,
	column: number | null,
): void {
	viewer.splitSizesWindow = measured.window;
	viewer.splitSizesColumn = column;
	for (const split of viewer.shownSplits) {
		const pane = measured.panes.get(split.paneId);
		split.size = pane ? alongSplit(pane, split.split) : null;
	}
}

/** Keep a drag of a shown split's border before the panes move. */
async function keepSplitDrags(
	viewer: TmuxViewer,
	layout: PaneLayout,
	run: AsyncTmuxRunner,
	snapshot?: WindowGeometry,
): Promise<void> {
	if (viewer.shownSplits.length === 0 || !viewer.shownSplitsSpace) return;
	const measured =
		snapshot ??
		parseWindowGeometry(
			await readTmux(run, paneGeometryArgs(layout.listPaneId)),
		);
	const companion = spaceSessionNames(
		viewer.spaces.daos.spaceIdentities,
		viewer.shownSplitsSpace,
	)?.companion;
	if (!companion) return;
	const {splits} = await listCompanion(
		companion,
		viewer.spaces.innerSocket,
		run,
	);
	await rememberSplitDrags(
		viewer,
		measured,
		companionColumnWidth(measured, layout),
		splits,
		run,
	);
}

/**
 * Close the split panes, as before showing others or when the space on
 * screen is closed. One call per pane: tmux skips the rest of a command list
 * after a failure.
 */
export async function closeCompanionSplitPanes(
	viewer: TmuxViewer,
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	viewer.shownSplitSignature = null;
	viewer.shownGridColumns = null;
	while (viewer.shownSplits.length > 0) {
		await killPane(viewer.shownSplits[0]!.paneId, run);
		viewer.shownSplits.shift();
	}
}

const SPLIT_LIST_ARGS = ['list-sessions', '-F', SPLIT_LIST_FORMAT];

async function listCompanionSessions(
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<string> {
	return answeredStdout(await run(innerTmuxArgs(SPLIT_LIST_ARGS, innerSocket)));
}

async function listCompanion(
	companionSession: string,
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<SplitSessionListing> {
	return parseCompanionListing(
		await listCompanionSessions(innerSocket, run),
		companionSession,
	);
}

export type SplitSyncOutcome = 'applied' | 'deferred' | 'no-pane';

/**
 * Show the space's companion splits in framed outer panes split off the
 * companion pane. Runs inside the attachment queue, so two syncs never both
 * decide to split.
 *
 * Splitting or killing a pane unzooms the window, so while a dialog has the
 * rail zoomed this only notes that a sync is owed (`takePendingSplitSync`).
 */
export async function syncCompanionSplits(
	viewer: TmuxViewer,
	layout: Pick<PaneLayout, 'agentViewerPaneId' | 'companionViewerPaneId'>,
	issueKey: string,
	options: {
		run?: AsyncTmuxRunner;
		/** The inner sessions in SPLIT_LIST_FORMAT, when the caller just listed them. */
		listing?: string;
	} = {},
): Promise<SplitSyncOutcome> {
	const run = options.run ?? runTmux;
	const identity = storedIdentity(viewer.spaces.daos.spaceIdentities, issueKey);
	if (!identity) return 'no-pane';
	const {companionSession} = identity.tmux;
	const {splits: listed} = parseCompanionListing(
		options.listing ??
			(await listCompanionSessions(viewer.spaces.innerSocket, run)),
		companionSession,
	);

	// rebuildLayout takes the split panes down with the companion pane.
	if (!layout.companionViewerPaneId && viewer.shownSplits.length === 0)
		return 'no-pane';
	if (listed.length === 0 && viewer.shownSplits.length === 0) return 'applied';

	const measure = async () =>
		parseWindowGeometry(
			await readTmux(run, paneGeometryArgs(layout.agentViewerPaneId)),
		);
	let measured = await measure();
	if (measured.window.zoomed) {
		viewer.splitSyncPending = true;
		return 'deferred';
	}

	// The companion pane closes when the shell left in it exits. Splits left
	// beside it would go on showing the space they were made for.
	if (!measured.panes.has(layout.companionViewerPaneId)) {
		await closeCompanionSplitPanes(viewer, run);
		return 'no-pane';
	}

	let column = companionColumnWidth(measured, layout);
	await rememberSplitDrags(viewer, measured, column, listed, run);
	const area = {width: column ?? 0, height: measured.window.height};
	const fitting = companionLayout(listed, area);
	const splits = listed.filter(
		(_, index) => fitting.placements[index]!.kind !== 'hidden',
	);
	if (splits.length < listed.length)
		log.info(
			`Companion of ${issueKey} has room for ${splits.length} of its ${listed.length} splits`,
		);
	const plan =
		splits.length < listed.length ? companionLayout(splits, area) : fitting;
	// Panes resize but can't move between rows, so a grid on screen keeps its
	// panes only while it keeps its number of columns.
	const sameShape =
		splitSignature(splits) === viewer.shownSplitSignature &&
		plan.grid[0]!.widths.length === viewer.shownGridColumns &&
		viewer.shownSplits.every(
			split => split.tty && measured.panes.has(split.paneId),
		);
	const fit = (panes: WindowGeometry) =>
		viewer.shownSplits.every((split, index) => {
			const pane = panes.panes.get(split.paneId);
			return pane && fitsPlacement(pane, split, plan.placements[index]!);
		});
	// tmux takes a resized pane's cells from whichever neighbour it picks, not
	// always from main. When the panes don't come out at their sizes, they
	// are arranged again at those sizes.
	if (sameShape && !fit(measured)) {
		await resizeSplitPanes(viewer, layout.companionViewerPaneId, plan, run);
		measured = await measure();
	}

	const reuse =
		sameShape &&
		fit(measured) &&
		(await switchSplitClients(viewer, splits, run));
	if (!reuse) {
		const {frames, leaving} = await setAsideFrames(
			viewer,
			splits,
			issueKey,
			measured,
			run,
		);
		await showSplits(viewer, layout.companionViewerPaneId, splits, plan, run, {
			frames,
			leaving,
		});
		viewer.shownSplitSignature = splitSignature(splits);
		viewer.shownGridColumns = plan.grid[0]!.widths.length;
	}

	viewer.shownSplitsSpace = issueKey;
	measured = await measure();
	column = companionColumnWidth(measured, layout);
	recordSplitSizes(viewer, measured, column);
	return 'applied';
}

function fitsPlacement(
	pane: PaneGeometry,
	split: ShownSplit,
	placement: SplitPlacement,
): boolean {
	if (placement.kind === 'hidden') return false;
	return placement.kind === 'side'
		? alongSplit(pane, split.split) === placement.cells
		: pane.cols === placement.width && pane.rows === placement.height;
}

// Sized splits first, then the grid: its rows top to bottom, then each row's
// cells left to right. A resize moves the border after the pane, so the last
// row and the last cell of each take what is left.
async function resizeSplitPanes(
	viewer: TmuxViewer,
	companionViewerPaneId: string,
	plan: CompanionLayout,
	run: AsyncTmuxRunner,
): Promise<void> {
	const resize = async (paneId: string, flag: '-x' | '-y', cells: number) =>
		run(['resize-pane', '-t', paneId, flag, String(cells)]);
	const cellPanes = new Map<string, string>([['0:0', companionViewerPaneId]]);
	for (const [index, split] of viewer.shownSplits.entries()) {
		const placement = plan.placements[index]!;
		if (placement.kind === 'side')
			await resize(
				split.paneId,
				split.split === 'right' ? '-x' : '-y',
				placement.cells,
			);
		else if (placement.kind === 'grid')
			cellPanes.set(`${placement.row}:${placement.column}`, split.paneId);
	}

	for (const [row, {height}] of plan.grid.slice(0, -1).entries())
		await resize(cellPanes.get(`${row}:0`)!, '-y', height);
	for (const [row, {widths}] of plan.grid.entries())
		for (const [column, width] of widths.slice(0, -1).entries())
			await resize(cellPanes.get(`${row}:${column}`)!, '-x', width);
}

// Each split's client moves on its own call, after the agent and main ones,
// so a split whose client is gone rebuilds only the split panes.
async function switchSplitClients(
	viewer: TmuxViewer,
	splits: CompanionSplit[],
	run: AsyncTmuxRunner,
): Promise<boolean> {
	const commands: string[] = [];
	for (const [index, split] of splits.entries()) {
		const shown = viewer.shownSplits[index]!;
		if (commands.length > 0) commands.push(';');
		commands.push(
			'switch-client',
			'-c',
			shown.tty,
			'-t',
			exactSessionTarget(split.session),
			';',
			...viewerSessionArgs(split.session, split.name),
		);
		Object.assign(shown, {
			name: split.name,
			session: split.session,
			order: split.order,
			stored: split.size,
		});
	}

	const switched = await run(
		innerTmuxArgs(commands, viewer.spaces.innerSocket),
	);
	if (switched.status !== 0)
		log.debug('Companion split clients could not switch; reopening the panes');
	return switched.status === 0;
}

// Frames no split is using wait in a detached session of their own, each
// client on an idle placeholder session, so the next space with splits moves
// them in instead of starting new ones.
// Not `pappardelle-`, which every TUI's own session starts with, whatever its
// repo is called.
const PARKING_SESSION_PREFIX = 'pappardelle_parked-';
const PARKING_PLACEHOLDER_SESSION = 'pappardelle-parked';
// Where the companion viewer waits while the column is arranged around it,
// still titled as the companion.
const COMPANION_PLACEHOLDER_SESSION = `${PARKING_PLACEHOLDER_SESSION}-companion`;

/** The outer session this TUI parks its unused frames in. */
export const parkingSession = `${PARKING_SESSION_PREFIX}${process.pid}`;

export function parkedFramePaneIds(viewer: TmuxViewer): string[] {
	return viewer.parkedFrames.map(frame => frame.paneId);
}

async function ensureParking(
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<void> {
	const quiet = async (args: string[]) => run(args);
	await quiet(['new-session', '-d', '-s', parkingSession, 'tail -f /dev/null']);
	// A frame waiting here has no title, rather than its last split's.
	for (const [session, title] of [
		[PARKING_PLACEHOLDER_SESSION, ''],
		[COMPANION_PLACEHOLDER_SESSION, COMPANION_FRAME_TITLE],
	] as const)
		await quiet(
			innerTmuxArgs(
				[
					'new-session',
					'-d',
					'-s',
					session,
					'tail -f /dev/null',
					...hideStatusBarArgs(session),
					';',
					...viewerSessionArgs(session, title),
				],
				innerSocket,
			),
		);
}

/**
 * Picks a frame for each of `splits`: the ones on screen first, then the
 * most recently parked, then new ones. The rest are parked. A frame takes
 * about 150ms to start, and a dozen starting at once well over a second,
 * while moving one is a tmux call. Every frame's client is on the
 * placeholder session, so moving it resizes no program. `leaving` are the
 * frames still in the column, which `showSplits` takes out.
 */
async function setAsideFrames(
	viewer: TmuxViewer,
	splits: CompanionSplit[],
	issueKey: string,
	measured: WindowGeometry,
	run: AsyncTmuxRunner,
): Promise<{frames: SplitFrame[]; leaving: SplitFrame[]}> {
	// A frame whose split just closed is on its way out.
	const closed = (split: ShownSplit) =>
		viewer.shownSplitsSpace === issueKey &&
		!splits.some(each => each.name === split.name);
	const live = viewer.shownSplits.filter(
		split => split.tty && measured.panes.has(split.paneId) && !closed(split),
	);
	const closing = viewer.shownSplits.filter(split => !live.includes(split));
	viewer.shownSplits.length = 0;
	viewer.shownSplitSignature = null;
	viewer.shownGridColumns = null;
	for (const split of closing) await killPane(split.paneId, run);
	await ensureParking(viewer.spaces.innerSocket, run);
	const {using, toPark, stillParked} = shareFrames(
		live.map(({paneId, tty}) => ({paneId, tty})),
		await liveParkedFrames(viewer, run),
		splits.length,
	);
	// New frames start while the old arrangement is still on screen.
	const started = await startFrames(viewer, splits.length - using.length, run);
	const onScreen = new Set(live.map(split => split.paneId));
	const leaving = [...using, ...toPark].filter(frame =>
		onScreen.has(frame.paneId),
	);
	const placed = await runEach(
		leaving.map(frame => placeholderClientArgs(frame.tty)),
		run,
		args => innerTmuxArgs(args, viewer.spaces.innerSocket),
	);
	for (const [index, frame] of leaving.entries())
		if (!placed[index]) await killPane(frame.paneId, run);
	const ready = (frame: SplitFrame) =>
		!onScreen.has(frame.paneId) || placed[leaving.indexOf(frame)]!;
	const frames = [...using.filter(frame => ready(frame)), ...started];
	if (frames.length < splits.length)
		frames.push(
			...(await startFrames(viewer, splits.length - frames.length, run)),
		);
	if (frames.length < splits.length)
		throw new Error('Companion split frames did not start');

	const now = Date.now();
	viewer.parkedFrames.push(
		...toPark
			.filter(frame => ready(frame))
			.map(frame => ({...frame, parkedAt: now})),
		...stillParked,
	);
	scheduleParkedExpiry(viewer, run);
	return {frames, leaving: leaving.filter(frame => ready(frame))};
}

/**
 * Takes the parked frames still running out of the parked list. A frame that
 * exited is dropped: the system hands its tty name to the next terminal that
 * opens, so switching that tty's client would move someone else's.
 */
async function liveParkedFrames(
	viewer: TmuxViewer,
	run: AsyncTmuxRunner,
): Promise<ParkedFrame[]> {
	const parked = viewer.parkedFrames.splice(0);
	if (parked.length === 0) return parked;
	const result = await run([
		'list-panes',
		'-s',
		'-t',
		exactSessionTarget(parkingSession),
		'-F',
		`#{pane_id} ${CLIENT_TTY_FORMAT}`,
	]);
	const ttys = new Map(
		answeredStdout(result)
			.split('\n')
			.map(line => {
				const [paneId = '', tty = ''] = line.split(' ');
				return [paneId, tty] as const;
			}),
	);
	return parked.filter(frame => ttys.get(frame.paneId) === frame.tty);
}

function placeholderClientArgs(tty: string): string[] {
	return [
		'switch-client',
		'-c',
		tty,
		'-t',
		exactSessionTarget(PARKING_PLACEHOLDER_SESSION),
	];
}

/**
 * Takes `leaving` out of the column one call at a time, and closes those that
 * can't be, which exited on the way.
 */
async function takeOut(
	viewer: TmuxViewer,
	leaving: SplitFrame[],
	run: AsyncTmuxRunner,
): Promise<void> {
	const moved = await breakOutFrames(leaving, run);
	const out = new Set(moved.map(frame => frame.paneId));
	for (const frame of leaving) {
		if (out.has(frame.paneId)) continue;
		await killPane(frame.paneId, run);
		const parked = viewer.parkedFrames.findIndex(
			each => each.paneId === frame.paneId,
		);
		if (parked !== -1) viewer.parkedFrames.splice(parked, 1);
	}
}

function breakOutArgs({paneId}: SplitFrame): string[] {
	return [
		'break-pane',
		'-d',
		'-s',
		paneId,
		'-t',
		exactSessionTarget(parkingSession),
	];
}

/**
 * Takes `frames` out of the companion column into the parking session in one
 * tmux call, which tmux draws as one change. A frame whose split just closed
 * is on its way out and stops the call there, so the rest go one at a time.
 */
async function breakOutFrames(
	frames: SplitFrame[],
	run: AsyncTmuxRunner,
): Promise<SplitFrame[]> {
	if (frames.length === 0) return [];
	const batch = await run(
		joinCommands(frames.map(frame => breakOutArgs(frame))),
	);
	if (batch.status === 0) return frames;
	const parked = await paneIdsIn(
		['-s', '-t', exactSessionTarget(parkingSession)],
		run,
	);
	const moved: SplitFrame[] = [];
	for (const frame of frames) {
		if (parked.has(frame.paneId)) {
			moved.push(frame);
			continue;
		}

		const result = await run(breakOutArgs(frame));
		if (result.status === 0) moved.push(frame);
	}

	return moved;
}

function joinCommands(commands: string[][]): string[] {
	return commands.flatMap((command, index) =>
		index === 0 ? command : [';', ...command],
	);
}

/**
 * Runs `commands` in one tmux call, or each on its own when that fails, so
 * one that can't run doesn't hold up the others. Each must be safe to run
 * twice. Returns whether each one ran.
 */
async function runEach(
	commands: string[][],
	run: AsyncTmuxRunner,
	server: (args: string[]) => string[],
): Promise<boolean[]> {
	if (commands.length === 0) return [];
	const batch = await run(server(joinCommands(commands)));
	if (batch.status === 0) return commands.map(() => true);
	const ran: boolean[] = [];
	for (const command of commands) {
		const result = await run(server(command));
		ran.push(result.status === 0);
	}

	return ran;
}

function scheduleParkedExpiry(viewer: TmuxViewer, run: AsyncTmuxRunner): void {
	clearTimeout(viewer.parkedExpiry);
	viewer.parkedExpiry = undefined;
	const due = nextExpiry(viewer.parkedFrames);
	if (due === null) return;
	viewer.parkedExpiry = setTimeout(
		() => {
			void expireParkedFrames(viewer, run);
		},
		Math.max(0, due - Date.now()),
	);
	viewer.parkedExpiry.unref?.();
}

async function expireParkedFrames(
	viewer: TmuxViewer,
	run: AsyncTmuxRunner,
): Promise<void> {
	for (const frame of expiredFrames(viewer.parkedFrames, Date.now())) {
		viewer.parkedFrames.splice(viewer.parkedFrames.indexOf(frame), 1);
		await killPane(frame.paneId, run);
	}

	scheduleParkedExpiry(viewer, run);
}

/**
 * Removes the parking sessions of TUIs that are gone, which a restart or a
 * crash leaves behind.
 */
export async function removeStaleParking(
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	const names = answeredStdout(
		await run(['list-sessions', '-F', '#{session_name}']),
	);
	for (const name of names.split('\n')) {
		if (!name.startsWith(PARKING_SESSION_PREFIX)) continue;
		const pid = Number(name.slice(PARKING_SESSION_PREFIX.length));
		if (!Number.isInteger(pid) || pid === process.pid || isPidAlive(pid))
			continue;
		await run(['kill-session', '-t', exactSessionTarget(name)]);
	}
}

/** Where a split's pane joins the column: `cells` after the cut, below or right of `target`. */
type SplitJoin = {
	index: number;
	across: boolean;
	cells: number;
	/** The split whose pane it is cut from, or null for the companion pane. */
	target: number | null;
};

// The splits with a size come off the companion pane in the order they were
// made, which rebuilds the arrangement they were asked for. The companion pane
// is the grid's first cell. Each row comes off the one above it, then each
// cell off the one left of it, the new pane taking the rest of the grid or of
// the row.
function splitJoins(
	splits: CompanionSplit[],
	plan: CompanionLayout,
): SplitJoin[] {
	const joins: SplitJoin[] = [];
	const inGrid = new Map<string, number>();
	for (const [index, placement] of plan.placements.entries()) {
		if (placement.kind === 'grid')
			inGrid.set(`${placement.row}:${placement.column}`, index);
		else if (placement.kind === 'side')
			joins.push({
				index,
				across: splits[index]!.split === 'right',
				cells: placement.cells,
				target: null,
			});
	}

	const after = (lengths: number[]) =>
		lengths.reduce((sum, length) => sum + length + 1, -1);
	const cell = (row: number, column: number) =>
		row === 0 && column === 0 ? null : inGrid.get(`${row}:${column}`)!;
	for (let row = 1; row < plan.grid.length; row++)
		joins.push({
			index: cell(row, 0)!,
			across: false,
			cells: after(plan.grid.slice(row).map(each => each.height)),
			target: cell(row - 1, 0),
		});
	for (const [row, {widths}] of plan.grid.entries())
		for (let column = 1; column < widths.length; column++)
			joins.push({
				index: cell(row, column)!,
				across: true,
				cells: after(widths.slice(column)),
				target: cell(row, column - 1),
			});
	return joins;
}

/**
 * Shows `splits` laid out by `plan` in `frames`, one each, out of sight with
 * their clients on the placeholder session. Every pane joins the column in one
 * tmux call, which tmux draws as one change, and only then does each client
 * move to its split's session, so each program is resized once, to its pane.
 */
async function showSplits(
	viewer: TmuxViewer,
	companionViewerPaneId: string,
	splits: CompanionSplit[],
	plan: CompanionLayout,
	run: AsyncTmuxRunner,
	{frames, leaving}: {frames: SplitFrame[]; leaving: SplitFrame[]},
): Promise<void> {
	if (splits.length === 0) {
		await takeOut(viewer, leaving, run);
		return;
	}
	const shown: ShownSplit[] = splits.map((split, index) => ({
		name: split.name,
		session: split.session,
		split: split.split,
		order: split.order,
		paneId: frames[index]!.paneId,
		tty: frames[index]!.tty,
		size: null,
		stored: split.size,
	}));
	const joinArgs = ({index, across, cells, target}: SplitJoin) => [
		'join-pane',
		'-d',
		across ? '-h' : '-v',
		'-l',
		String(cells),
		'-t',
		target === null ? companionViewerPaneId : shown[target]!.paneId,
		'-s',
		shown[index]!.paneId,
	];
	const joins = splitJoins(splits, plan);
	// The frames leave and join in one call, so main never fills the column.
	const batch = await run(
		joinCommands([
			...leaving.map(frame => breakOutArgs(frame)),
			...joins.map(join => joinArgs(join)),
		]),
	);
	if (batch.status !== 0) {
		// A frame that exited stops the call where it stood. The ones after it
		// go one at a time, and a split whose frame can't join gets a new one.
		await takeOut(viewer, leaving, run);
		const inColumn = await paneIdsIn(['-t', companionViewerPaneId], run);
		for (const join of joins) {
			const split = shown[join.index]!;
			if (inColumn.has(split.paneId)) continue;
			const result = await run(joinArgs(join));
			if (result.status === 0) continue;
			await killPane(split.paneId, run);
			const [frame] = await startFrames(viewer, 1, run);
			if (!frame) throw new Error(`No frame for companion split ${split.name}`);
			Object.assign(split, frame);
			await readTmux(run, joinArgs(join));
		}
	}

	await clientsSized(
		companionViewerPaneId,
		shown,
		viewer.spaces.innerSocket,
		run,
	);
	const switched = await runEach(
		[
			...splits.map(split => viewerSessionArgs(split.session, split.name)),
			...shown.map(split => [
				'switch-client',
				'-c',
				split.tty,
				'-t',
				exactSessionTarget(split.session),
			]),
		],
		run,
		args => innerTmuxArgs(args, viewer.spaces.innerSocket),
	);
	for (const [index, split] of shown.entries()) {
		if (switched[splits.length + index]) continue;
		// Its client is gone: the frame starts again on the split's session.
		await readTmux(run, [
			'respawn-pane',
			'-k',
			'-t',
			split.paneId,
			frameHostCommand(
				viewer,
				nestedAttachCommand(split.session, viewer.spaces.innerSocket),
				split.name,
				'close',
			),
		]);
		split.tty = '';
	}

	viewer.shownSplits.push(...shown);
	await Promise.all(
		viewer.shownSplits
			.filter(split => !split.tty)
			.map(async split => {
				split.tty = await awaitViewerClientTty(split.paneId, run);
			}),
	);
}

// A frame resizes its nested client a moment after its pane is resized. A
// client moved to its split before then would resize the split's program
// to the frame's old size first.
const CLIENT_RESIZE_WAIT_MS = 500;
const CLIENT_RESIZE_POLL_MS = 15;

/** Waits until each split's client is its pane's size inside the frame. */
async function clientsSized(
	companionViewerPaneId: string,
	splits: ShownSplit[],
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<void> {
	const panes = await run([
		'list-panes',
		'-t',
		companionViewerPaneId,
		'-F',
		'#{pane_id} #{pane_width} #{pane_height}',
	]);
	const wanted = new Map<string, string>();
	for (const line of answeredStdout(panes).split('\n')) {
		const [paneId, cols, rows] = line.split(' ');
		const split = splits.find(each => each.paneId === paneId);
		if (split)
			wanted.set(
				split.tty,
				`${Number(cols) - PANE_FRAME_SIZE}x${Number(rows) - PANE_FRAME_SIZE}`,
			);
	}

	const deadline = Date.now() + CLIENT_RESIZE_WAIT_MS;
	while (Date.now() < deadline) {
		const clients = await run(
			innerTmuxArgs(
				[
					'list-clients',
					'-F',
					'#{client_tty} #{client_width}x#{client_height}',
				],
				innerSocket,
			),
		);
		const sizes = new Map(
			answeredStdout(clients)
				.split('\n')
				.map(line => {
					const [tty = '', size = ''] = line.split(' ');
					return [tty, size] as const;
				}),
		);
		if ([...wanted].every(([tty, size]) => sizes.get(tty) === size)) return;
		await Bun.sleep(CLIENT_RESIZE_POLL_MS);
	}

	log.debug('Companion split clients did not take their sizes in time');
}

/**
 * Starts `count` frames in the parking session, each client on the
 * placeholder session, and waits until each has its client. A frame resized
 * before its renderer is up keeps its first size, so none is moved earlier.
 */
async function startFrames(
	viewer: TmuxViewer,
	count: number,
	run: AsyncTmuxRunner,
): Promise<SplitFrame[]> {
	if (count <= 0) return [];
	// Features apply when a client attaches, so before the frames start.
	await readTmux(
		run,
		innerTmuxArgs(
			[...frameTerminalFeaturesArgs(), ';', ...FRAME_ESCAPE_TIME_ARGS],
			viewer.spaces.innerSocket,
		),
	);
	const command = frameHostCommand(
		viewer,
		nestedAttachCommand(PARKING_PLACEHOLDER_SESSION, viewer.spaces.innerSocket),
		'',
		'close',
	);
	const output = await readTmux(
		run,
		joinCommands(
			Array.from({length: count}, () => [
				'new-window',
				'-d',
				'-t',
				exactSessionTarget(parkingSession),
				'-P',
				'-F',
				'#{pane_id}',
				command,
			]),
		),
	);
	const paneIds = output.split('\n').filter(Boolean);
	const frames = await Promise.all(
		paneIds.map(async paneId => ({
			paneId,
			tty: await awaitViewerClientTty(paneId, run),
		})),
	);
	for (const frame of frames) if (!frame.tty) await killPane(frame.paneId, run);
	return frames.filter(frame => frame.tty);
}

/** The panes in `target`: a window's, or with `-s` a whole session's. */
async function paneIdsIn(
	target: string[],
	run: AsyncTmuxRunner,
): Promise<Set<string>> {
	const result = await run(['list-panes', ...target, '-F', '#{pane_id}']);
	return new Set(answeredStdout(result).split('\n').filter(Boolean));
}

async function innerSessionExistsAsync(
	session: string,
	innerSocket: string,
	run: AsyncTmuxRunner,
): Promise<boolean> {
	const found = await run(
		innerTmuxArgs(
			['has-session', '-t', exactSessionTarget(session)],
			innerSocket,
		),
	);
	return found.status === 0;
}

/** Show `message` in a viewer pane in place of a space. */
export async function displayMessageInPaneAsync(
	viewer: TmuxViewer,
	paneId: string,
	message: string,
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	if (!paneId) return;
	forgetViewerClient(viewer, paneId);

	try {
		await readTmux(
			run,
			viewerStartArgs(viewer, paneId, viewerMessageCommand(message)),
		);
	} catch (err) {
		log.error(
			`Failed to display message in pane ${paneId}`,
			err instanceof Error ? err : undefined,
		);
	}
}

// A respawned viewer pane has a new pty and no nested client, so the cached
// attachment must not drive the switch-client fast path.
function forgetViewerClient(viewer: TmuxViewer, paneId: string): void {
	if (viewer.viewerPaneIds?.includes(JSON.stringify(paneId))) {
		clearCurrentlyViewingSpace(viewer);
	}
}

export function getCurrentlyViewingSpace(viewer: TmuxViewer): string | null {
	return viewer.currentlyViewingSpace;
}

/** After `issueKey`'s sessions were killed, so showing it again re-attaches. */
export function forgetViewedSpace(viewer: TmuxViewer, issueKey: string): void {
	if (viewer.lastShownSpace === issueKey) viewer.lastShownSpace = null;
	if (viewer.currentlyViewingSpace !== issueKey) return;
	viewer.currentlyViewingSpace = null;
	viewer.agentViewerHasClient = false;
	viewer.companionViewerHasClient = false;
}

/**
 * Clear the currently viewing state (e.g., on shutdown)
 */
export function clearCurrentlyViewingSpace(viewer: TmuxViewer): void {
	viewer.currentlyViewingSpace = null;
	viewer.agentViewerHasClient = false;
	viewer.companionViewerHasClient = false;
	viewer.agentViewerTty = null;
	viewer.companionViewerTty = null;
	viewer.viewerPaneIds = null;
}

/**
 * Kill a tmux pane by ID.
 * Returns true if pane was killed or didn't exist.
 */
async function killPane(
	paneId: string,
	run: AsyncTmuxRunner,
): Promise<boolean> {
	if (!paneId) return true;
	try {
		const result = await run(['kill-pane', '-t', paneId]);
		if (result.status !== 0) {
			if (refusedWith(result, PANE_GONE)) return true;
			log.warn(`Failed to kill pane ${paneId}: ${tmuxFailure(result)}`);
			return false;
		}

		log.debug(`Killed pane ${paneId}`);
		return true;
	} catch {
		return false;
	}
}

/**
 * Rebuild the tmux pane layout when the layout direction changes.
 * Kills old viewer panes and creates new ones with the correct orientation.
 *
 * The list pane (where the TUI runs) is preserved — only viewer panes
 * are destroyed and recreated.
 *
 * Returns the rebuilt layout and its measured geometry, or null on failure.
 */
export async function rebuildLayout(
	viewer: TmuxViewer,
	listPaneId: string,
	oldAgentViewerPaneId: string,
	oldCompanionViewerPaneId: string,
	run: AsyncTmuxRunner = runTmux,
	snapshot?: WindowGeometry,
	inputs?: LayoutInputs,
): Promise<{
	layout: PaneLayout;
	geometry: WindowGeometry;
	plan: PlannedLayout;
} | null> {
	try {
		const before =
			snapshot ??
			parseWindowGeometry(await readTmux(run, paneGeometryArgs(listPaneId)));
		const windowDims = before.window;

		await keepSplitDrags(
			viewer,
			{
				listPaneId,
				agentViewerPaneId: oldAgentViewerPaneId,
				companionViewerPaneId: oldCompanionViewerPaneId,
			},
			run,
			before,
		);
		await closeCompanionSplitPanes(viewer, run);
		// Detach any nested clients before killing panes
		if (oldAgentViewerPaneId) {
			if (viewer.agentViewerHasClient) {
				await readTmux(run, [
					'send-keys',
					'-t',
					oldAgentViewerPaneId,
					'C-b',
					'd',
				]);
			}
			await killPane(oldAgentViewerPaneId, run);
		}
		if (oldCompanionViewerPaneId) {
			if (viewer.companionViewerHasClient) {
				await readTmux(run, [
					'send-keys',
					'-t',
					oldCompanionViewerPaneId,
					'C-b',
					'd',
				]);
			}
			await killPane(oldCompanionViewerPaneId, run);
		}

		// Reset cached state since panes are destroyed
		viewer.agentViewerHasClient = false;
		viewer.companionViewerHasClient = false;
		viewer.agentViewerTty = null;
		viewer.companionViewerTty = null;
		viewer.currentlyViewingSpace = null;
		viewer.lastShownSpace = null;

		const cwd = process.cwd();

		const {width: totalWidth, height: totalHeight} = windowDims;
		const layout = planWindow(
			viewer,
			{cols: totalWidth, rows: totalHeight},
			inputs ?? (await storedLayoutInputs(viewer)),
		);

		log.info(
			`Rebuilding layout: ${totalWidth}x${totalHeight}, mode=${layout.direction}`,
		);

		let agentViewerPaneId: string;
		let companionViewerPaneId = '';

		if (layout.stacked) {
			// VERTICAL: list on top, agent below
			const agentResult = await run([
				'split-window',
				'-v',
				'-t',
				listPaneId,
				'-c',
				tmuxFormatLiteral(cwd),
				'-l',
				String(layout.agentHeight),
				'-P',
				'-F',
				'#{pane_id}',
			]);

			if (agentResult.status !== 0) {
				log.error(
					`Rebuild: failed to create agent viewer pane: ${tmuxFailure(agentResult)}`,
				);
				return null;
			}
			agentViewerPaneId = agentResult.stdout.trim();

			log.info(
				`Rebuilt vertical: list=${layout.listHeight}, agent=${layout.agentHeight}`,
			);
		} else {
			// HORIZONTAL: list | claude | companion
			const rightPortionWidth =
				layout.agentWidth +
				(layout.companionWidth === null ? 0 : layout.companionWidth + 1);

			const agentResult = await run([
				'split-window',
				'-h',
				'-t',
				listPaneId,
				'-c',
				tmuxFormatLiteral(cwd),
				'-l',
				String(rightPortionWidth),
				'-P',
				'-F',
				'#{pane_id}',
			]);

			if (agentResult.status !== 0) {
				log.error(
					`Rebuild: failed to create agent viewer pane: ${tmuxFailure(agentResult)}`,
				);
				return null;
			}
			agentViewerPaneId = agentResult.stdout.trim();

			if (layout.companionWidth !== null) {
				const companionResult = await run([
					'split-window',
					'-h',
					'-t',
					agentViewerPaneId,
					'-c',
					tmuxFormatLiteral(cwd),
					'-l',
					String(layout.companionWidth),
					'-P',
					'-F',
					'#{pane_id}',
				]);

				if (companionResult.status === 0) {
					companionViewerPaneId = companionResult.stdout.trim();
				}
			}

			log.info(
				`Rebuilt horizontal: list=${layout.listWidth}, agent=${layout.agentWidth}, companion=${layout.companionWidth}`,
			);
		}

		try {
			await readTmux(
				run,
				viewerTitleArgs(agentViewerPaneId, companionViewerPaneId),
			);
		} catch {
			// Non-fatal
		}

		// Return focus to list pane
		await run(['select-pane', '-t', listPaneId]);

		log.info(
			`Layout rebuilt: agent=${agentViewerPaneId}, companion=${companionViewerPaneId || '(none)'}`,
		);

		const layoutPanes = {listPaneId, agentViewerPaneId, companionViewerPaneId};
		return {
			layout: layoutPanes,
			geometry: await recordPaneSampleAsync(viewer, layoutPanes, run),
			plan: layout,
		};
	} catch (err) {
		log.error(
			'Failed to rebuild layout',
			err instanceof Error ? err : undefined,
		);
		return null;
	}
}

async function relayoutGeometry(
	viewer: TmuxViewer,
	layout: PaneLayout,
	run: AsyncTmuxRunner,
	geometry: WindowGeometry,
	spaceWidth: TmuxViewer['spaceCompanionWidth'],
	inputs: LayoutInputs,
): Promise<{geometry: WindowGeometry; plan: PlannedLayout} | null> {
	const {listPaneId, agentViewerPaneId} = layout;
	try {
		const windowDims = geometry.window;

		const {width: totalWidth, height: totalHeight} = windowDims;

		await keepSplitDrags(viewer, layout, run, geometry);

		// Separate a window resize from a hand-drag of a side-pane border
		// *before* computing the layout, so a drag feeds its own width back in
		// instead of being recomputed away. See pane-drag.ts and STA-2040.
		const measuredRail = paneGeometry(geometry, listPaneId);
		let resizeAttempted = false;
		const measuredRailWidth = measuredRail.cols;
		const measuredCompanionWidth = companionColumnWidth(geometry, layout);
		const previousRail = viewer.railWidthOverride;
		const previousCompanion = viewer.companionWidthOverride;
		viewer.railWidthOverride = nextSizeOverride({
			previousWindow: viewer.lastWindowSize,
			currentWindow: windowDims,
			previousSize: viewer.lastRailWidth,
			currentSize: measuredRailWidth,
			currentOverride: viewer.railWidthOverride,
		});
		const companionDrag = nextSizeOverride({
			previousWindow: viewer.lastWindowSize,
			currentWindow: windowDims,
			previousSize: viewer.lastCompanionWidth,
			currentSize: measuredCompanionWidth,
			currentOverride: null,
		});
		if (companionDrag !== null && spaceWidth) {
			if (viewer.spaceCompanionWidth?.key === spaceWidth.key)
				viewer.spaceCompanionWidth = {
					key: spaceWidth.key,
					width: companionDrag,
				};
			log.info(
				`Companion resized by hand for ${spaceWidth.key}: width=${companionDrag} (was ${String(spaceWidth.width)})`,
			);
			viewer.onSpaceCompanionDrag?.(spaceWidth.key, companionDrag);
		} else if (companionDrag !== null) {
			viewer.companionWidthOverride = companionDrag;
		}
		// A configured claude width can be what sized the other side pane, and
		// that width is dropped once anything is dragged or a space sets its own
		// companion width. Pinning the other side keeps it where it was instead
		// of jumping to its derived width.
		if (inputs.paneWidths.claude !== undefined) {
			if (viewer.railWidthOverride !== previousRail)
				viewer.companionWidthOverride ??= measuredCompanionWidth;
			if (viewer.companionWidthOverride !== previousCompanion || spaceWidth)
				viewer.railWidthOverride ??= measuredRailWidth;
		}

		if (viewer.railWidthOverride !== previousRail) {
			log.info(
				`Rail resized by hand: width=${viewer.railWidthOverride} (was ${previousRail ?? 'default'})`,
			);
		}

		if (viewer.companionWidthOverride !== previousCompanion) {
			log.info(
				`Companion resized by hand: width=${viewer.companionWidthOverride} (was ${previousCompanion ?? 'default'})`,
			);
		}

		const sizes = planWindow(
			viewer,
			{cols: totalWidth, rows: totalHeight},
			inputs,
		);

		log.info(
			`Relayout: ${totalWidth}x${totalHeight}, mode=${sizes.direction}` +
				(viewer.railWidthOverride === null
					? ''
					: `, rail=${viewer.railWidthOverride}`) +
				(viewer.companionWidthOverride === null
					? ''
					: `, companion=${viewer.companionWidthOverride}`),
		);

		if (sizes.stacked) {
			// Vertical: resize list pane height, claude gets remainder
			if (sizes.listHeight !== measuredRail.rows) {
				resizeAttempted = true;
				const result = await run([
					'resize-pane',
					'-t',
					listPaneId,
					'-y',
					String(sizes.listHeight),
				]);
				if (result.status !== 0) {
					log.error(
						`Failed to resize list pane height: ${tmuxFailure(result)}`,
					);
					return null;
				}
			}
		} else {
			// Horizontal: resize list width and companion width, claude gets remainder
			const resizeRail = sizes.listWidth !== measuredRailWidth;
			if (resizeRail) {
				resizeAttempted = true;
				const result = await run([
					'resize-pane',
					'-t',
					listPaneId,
					'-x',
					String(sizes.listWidth),
				]);
				if (result.status !== 0) {
					log.error(`Failed to resize list pane width: ${tmuxFailure(result)}`);
					return null;
				}
			}

			// The agent pane is sized, not the companion: the companion column
			// may hold splits beside main, and it takes what the agent leaves.
			if (
				measuredCompanionWidth !== null &&
				(resizeRail ||
					sizes.agentWidth !== paneGeometry(geometry, agentViewerPaneId).cols)
			) {
				resizeAttempted = true;
				const result = await run([
					'resize-pane',
					'-t',
					agentViewerPaneId,
					'-x',
					String(sizes.agentWidth),
				]);
				if (result.status !== 0) {
					log.error(
						`Failed to resize the agent pane width: ${tmuxFailure(result)}`,
					);
					// Non-fatal, continue
				}
			}
		}

		const measured = resizeAttempted
			? await recordPaneSampleAsync(viewer, layout, run)
			: geometry;
		if (!resizeAttempted) recordGeometry(viewer, measured, layout);

		// A new window or column size gives the splits new sizes to keep.
		if (viewer.shownSplits.length > 0 && viewer.shownSplitsSpace)
			await syncCompanionSplits(viewer, layout, viewer.shownSplitsSpace, {run});

		log.info('Relayout completed successfully');
		return {geometry: measured, plan: sizes};
	} catch (err) {
		log.error(
			'Failed to relayout panes',
			err instanceof Error ? err : undefined,
		);
		return null;
	}
}

export async function reconcilePaneLayout(
	viewer: TmuxViewer,
	layout: PaneLayout,
	zoomed: boolean,
	run: AsyncTmuxRunner = runTmux,
	given?: LayoutInputs,
): Promise<{
	layout: PaneLayout;
	dimensions: {rows: number; cols: number};
	/** What the layout was built to, or what it would be once unzoomed. */
	plan: PlannedLayout;
	/** The window as the layout left it. */
	geometry: WindowGeometry;
}> {
	// Captured before any await: the selection can change while this waits on
	// tmux, and a drag belongs to the space that was showing.
	const spaceWidth = viewer.spaceCompanionWidth;
	let geometry = parseWindowGeometry(
		await readTmux(run, paneGeometryArgs(layout.listPaneId)),
	);
	if (geometry.window.zoomed !== zoomed) {
		await readTmux(run, ['resize-pane', '-Z', '-t', layout.listPaneId]);
		geometry = parseWindowGeometry(
			await readTmux(run, paneGeometryArgs(layout.listPaneId)),
		);
	}
	const inputs = given ?? (await storedLayoutInputs(viewer));
	let plan = planWindow(
		viewer,
		{cols: geometry.window.width, rows: geometry.window.height},
		inputs,
	);
	if (!zoomed) {
		const vertical =
			paneGeometry(geometry, layout.listPaneId).cols === geometry.window.width;
		if (vertical !== plan.stacked) {
			const rebuilt = await rebuildLayout(
				viewer,
				layout.listPaneId,
				layout.agentViewerPaneId,
				layout.companionViewerPaneId,
				run,
				geometry,
				inputs,
			);
			if (!rebuilt) throw new Error('Failed to rebuild pane layout');
			({layout, geometry, plan} = rebuilt);
		} else {
			const relaid = await relayoutGeometry(
				viewer,
				layout,
				run,
				geometry,
				spaceWidth,
				inputs,
			);
			if (!relaid) throw new Error('Failed to resize pane layout');
			({geometry, plan} = relaid);
		}

		// An agent viewer that closed has no size to give later sessions.
		const agentViewer = geometry.panes.get(layout.agentViewerPaneId);
		if (agentViewer)
			await setInnerDefaultSize(agentViewer, viewer.spaces.innerSocket, run);
	}
	const {cols, rows} = paneGeometry(geometry, layout.listPaneId);
	return {layout, dimensions: {cols, rows}, plan, geometry};
}

export type WorktreeLookup =
	| {kind: 'found'; path: string}
	| {kind: 'gone'}
	| {kind: 'unreadable'; error: unknown};

/** A space's stored worktree, and whether it is still there. */
export async function lookUpWorktree(
	identities: Pick<SpaceIdentityDao, 'get'>,
	issueKey: string,
): Promise<WorktreeLookup> {
	const stored = identities.get(issueKey);
	if (stored.kind === 'unreadable') return stored;
	if (stored.kind === 'unknown') {
		logUnknownIdentity(issueKey);
		return {kind: 'gone'};
	}

	const {worktreePath} = stored.identity;
	try {
		const stats = await Bun.file(worktreePath).stat();
		return stats.isDirectory()
			? {kind: 'found', path: worktreePath}
			: {kind: 'gone'};
	} catch (error) {
		return ['ENOENT', 'ENOTDIR'].includes(
			(error as NodeJS.ErrnoException).code ?? '',
		)
			? {kind: 'gone'}
			: {kind: 'unreadable', error};
	}
}

/** A space's stored worktree, or null when it has none or it can't be found. */
export async function getWorktreePath(
	identities: Pick<SpaceIdentityDao, 'get'>,
	issueKey: string,
): Promise<string | null> {
	const found = await lookUpWorktree(identities, issueKey);
	if (found.kind === 'unreadable')
		log.warn(
			`Could not read the worktree of ${issueKey}`,
			found.error instanceof Error ? found.error : undefined,
		);
	return found.kind === 'found' ? found.path : null;
}

/**
 * Get the main worktree info (path and branch name).
 * The main worktree is the original git checkout (not a `git worktree add` worktree).
 * Returns null if detection fails.
 */
export async function getMainWorktreeInfo(): Promise<{
	path: string;
	branch: string;
} | null> {
	const done = startupTrace.current?.begin('main-discovery');
	try {
		// `git worktree list --porcelain` outputs blocks like:
		//   worktree /path/to/repo
		//   HEAD abc123
		//   branch refs/heads/master
		//
		// The first block is always the main worktree.
		const stdout = await readProcess(
			'git',
			['worktree', 'list', '--porcelain'],
			{timeoutMs: 5000},
		);

		const lines = stdout.split('\n');
		let path: string | null = null;
		let branch: string | null = null;

		for (const line of lines) {
			if (line.startsWith('worktree ') && !path) {
				path = line.slice('worktree '.length);
			} else if (line.startsWith('branch ') && !branch) {
				// e.g. "branch refs/heads/master" → "master"
				branch = line.slice('branch '.length).replace('refs/heads/', '');
			} else if (line === '' && path) {
				// End of first worktree block
				break;
			}
		}

		if (path && branch) {
			done?.();
			return {path, branch};
		}
		done?.('unavailable');
		return null;
	} catch {
		done?.('failed');
		return null;
	}
}

function launchContext(spaces: TmuxSpaces): LaunchContext {
	return {
		backend: 'tmux',
		mainRepoRoot: () => spaces.checkout.mainRoot,
		worktreePath: async key =>
			getWorktreePath(spaces.daos.spaceIdentities, key),
		stateDb: spaces.daos.dbPath,
	};
}

/** `new-session`'s `-e` flags for a launch's env. */
export function envFlags(env: Readonly<Record<string, string>>): string[] {
	return Object.entries(env).flatMap(([name, value]) => [
		'-e',
		`${name}=${value}`,
	]);
}

// The inner server loads the user's tmux.conf. With destroy-unattached on,
// tmux destroys every session no client is viewing, which is every background
// agent. With exit-unattached on, the server exits once no client is attached,
// taking the agents with it when the TUI quits. With exit-empty on (tmux's
// default), the server exits when the last space closes, and a space started
// while it is on its way out fails with "server exited unexpectedly".
const INNER_SERVER_KEEP_ALIVE_ARGS = [
	';',
	'set-option',
	'-g',
	'destroy-unattached',
	'off',
	';',
	'set-option',
	'-s',
	'exit-unattached',
	'off',
	';',
	'set-option',
	'-s',
	'exit-empty',
	'off',
];

// A space's sessions are only ever seen nested in a viewer pane, where the
// user's own status bar would add a row naming the session under the rail's
// own header.
function hideStatusBarArgs(sessionName: string): string[] {
	return [
		';',
		'set-option',
		'-t',
		exactSessionTarget(sessionName),
		'status',
		'off',
	];
}

// Below tmux 3.6 a detached new-session starts at the size of some attached
// client, whatever default-size or its own -x and -y say, so the window is
// resized as soon as it is made. resize-window pins the window at its size;
// unset, it follows the next client that shows it. Last in its command list:
// `run-shell -C` lets the server do other work before what follows it.
function defaultSizeArgs(sessionName: string): string[] {
	const resize =
		'resize-window -t #{window_id} -x #{s/x.*//:default-size} -y #{s/.*x//:default-size} ; set-option -wu -t #{window_id} window-size';
	return [
		';',
		'if-shell',
		'-F',
		BEFORE_TMUX_3_6,
		`run-shell -C -t ${shellQuote(exactSessionTarget(sessionName))} ${shellQuote(resize)}`,
	];
}

async function attachStartupMonitor(
	spaces: TmuxSpaces,
	issueKey: string,
	session: string,
	run: AsyncTmuxRunner,
	launch?: PaneLaunch,
): Promise<void> {
	const done = startupTrace.current?.begin('monitor-ready');
	try {
		const pane = await spaces.daos.programStatus.attach(
			issueKey,
			session,
			spaces.innerSocket,
			run,
			launch?.monitorTokenFile,
		);
		done?.(pane && !pane.dead ? 'ok' : 'unavailable');
	} catch (error) {
		done?.('failed');
		throw error;
	}
}

async function releaseStartupGate(
	session: string,
	innerSocket: string,
	run: AsyncTmuxRunner,
	gate?: string,
): Promise<void> {
	if (gate === undefined) {
		const pending = await readTmux(
			run,
			innerTmuxArgs(
				[
					'show-option',
					'-qv',
					'-t',
					exactSessionTarget(session),
					STARTUP_GATE_OPTION,
				],
				innerSocket,
			),
		);
		gate = pending.trim();
	}
	if (!gate) return;
	const commands = [
		['wait-for', '-S', gate],
		[
			'set-option',
			'-u',
			'-t',
			exactSessionTarget(session),
			STARTUP_GATE_OPTION,
		],
	]
		.map(args => args.map(value => shellQuote(value)).join(' '))
		.join(' ; ');
	await readTmux(
		run,
		innerTmuxArgs(
			[
				'if-shell',
				'-F',
				'-t',
				exactSessionTarget(session),
				`#{==:#{${STARTUP_GATE_OPTION}},${gate}}`,
				commands,
				'',
			],
			innerSocket,
		),
	);
}

/** Picks up an agent session that is already on the inner socket. */
async function resumeAgentSession(
	spaces: TmuxSpaces,
	issueKey: string,
	sessionName: string,
	run: AsyncTmuxRunner,
): Promise<'resumed' | 'failed' | 'absent'> {
	if (!(await innerSessionExistsAsync(sessionName, spaces.innerSocket, run)))
		return 'absent';
	try {
		await attachStartupMonitor(spaces, issueKey, sessionName, run);
		await releaseStartupGate(sessionName, spaces.innerSocket, run);
		return 'resumed';
	} catch (err) {
		log.error(
			`Failed to resume agent startup for ${issueKey}`,
			err instanceof Error ? err : undefined,
		);
		return 'failed';
	}
}

/**
 * Start a space's agent session unless one is already there.
 *
 * The session outlives the agent: a login shell takes over the pane when the
 * agent exits (see buildShellLaunchArgs).
 */
export async function ensureAgentSession(
	spaces: TmuxSpaces,
	issueKey: string,
	policy: StartPolicy,
	run: AsyncTmuxRunner = runTmux,
): Promise<EnsureOutcome> {
	// A held-back space only picks up what is already running.
	const traceDone =
		policy.kind === 'start'
			? startupTrace.current?.begin('agent-session')
			: undefined;
	const identity = storedIdentity(spaces.daos.spaceIdentities, issueKey);
	if (!identity) {
		traceDone?.('failed');
		return {kind: 'failed', reason: `${issueKey} has no stored session names`};
	}

	const sessionName = identity.tmux.agentSession;
	const resumed = await resumeAgentSession(spaces, issueKey, sessionName, run);
	if (resumed !== 'absent') {
		traceDone?.(resumed === 'failed' ? 'failed' : undefined);
		return resumed === 'resumed'
			? {kind: 'running'}
			: {kind: 'failed', reason: `could not resume ${sessionName}`};
	}

	if (policy.kind === 'existing-only') {
		reportHeldBack(issueKey, policy.because);
		return {kind: 'held-back'};
	}

	const prepared = await policy.prepare();
	if (prepared.kind === 'failed') {
		log.warn(`Cannot create agent session for ${issueKey}: ${prepared.reason}`);
		traceDone?.('failed');
		return prepared;
	}

	const {launch} = prepared;
	// Native agents report at startup, before an ungated monitor could attach.
	// The pane waits only while its session names the gate, so `respawn-pane`,
	// which runs the same command again, doesn't wait for a signal long sent.
	const gate = `pappardelle-status-${crypto.randomUUID()}`;
	const resume = await spaces.resumePanes.prepare(
		identity,
		{kind: 'agent'},
		launch.cwd,
	);
	try {
		await readTmux(
			run,
			innerTmuxArgs(
				[
					'new-session',
					'-d',
					'-s',
					sessionName,
					'-c',
					tmuxFormatLiteral(launch.cwd),
					...envFlags(launch.env),
					'/bin/sh',
					'-c',
					'tmux "$1" "$2" if-shell -F -t "$TMUX_PANE" "$3" "wait-for $4"; shift 4; exec "$@"',
					'sh',
					...innerTmuxArgs([], spaces.innerSocket),
					`#{==:#{${STARTUP_GATE_OPTION}},${gate}}`,
					gate,
					...launchArgv(launch, launchFiles(resume)),
					';',
					'set-option',
					'-t',
					exactSessionTarget(sessionName),
					STARTUP_GATE_OPTION,
					gate,
					...hideStatusBarArgs(sessionName),
					...INNER_SERVER_KEEP_ALIVE_ARGS,
					...defaultSizeArgs(sessionName),
				],
				spaces.innerSocket,
			),
		).catch(async (error: unknown) => {
			await spaces.resumePanes.finish(identity, resume, false);
			throw error;
		});
		// Before the gate opens, so the monitor's first save finds its token.
		await spaces.resumePanes.finish(identity, resume, true);
		try {
			await attachStartupMonitor(spaces, issueKey, sessionName, run, resume);
		} finally {
			await releaseStartupGate(sessionName, spaces.innerSocket, run, gate);
		}

		log.info(
			`Created agent session: ${sessionName} (agent profile: ${spaces.daos.spaceState.read(issueKey)?.agentProfile?.name})`,
		);
		traceDone?.();
		return {kind: 'started'};
	} catch (err) {
		log.error(
			`Failed to create agent session for ${issueKey}`,
			err instanceof Error ? err : undefined,
		);
		traceDone?.('failed');
		return {kind: 'failed', reason: String(err)};
	}
}

/**
 * `new-session` for a space's companion or one of its splits. An empty argv
 * leaves a plain shell. The default command carries GIT_OPTIONAL_LOCKS=0,
 * which keeps the git UI from acquiring locks for read-only ops like
 * `git status`, avoiding contention with Claude's concurrent git calls. Custom
 * commands run verbatim.
 */
function companionSessionArgs(
	spaces: TmuxSpaces,
	sessionName: string,
	identity: SpaceIdentity,
	launch: PreparedLaunch,
	resume: PaneLaunch | undefined,
): string[] {
	return [
		'new-session',
		'-d',
		'-s',
		sessionName,
		'-c',
		tmuxFormatLiteral(launch.cwd),
		...envFlags(launch.env),
		...companionLaunchArgs(launch.command, launchFiles(resume)),
		...(resume
			? [
					';',
					...spaces.resumePanes.monitorPipeArgs(
						identity.key,
						identity.repo,
						exactSessionTarget(sessionName),
						resume,
					),
				]
			: []),
		...hideStatusBarArgs(sessionName),
		...INNER_SERVER_KEEP_ALIVE_ARGS,
	];
}

// terminal-browser sends its frames as files itself, and finds its own tmux
// pane by the tty it runs on, which under the proxy would be the proxy's.
const UNPROXIED_PROGRAMS = new Set(['terminal-browser']);

function programOf(command: string): string {
	const words = command.trim().split(/\s+/);
	const program = words.find(word => !/^[A-Za-z_]\w*=/.test(word)) ?? '';
	return program.split('/').at(-1) ?? '';
}

/**
 * How a companion pane runs `command`: under the graphics proxy, which turns
 * the images a program draws into file uploads before the inner tmux parses
 * them. An empty command leaves a login shell, under the proxy too.
 */
export function companionLaunchArgs(
	command: string,
	files: PaneLaunchFiles = {},
): string[] {
	const launch = buildShellLaunchArgs(command, false, files);
	if (UNPROXIED_PROGRAMS.has(programOf(command))) return launch;
	return [
		...internalEntryCommand('--internal-graphics-proxy', 'graphics-proxy-cli'),
		'--',
		...launch,
	];
}

export function frameGraphicsFlags(viewer: TmuxViewer): string[] {
	return viewer.terminalReadsFiles ? [FRAME_GRAPHICS_FILES_FLAG] : [];
}

/** Tells companion programs whether the user's terminal draws Kitty graphics. */
export async function prepareCompanionGraphics(
	viewer: TmuxViewer,
	run: AsyncTmuxRunner = runTmux,
): Promise<void> {
	try {
		const terminal = await outerTerminal(run);
		viewer.terminalReadsFiles =
			drawsKittyGraphics(terminal) && !isRemoteTerminal(process.env);
		// After a reboot no space has started the inner server yet, and the
		// sessions they start must find the environment already there.
		await readTmux(
			run,
			innerTmuxArgs(
				[
					'start-server',
					...INNER_SERVER_KEEP_ALIVE_ARGS,
					';',
					...joinCommands(graphicsEnvironmentArgs(terminal, process.env)),
				],
				viewer.spaces.innerSocket,
			),
		);
	} catch (error) {
		log.warn(`Cannot prepare companion graphics: ${String(error)}`);
	}
}

/**
 * The terminal a user's tmux client on this TUI's session runs in. This
 * process's own control client is a client too, with no terminal.
 */
async function outerTerminal(run: AsyncTmuxRunner): Promise<OuterTerminal> {
	const pane = process.env['TMUX_PANE'];
	const clients = await readTmux(run, [
		'list-clients',
		...(pane ? ['-t', pane] : []),
		'-F',
		'#{client_control_mode}\t#{client_termtype}\t#{client_termname}',
	]);
	const [, type = '', name = ''] =
		clients
			.split('\n')
			.map(line => line.split('\t'))
			.find(([control]) => control === '0') ?? [];
	return {type, name};
}

export type CreateSplitResult =
	| {ok: true; session: string}
	| {ok: false; reason: string};

/**
 * Start a companion split as a session of its own, in the directory the
 * space's companion session started in, so a split of the main space runs in
 * the main checkout. `order` places it among the splits, and defaults to now.
 */
export async function createCompanionSplit(
	spaces: TmuxSpaces,
	identity: SpaceIdentity,
	split: {
		name: string;
		command: string;
		split: SplitDirection;
		size?: PaneWidth;
		order?: number;
	},
	runner: SendTmuxRunner,
	options: {
		restore?: boolean;
		/**
		 * Keep the command for a restart. A configured split comes back from
		 * the config instead, so one removed from it stays gone.
		 */
		remember?: boolean;
	} = {},
): Promise<CreateSplitResult> {
	const failure = (args: string[], result: TmuxResult) =>
		`tmux ${args[0]} failed: ${tmuxFailure(result)}`;
	const main = identity.tmux.companionSession;
	const pathArgs = [
		'display-message',
		'-p',
		'-t',
		exactSessionTarget(main),
		'#{session_path}',
	];
	const cwd = await runner(pathArgs);
	if (cwd.status !== 0) return {ok: false, reason: failure(pathArgs, cwd)};
	const session = splitSessionName(main, split.name);
	const startDir = cwd.stdout.trim();
	const pane = {kind: 'split', name: split.name} as const;
	const resume = await spaces.resumePanes.prepare(
		identity,
		pane,
		startDir,
		options.restore,
	);
	const order = split.order ?? Date.now();
	const createArgs = [
		...companionSessionArgs(
			spaces,
			session,
			identity,
			companionLaunch(
				{repo: identity.repo, key: identity.key},
				startDir,
				split.command,
				launchContext(spaces),
			),
			resume,
		),
		';',
		...splitOptionArgs(session, 'split', split.split),
		';',
		...splitOptionArgs(session, 'order', order),
		...(split.size === undefined
			? []
			: [';', ...splitOptionArgs(session, 'size', split.size)]),
		...defaultSizeArgs(session),
	];
	const created = await runner(createArgs);
	const ok = created.status === 0;
	void spaces.resumePanes.finish(identity, resume, ok, {
		split: split.split,
		size: split.size ?? null,
		order,
		command: options.remember === false ? null : split.command,
	});
	if (!ok) return {ok: false, reason: failure(createArgs, created)};
	return {ok: true, session};
}

/**
 * Start a space's companion session unless one is already there.
 *
 * Like the agent's, a login shell takes over the pane when the command exits.
 */
export async function ensureCompanionSession(
	spaces: TmuxSpaces,
	issueKey: string,
	policy: StartPolicy,
	run: AsyncTmuxRunner = runTmux,
): Promise<EnsureOutcome> {
	// A held-back space only picks up what is already running.
	const traceDone =
		policy.kind === 'start'
			? startupTrace.current?.begin('companion-session')
			: undefined;
	const identity = storedIdentity(spaces.daos.spaceIdentities, issueKey);
	if (!identity) {
		traceDone?.('failed');
		return {kind: 'failed', reason: `${issueKey} has no stored session names`};
	}

	const sessionName = identity.tmux.companionSession;
	if (await innerSessionExistsAsync(sessionName, spaces.innerSocket, run)) {
		traceDone?.();
		return {kind: 'running'};
	}

	if (policy.kind === 'existing-only') {
		reportHeldBack(issueKey, policy.because);
		return {kind: 'held-back'};
	}

	const prepared = await policy.prepare();
	if (prepared.kind === 'failed') {
		log.warn(
			`Cannot create companion session for ${issueKey}: ${prepared.reason}`,
		);
		traceDone?.('failed');
		return prepared;
	}

	const resume = await spaces.resumePanes.prepare(
		identity,
		{kind: 'main'},
		prepared.launch.cwd,
	);
	try {
		await readTmux(
			run,
			innerTmuxArgs(
				[
					...companionSessionArgs(
						spaces,
						sessionName,
						identity,
						prepared.launch,
						resume,
					),
					...defaultSizeArgs(sessionName),
				],
				spaces.innerSocket,
			),
		).catch(async (error: unknown) => {
			await spaces.resumePanes.finish(identity, resume, false);
			throw error;
		});
		await spaces.resumePanes.finish(identity, resume, true);

		// `pappardelle companion` addresses panes by name; the first one is main.
		// It names main itself when this fails, so the failure doesn't matter.
		await readTmux(
			run,
			innerTmuxArgs(
				[
					'set-option',
					'-p',
					'-t',
					`=${sessionName}:`,
					'@pappa_pane',
					MAIN_PANE,
				],
				spaces.innerSocket,
			),
		).catch(() => undefined);
		log.info(`Created companion session: ${sessionName}`);
		traceDone?.();
		return {kind: 'started'};
	} catch (err) {
		log.error(
			`Failed to create companion session for ${issueKey}`,
			err instanceof Error ? err : undefined,
		);
		traceDone?.('failed');
		return {kind: 'failed', reason: String(err)};
	}
}
