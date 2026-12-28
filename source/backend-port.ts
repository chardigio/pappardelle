// What Pappardelle asks of the program that runs its spaces' terminals.
//
// A backend (`backends.ts`) answers through these types, so everything above
// this file works the same under tmux and herdr-core and never names a
// session, pane or terminal address. Every outcome is a closed union, and
// `unavailable` means the runtime could not be asked: never that what was
// asked about is absent.

import type {CliRenderer} from '@opentui/core';
import type {AgentKey} from './agent-keys.ts';
import type {TerminalBackendName} from './backend.ts';
import type {SplitDirection} from './companion-splits.ts';
import type {LayoutInputs, PlannedLayout} from './layout-plan.ts';
import type {PaneWidth} from './layout-sizing.ts';
import type {PopupTerminal} from './popup/terminal.ts';
import type {ProgramStatusInfo} from './program-status.ts';

export type SpaceRef = {repo: string; key: string};
export type Unavailable = {kind: 'unavailable'; reason: string};
export type Failed = {kind: 'failed'; reason: string};

// ---- Starting programs ----

/**
 * A program to start: the command the user's shell runs, where, and with
 * which env. The shell stays when the command exits; an empty command leaves
 * only the shell. Each runtime makes its argv with `launchArgv`.
 */
export type PreparedLaunch = {
	command: string;
	/** Mark the prompt when the command exits, so the agent's exit shows. */
	reportExit: boolean;
	cwd: string;
	env: Readonly<Record<string, string>>;
};
export type Prepared = {kind: 'prepared'; launch: PreparedLaunch} | Failed;

/** Why a space starts nothing new: its config is invalid, or the agent profile its agent last ran can't be read. */
export type HeldBackReason =
	| 'invalid-config'
	| 'last-run-unreadable'
	| 'partner-removed';

/** Runs `prepare` only when it must start, so a running agent keeps the profile it was started with. */
export type StartPolicy =
	| {
			kind: 'start';
			prepare: () => Promise<Prepared>;
			/**
			 * An agent back at its shell is ended and started again. Only an
			 * explicit start asks this; showing a space leaves the shell be.
			 * Rex and tmux honour it; herdr-core has no exit mark to go by.
			 */
			relaunch?: true;
	  }
	| {kind: 'existing-only'; because: HeldBackReason};

/** `held-back`: nothing was running and the policy allowed nothing new. */
export type EnsureOutcome =
	| {kind: 'running'}
	| {kind: 'started'}
	| {kind: 'held-back'}
	| Failed
	| Unavailable;
export type KillOutcome = {kind: 'killed'} | Failed | Unavailable;
export type LiveSpaces =
	| {kind: 'live'; keys: ReadonlySet<string>}
	| Unavailable;
export type MaintenanceOutcome = {kind: 'done'; changed: number} | Unavailable;
/** `attached`: an app that shows one pane at a time, such as a phone's, is viewing the rail's session. */
export type ViewerOutcome = {kind: 'attached'} | {kind: 'absent'} | Unavailable;

// ---- Reading and typing ----

/** `styled`: the text kept its escape sequences. */
export type Capture =
	| {kind: 'screen'; text: string; styled: boolean}
	| {kind: 'no-session'}
	| Unavailable;

export type PasteOutcome =
	| {kind: 'pasted'}
	| {kind: 'no-session'}
	| Failed
	| Unavailable;
/** `prompt`: the runtime refused because the program reported itself blocked. */
export type SubmitOutcome =
	| {kind: 'sent'}
	| {kind: 'prompt'}
	| {kind: 'no-session'}
	| Failed
	| Unavailable;
export type PressOutcome =
	| {kind: 'sent'}
	| {kind: 'no-session'}
	| {kind: 'unsupported'; key: AgentKey}
	| Failed
	| Unavailable;
/**
 * How the runtime takes text. `paste` puts it in the agent's input box without
 * Enter, so the send rule can watch it land; `submit-only` types and submits
 * it in one call.
 */
export type TextEntry =
	| {
			mode: 'paste';
			paste(space: SpaceRef, text: string): Promise<PasteOutcome>;
	  }
	| {mode: 'submit-only'};

// ---- Facts about running agents ----

/** What the agent last reported of itself over OSC 7501. */
export type ReportedStatus = {
	info: ProgramStatusInfo;
	/** The program has reported natively, so its word outranks the hook's. */
	authoritative: boolean;
	/** The program that reported has ended. */
	exited: boolean;
	/** The agent ended and handed its terminal back to the shell. */
	atShell: boolean;
	/** Which run of the agent reported; a new run starts a new one. */
	generation: string;
	updatedAt: number;
	/** The agent's own ids of its sessions in a turn, where the backend keeps them. */
	sessionsInTurn?: readonly string[];
};
export type AgentFacts = {
	reported: ReportedStatus | null;
	/** The folder the agent's foreground program is in now. */
	cwd: string | null;
	/** The name of the agent's foreground program, such as `claude` or `zsh`. */
	currentCommand: string | null;
	/** Nothing runs in the agent's terminal any more. */
	exited: boolean;
	startedAtMs: number | null;
	/** The first process the agent's terminal runs; null where it can't be told. */
	pid: number | null;
};
export type AgentFactsLookup =
	| {kind: 'agent'; facts: AgentFacts}
	| {kind: 'no-session'}
	| Unavailable;
/** By space key, for every agent of the repo that runs. */
export type AgentListing =
	| {kind: 'agents'; facts: ReadonlyMap<string, AgentFacts>}
	| Unavailable;
/** The space whose terminal this process runs in. */
export type CurrentSpace =
	| {kind: 'space'; key: string; role: 'agent' | 'companion' | 'split'}
	| {kind: 'none'}
	| Unavailable;

// ---- The runtime ----

/** Runs a space's programs and answers for them. Needs no screen. */
export type TerminalRuntime = {
	/** `signal` ends a wait for another process starting the same program, which a selection that moved on no longer needs. */
	ensureAgent(
		space: SpaceRef,
		start: StartPolicy,
		signal?: AbortSignal,
	): Promise<EnsureOutcome>;
	ensureCompanion(
		space: SpaceRef,
		start: StartPolicy,
		signal?: AbortSignal,
	): Promise<EnsureOutcome>;
	/** Splits, then companion, then agent. */
	kill(space: SpaceRef): Promise<KillOutcome>;
	/** Spaces of `repo` with an agent or companion running. */
	liveSpaces(repo: string): Promise<LiveSpaces>;
	/** Before `registry.settle`: tmux renames legacy agent sessions here. */
	migrate(repo: string): Promise<MaintenanceOutcome>;
	/** After `settle`: `keep` holds every key whose programs must survive. */
	reap(repo: string, keep: ReadonlySet<string>): Promise<MaintenanceOutcome>;
	/** Spaces of `repo` a restart of the runtime took down, to start again; each is given once. */
	takeRestoredSpaces?(repo: string): Promise<readonly string[]>;
	capture(space: SpaceRef, lines: number): Promise<Capture>;
	/** Env a detached `pappardelle` (timers) needs to reach this runtime. */
	detachedEnv(): Readonly<Record<string, string>>;
	agentFacts(space: SpaceRef): Promise<AgentFactsLookup>;
	agents(repo: string): Promise<AgentListing>;
	/**
	 * Calls back with a space key of `repo` whenever its agent's reported
	 * status may have changed, until the returned function is called.
	 */
	watchReports(repo: string, listener: (key: string) => void): () => void;
	/** The space of `repo` this process runs in; a program of another repo is in none. */
	currentSpace(repo: string): Promise<CurrentSpace>;
	textEntry: TextEntry;
	/** Text and Enter, refused with `prompt` where the runtime itself sees the program blocked. */
	submitText(space: SpaceRef, text: string): Promise<SubmitOutcome>;
	/**
	 * Writes `keys` in one go. Never guarded by the runtime; the send rule
	 * decides. Types nothing if any key is unsupported.
	 */
	press(space: SpaceRef, keys: readonly AgentKey[]): Promise<PressOutcome>;
	/** Whether `press` can type `key`, so a press split over several calls types all or nothing. */
	canPress(key: AgentKey): boolean;
	/** Above this, a held send lock may be taken over: longer than the runtime's longest send. */
	sendLeaseMs: number;
	companionPanes: CompanionPanes;
};

// ---- Companion panes ----

/**
 * One of a companion's panes: `main`, the companion's own program, or a split
 * beside it. `split` and `size` are null for main.
 */
export type CompanionPane = {
	name: string;
	split: SplitDirection | null;
	size: PaneWidth | null;
	/** Where it sits among the splits: they are shown in this order. */
	order: number;
	/** The program in its foreground now. */
	command: string;
	/** What it was started with. */
	startCommand: string;
	cols: number | null;
	rows: number | null;
	/** Whether a viewer shows it; null where the runtime cannot tell. */
	shown: boolean | null;
};
/** `seeded`: the configured splits were started once, so a closed one stays closed. */
export type CompanionListing =
	| {kind: 'panes'; seeded: boolean; panes: readonly CompanionPane[]}
	| {kind: 'no-companion'}
	| Unavailable;
/**
 * Why a pane is started, where the runtime restores programs. `request`: the
 * command asked for runs, never what the pane last recorded, and a new split
 * comes back with it after a restart. `config`: a configured split, which may
 * restore its record and comes back from the config, so one removed from it
 * stays gone. `stored`: a split brought back after a restart, which may
 * restore its record.
 */
export type SplitOrigin = 'request' | 'config' | 'stored';
export type SplitSpec = {
	command: string;
	/** Which way a new split comes off main; an existing pane keeps its own. */
	split: SplitDirection;
	size?: PaneWidth;
	origin: SplitOrigin;
};
/** A split opened with `companion run`, which a restart brings back. */
export type StoredSplit = {
	name: string;
	command: string;
	split: SplitDirection;
	size: PaneWidth | null;
};
/** In their order among the splits. `unsupported`: the runtime restores no programs. */
export type StoredSplits =
	| {kind: 'splits'; splits: readonly StoredSplit[]}
	| {kind: 'unsupported'};
/**
 * `replaced`: the pane's program runs under a new terminal, so whatever showed
 * the old one must show it again.
 */
export type RunPaneOutcome =
	| {kind: 'created'}
	| {kind: 'restarted'; replaced: boolean}
	| Failed
	| Unavailable;
/** `submit: false` types the text and leaves it unsubmitted. */
export type PaneInput =
	| {kind: 'key'; key: AgentKey}
	| {kind: 'text'; text: string; submit: boolean};
/** `unsupported`: nothing was typed; `what` names the input the runtime cannot type. */
export type PaneInputOutcome =
	| {kind: 'sent'}
	| {kind: 'no-pane'}
	| {kind: 'unsupported'; what: string}
	| Failed
	| Unavailable;
export type PaneRead =
	| {kind: 'screen'; text: string}
	| {kind: 'no-pane'}
	| Unavailable;
export type PaneChange =
	| {kind: 'done'}
	| {kind: 'no-pane'}
	| Failed
	| Unavailable;

/** A space's companion panes, addressed by name. */
export type CompanionPanes = {
	list(space: SpaceRef): Promise<CompanionListing>;
	/** Starts `pane`, or restarts it with `spec.command` when it runs already. */
	run(space: SpaceRef, pane: string, spec: SplitSpec): Promise<RunPaneOutcome>;
	/** In order; types nothing when any input is unsupported. */
	input(
		space: SpaceRef,
		pane: string,
		input: readonly PaneInput[],
	): Promise<PaneInputOutcome>;
	/** The screen and up to `lines` of history above it. */
	read(space: SpaceRef, pane: string, lines: number): Promise<PaneRead>;
	setSize(space: SpaceRef, pane: string, size: PaneWidth): Promise<PaneChange>;
	close(space: SpaceRef, pane: string): Promise<PaneChange>;
	markSeeded(space: SpaceRef): Promise<PaneChange>;
	/** The splits to start again when the companion is seeded, beside the configured ones. */
	storedSplits(space: SpaceRef): Promise<StoredSplits>;
};

// ---- The layout host and its session ----

export type PaneRole = 'rail' | 'agent' | 'companion';
/** The rail's own command line, for a host that must start it elsewhere. */
export type TuiLaunch = {
	command: string;
	cwd: string;
	repo: string;
	/** False: the rail runs where it was started, with no panes beside it. */
	laidOut: boolean;
	/**
	 * The OSC 7577 report asking the terminal this process runs in to start
	 * the rail again after the terminal restarts, or null without a token. A
	 * host writes it when it hands that terminal to the rail and waits there.
	 */
	resumeReport: string | null;
};
/**
 * `inside`: this process is where the rail belongs. `delegated`: the rail was
 * started or found elsewhere and this process has only to exit.
 */
export type EnterOutcome =
	| {kind: 'inside'}
	| {kind: 'delegated'; exitCode: number}
	| {kind: 'refused'; message: string};
/** `standalone`: the rail runs with no panes beside it. */
export type SetupOutcome =
	| {kind: 'ready'; layout: LayoutSession}
	| {kind: 'standalone'; reason: string}
	| Unavailable;
export type HostOutcome = {kind: 'done'} | Failed | Unavailable;
/**
 * `rerun`: the rail is starting again in its pane, and this process ends.
 * `closed`: the host cannot rerun it, so the layout was closed as a quit
 * closes it, for the person to start the rail again.
 */
export type RelaunchOutcome =
	| {kind: 'rerun'}
	| {kind: 'closed'}
	| Failed
	| Unavailable;

export type SpaceStart = {
	agent: StartPolicy;
	companion: StartPolicy | null;
	/** The agent viewer's title, read once the agent runs: starting it records the profile the title names. */
	title: () => string;
};
/** `start` is lazy so a switch to an already shown space reads no config. */
export type ShowRequest = {
	start: () => Promise<SpaceStart>;
	/** The agent viewer's title when the space is shown without starting anything. */
	label?: string;
	/** The widths to show the space at, for a host that sets them as it swaps the panes. `reconcile` still applies them. */
	layout?: LayoutInputs;
	signal?: AbortSignal;
	/** Awaited once the space's programs run and before any viewer changes, so what the viewers showed while they started lands first. */
	started?: () => Promise<void>;
};
export type ShowOutcome =
	| {kind: 'shown'}
	| {kind: 'cancelled'}
	| Failed
	| Unavailable;
/** `deferred`: a dialog has the rail zoomed, and the splits follow when it closes. */
export type SyncOutcome =
	| {kind: 'applied'}
	| {kind: 'deferred'}
	| {kind: 'no-pane'}
	| Failed
	| Unavailable;
export type ReconcileOutcome =
	| {
			kind: 'reconciled';
			/** The rail's own pane, which the TUI draws into. */
			dimensions: {rows: number; cols: number};
			plan: PlannedLayout;
			/** The companion column as laid out, or null when there is none to measure. */
			companionColumns: number | null;
			/** The viewers were made anew and show nothing until a space is shown again. */
			rebuilt: boolean;
	  }
	| Failed
	| Unavailable;
export type BindOutcome =
	| {kind: 'bound'}
	| {kind: 'cleared'}
	| {kind: 'unsupported'}
	| Failed;
export type LayoutEvents = {
	/** Whether some terminal showing the rail has focus. */
	focus(focused: boolean): void;
	/** The terminal may have missed or lost the rail's status reports: a client arrived at the rail, or the Rex server may have restarted. */
	resync(): void;
	/** Only tmux emits it: the user dragged the companion border while `key` had its own width. */
	drag?(key: string, columns: number): void;
	/**
	 * The screen changed in a way the rail's own size does not show: the tab
	 * narrowed or widened around it, or a viewer closed. The TUI lays the
	 * panes out again.
	 */
	relayout?(): void;
	/**
	 * Only tmux emits it: something outside the TUI replaced the agent session
	 * of the space on screen, whose viewer ended with the old one. Showing the
	 * space again attaches it.
	 */
	agentReplaced?(): void;
};

/** Whether `companion width` can set the companion column's width. */
export type CompanionWidthSupport =
	| {kind: 'adjustable'}
	| {kind: 'unsupported'; reason: string};

/** Floating terminal provider for dialogs and interactive commands over the rail. */
export type PopupHost = {
	/** Window size in cells used to size a popup. */
	clientSize(): Promise<{cols: number; rows: number}>;
	/** Open a floating terminal for a dialog and hand back its PTY, `{cancelled: true}` if dismissed before ready, or undefined on failure. */
	openTerminal(
		size: {
			width: number;
			height: number;
		},
		title?: string,
	): Promise<PopupTerminal | {cancelled: true} | undefined>;
	/**
	 * Run an interactive shell command in a floating terminal; resolves with its
	 * exit code. An abort ends the command and all it started and closes the
	 * terminal, also one still opening, and resolves undefined once it has.
	 */
	runCommand(
		command: string,
		options: {cwd: string; title: string; signal: AbortSignal},
	): Promise<number | undefined>;
};

/** Enters and sets up the rail's screen. Only the TUI uses it. */
export type LayoutHost = {
	enter(launch: TuiLaunch): Promise<EnterOutcome>;
	setup(inputs: LayoutInputs): Promise<SetupOutcome>;
	/** Whether a dialog can open over the rail in a popup of its own. */
	popupAvailable(): boolean;
	/** Whether the new-space prompt should open in a popup (requires nested popups). */
	promptInPopup?: boolean;
	/** Whether the host draws native borders around panes, so the rail skips its own frame chrome. */
	nativeBorders?: boolean;
	/**
	 * How many terminal layers between the rail and the user's terminal its
	 * status reports cross, each needing a passthrough wrap. Zero when the rail
	 * writes to the terminal directly.
	 */
	statusReportDepth(): number;
	/** Forget the pane widths the user dragged, for a `pane_widths` edit to take over. */
	dropDraggedWidths(): void;
	companionWidth: CompanionWidthSupport;
};

/** One session-scoped global shortcut registered by the TUI on backends that support batch binding. */
export type GlobalKeyBinding = {
	/** Stable identifier for this binding (e.g. `sous_chef`, `float_sous_chef`, `next_fire`). */
	id: string;
	/** Tmux-style key spec (e.g. `M-s`, `M-S`, `M-f`, `M-j`, `M-k`), or null to clear. */
	key: string | null;
	/** Shell command to run when the key fires inside this repo's session. */
	command: string;
};

/** The rail's laid-out screen, which the TUI shows spaces through. */
export type LayoutSession = {
	/** Opaque id of the rail's own pane, stored in the TUI marker for rail tools and relaunch. */
	railRef: string;
	/** Floating popup host when the backend drives popups itself rather than tmux. */
	popup?: PopupHost;
	/** Toggle a space's live agent block in a floating overlay without switching spaces. */
	toggleFloatingSpace?(space: SpaceRef): Promise<HostOutcome>;
	show(space: SpaceRef, request: ShowRequest): Promise<ShowOutcome>;
	/** After a kill above the port, so the next show re-attaches. */
	forget(space: SpaceRef): void;
	/**
	 * Shows the companion's splits as `listing` has them, beside main. Each
	 * pane's current program is looked up on every call: a restarted pane runs
	 * anew, and whatever showed the old run must show the new one.
	 */
	syncSplits(space: SpaceRef, listing: CompanionListing): Promise<SyncOutcome>;
	closeSplits(): Promise<HostOutcome>;
	focus(role: PaneRole): Promise<HostOutcome>;
	/** Absent where no such app can attach. */
	singlePaneViewer?(): Promise<ViewerOutcome>;
	showMessage(
		role: 'agent' | 'companion',
		message: string,
	): Promise<HostOutcome>;
	reconcile(zoomed: boolean, inputs: LayoutInputs): Promise<ReconcileOutcome>;
	/** Returns the function that stops watching. */
	watch(events: LayoutEvents): () => void;
	companionWidth: CompanionWidthSupport;
	close(): Promise<HostOutcome>;
	/**
	 * After an install: rerun the rail as `command` in its own pane, or close
	 * the layout where it cannot. Ends this process when the rerun starts.
	 */
	relaunch(command: string): Promise<RelaunchOutcome>;
	bindSousChefKey(key: string | null, command: string): Promise<BindOutcome>;
	/**
	 * Bind a batch of session-scoped global keys in one operation. When present,
	 * the TUI calls this instead of `bindSousChefKey` with the full set of keys.
	 * `labels.sousChefEmoji` is set only in sous-chef mode, for the host's own
	 * labels of main.
	 */
	bindGlobalKeys?(
		bindings: readonly GlobalKeyBinding[],
		labels?: {sousChefEmoji?: string},
	): Promise<BindOutcome>;
	/** Hands a file dropped on the rail to the pane the pointer was over. */
	routeDrops(renderer: CliRenderer): void;
};

export type RestartOutcome = {kind: 'restarted'} | Failed;

/** `pappardelle restart`, `tui_panes` and `tui_focus_log`: the rail seen from outside the TUI. */
export type RailTools = {
	/** Reruns this repo's rail in its pane on this build. */
	restart(): Promise<RestartOutcome>;
	/** Ends all agent/companion sessions and restarts every running rail. */
	hardRestart?(yes: boolean): Promise<RestartOutcome>;
	/** The rails' panes, one tab-separated row each under a header. */
	panes(): Promise<{kind: 'rows'; text: string} | Failed>;
	/** Writes a line each time the focused rail pane or the attached clients change. */
	focusLog(seconds: number, out: (line: string) => void): Promise<HostOutcome>;
};

/** A space's tmux sessions and panes as `pappardelle space` and `spaces` report them. */
export type TmuxSessions = {
	socket: string;
	socketFlag: '-S' | '-L';
	agentSession: string;
	companionSession: string;
	/** What the agent session was called before it was renamed to agent-. */
	legacyAgentSession: string;
	agentTarget: string;
	companionTarget: string;
};
export type TmuxDetails = {
	/** Null for a space closed before its names were stored. */
	sessions(space: SpaceRef): TmuxSessions | null;
	/** Each space's panes, from one read of every pane on the server. */
	panes(): (space: SpaceRef) => SpacePanes;
};
export type SpacePanes = {agent: string | null; companion: string | null};

export type TerminalBackend = {
	name: TerminalBackendName;
	runtime: TerminalRuntime;
	layout: LayoutHost;
	/** Null where the rail cannot be reached from outside the TUI. */
	railTools: RailTools | null;
	/** Null under backends that run no tmux sessions. */
	tmuxDetails: TmuxDetails | null;
};
