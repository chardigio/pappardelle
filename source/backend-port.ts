// What Pappardelle asks of the program that runs its spaces' terminals.
//
// A backend (`backends.ts`) answers through these types, so everything above
// this file works the same under tmux and herdr-core and never names a
// session, pane or terminal address. Every outcome is a closed union, and
// `unavailable` means the runtime could not be asked: never that what was
// asked about is absent.

import type {TerminalBackendName} from './backend.ts';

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

/** What a submitted prompt or a key press came to. */
export type AgentSendResult =
	| 'sent'
	| 'draft'
	| 'prompt'
	| 'no-session'
	| 'busy'
	/** The text showed in the input box and was still there after two Enters. */
	| 'unsubmitted'
	| 'failed';

export type KeyPressOptions = {
	/** Set by `pappardelle answer`, which has already checked the prompt. */
	answering?: boolean;
	/** Type each entry as text rather than as a key name such as Enter. */
	literal?: boolean;
};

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
	/** Submit `text` to the agent; `force` sends over a draft, never over a prompt. */
	sendPrompt(
		space: SpaceRef,
		text: string,
		options: {force: boolean},
	): Promise<AgentSendResult>;
	sendKeys(
		space: SpaceRef,
		keys: readonly string[],
		options: KeyPressOptions,
	): Promise<AgentSendResult>;
};

export type TerminalBackend = {
	name: TerminalBackendName;
	runtime: TerminalRuntime;
};
