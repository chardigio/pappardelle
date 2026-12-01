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
import type {ResolvedCompanionSplit} from './config.ts';
import type {LayoutInputs, PlannedLayout} from './layout-plan.ts';
import type {ProgramStatusInfo} from './program-status.ts';

export type SpaceRef = {repo: string; key: string};
export type Unavailable = {kind: 'unavailable'; reason: string};
export type Failed = {kind: 'failed'; reason: string};

// ---- Starting programs ----

/** A program to start: what runs, where, and with which env. */
export type PreparedLaunch = {
	argv: readonly string[];
	cwd: string;
	env: Readonly<Record<string, string>>;
};
export type Prepared = {kind: 'prepared'; launch: PreparedLaunch} | Failed;

/** Runs `prepare` only when it must start, so a running agent keeps the profile it was started with. */
export type StartPolicy =
	| {kind: 'start'; prepare: () => Promise<Prepared>}
	| {kind: 'existing-only'};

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
	/** Which run of the agent reported; a new run starts a new one. */
	generation: string;
	updatedAt: number;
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
	ensureAgent(space: SpaceRef, start: StartPolicy): Promise<EnsureOutcome>;
	ensureCompanion(space: SpaceRef, start: StartPolicy): Promise<EnsureOutcome>;
	/** Splits, then companion, then agent. */
	kill(space: SpaceRef): Promise<KillOutcome>;
	/** Spaces of `repo` with an agent or companion running. */
	liveSpaces(repo: string): Promise<LiveSpaces>;
	/** Before `registry.settle`: tmux renames legacy agent sessions here. */
	migrate(repo: string): Promise<MaintenanceOutcome>;
	/** After `settle`: `keep` holds every key whose programs must survive. */
	reap(repo: string, keep: ReadonlySet<string>): Promise<MaintenanceOutcome>;
	capture(space: SpaceRef, lines: number): Promise<Capture>;
	/** Env a detached `pappardelle` (timers) needs to reach this runtime. */
	detachedEnv(): Readonly<Record<string, string>>;
	agentFacts(space: SpaceRef): Promise<AgentFactsLookup>;
	agents(repo: string): Promise<AgentListing>;
	currentSpace(): Promise<CurrentSpace>;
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
	signal?: AbortSignal;
	/** The splits a companion never seeded starts with, read only when one is needed. */
	seedSplits?: () => ResolvedCompanionSplit[] | undefined;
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
	/** A client arrived at the rail and may have missed its status reports. */
	resync(): void;
	/** Only tmux emits it: the user dragged the companion border while `key` had its own width. */
	drag?(key: string, columns: number): void;
};

/** Enters and sets up the rail's screen. Only the TUI uses it. */
export type LayoutHost = {
	enter(launch: TuiLaunch): Promise<EnterOutcome>;
	setup(inputs: LayoutInputs): Promise<SetupOutcome>;
	/** Whether a dialog can open over the rail in a popup of its own. */
	popupAvailable(): boolean;
	/** How many tmux servers the rail's status reports cross to reach the terminal. */
	statusReportDepth(): number;
};

/** The rail's laid-out screen, which the TUI shows spaces through. */
export type LayoutSession = {
	/** Opaque id of the rail's own pane, stored in the TUI marker for rail tools and relaunch. */
	railRef: string;
	show(space: SpaceRef, request: ShowRequest): Promise<ShowOutcome>;
	/** After a kill above the port, so the next show re-attaches. */
	forget(space: SpaceRef): void;
	syncSplits(space: SpaceRef): Promise<SyncOutcome>;
	closeSplits(): Promise<HostOutcome>;
	focus(role: PaneRole): Promise<HostOutcome>;
	showMessage(
		role: 'agent' | 'companion',
		message: string,
	): Promise<HostOutcome>;
	reconcile(zoomed: boolean, inputs: LayoutInputs): Promise<ReconcileOutcome>;
	/** Returns the function that stops watching. */
	watch(events: LayoutEvents): () => void;
	companionWidth: {kind: 'adjustable'} | {kind: 'unsupported'; reason: string};
	close(): Promise<HostOutcome>;
	/**
	 * After an install: rerun the rail as `command` in its own pane, or close
	 * the layout where it cannot. Ends this process when the rerun starts.
	 */
	relaunch(command: string): Promise<HostOutcome>;
	bindSousChefKey(key: string | null, command: string): Promise<BindOutcome>;
	/** Hands a file dropped on the rail to the pane the pointer was over. */
	routeDrops(renderer: CliRenderer): void;
};

/** `pappardelle restart`, `tui_panes` and `tui_focus_log`: the rail seen from outside the TUI. */
export type RailTools = {
	/** Reruns this repo's rail in its pane on this build. */
	restart(): Promise<{kind: 'restarted'} | Failed>;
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
	panes(space: SpaceRef): {agent: string | null; companion: string | null};
};

export type TerminalBackend = {
	name: TerminalBackendName;
	runtime: TerminalRuntime;
	layout: LayoutHost;
	/** Null where the rail cannot be reached from outside the TUI. */
	railTools: RailTools | null;
	/** Null under backends that run no tmux sessions. */
	tmuxDetails: TmuxDetails | null;
};
