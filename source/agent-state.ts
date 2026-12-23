// What a space's agent is doing, for agents that supervise other spaces. The
// status Pappardelle already tracks decides working, idle and blocked; the
// screen adds what the agent is blocked on and the states only the screen
// shows: a Codex usage limit and a draft in its composer.

import path from 'node:path';
import type {AgentPrompts} from './agent-prompts.ts';
import type {ClaudeStatusInfo} from './claude-status.ts';
import {
	draftIn,
	isAgyArtifactBanner,
	parseAgentScreen,
	type AgentScreen,
	type AgyDialogKind,
	type PermissionPrompt,
	type CodexDialog,
	type QuestionDialog,
	type UsageLimit,
} from './agent-screen.ts';
import type {ProgramStatusInfo} from './program-status.ts';
import type {
	AgentFacts,
	SpaceRef,
	TerminalRuntime,
	Unavailable,
} from './backend-port.ts';
import {mergePrompt, type PendingPrompt} from './pending-prompt.ts';
import {mergeProgramStatus} from './workspace-status.ts';

export const AGENT_STATES = [
	'working',
	'permission',
	'question',
	'auth',
	'dialog',
	'usage_limit',
	'draft',
	'idle',
	'exited',
	'no_session',
] as const;

export type AgentState = (typeof AGENT_STATES)[number];

export type WaitTarget = 'working' | 'idle' | 'blocked' | 'ready' | 'changed';

export const BLOCKED: readonly AgentState[] = [
	'permission',
	'question',
	'auth',
	'dialog',
	'usage_limit',
];

/** True when no live agent process is running in the space. */
export function isEndedAgentState(
	state: AgentState,
): state is 'exited' | 'no_session' {
	return state === 'exited' || state === 'no_session';
}

/** The states each `wait --until` target accepts; `changed` is any new state. */
export const WAIT_TARGETS: Record<
	Exclude<WaitTarget, 'changed'>,
	readonly AgentState[]
> = {
	working: ['working'],
	idle: ['idle', 'draft'],
	blocked: BLOCKED,
	ready: ['idle', 'draft', 'exited', 'no_session', ...BLOCKED],
};

export type DeferredSchedule = {
	id: string;
	at: string;
	reason: string;
	count: number;
	message: string;
};

export type AgentStateReport = {
	key: string;
	state: AgentState;
	/** The agent app that reported natively, such as `codex` or `claude-code`. */
	app: string | null;
	status: ProgramStatusInfo | null;
	permission: PermissionPrompt | null;
	question: QuestionDialog | null;
	/**
	 * What the prompt the agent is blocked on asks, set in the permission and
	 * question states. `permission` and `question` stay the screen's view of
	 * it: options as drawn, the cursor, the tabs.
	 */
	prompt: PendingPrompt | null;
	usageLimit: UsageLimit | null;
	codexDialog: CodexDialog | null;
	agyDialog: AgyDialogKind | null;
	/** Null also when an unstyled capture could not tell a draft from the placeholder. */
	composer: string | null;
	/** Deferred one-shot wake-ups waiting on this space, when any. */
	deferredSchedules?: DeferredSchedule[];
	screen: string;
};

export type AgentPaneState = {
	dead?: boolean;
	currentCommand?: string | null;
	/** False when a Claude hook record predates the tmux session's creation. */
	hookFresh?: boolean;
	/** The agent's launch wrapper marked its exit, and nothing reported since. */
	atShell?: boolean;
};

const SHELL_COMMANDS = new Set([
	'sh',
	'bash',
	'zsh',
	'fish',
	'dash',
	'ksh',
	'mksh',
	'yash',
	'ash',
	'csh',
	'tcsh',
	'nu',
	'xonsh',
	'elvish',
	'pwsh',
]);

function normalizeCommandName(command: string | null | undefined): string {
	return command ? path.posix.basename(command.trim()).replace(/^-/, '') : '';
}

export function isShellCommand(command: string | null | undefined): boolean {
	const base = normalizeCommandName(command);
	if (!base) return false;
	if (SHELL_COMMANDS.has(base)) return true;
	const userShell = normalizeCommandName(process.env['SHELL']);
	return userShell !== '' && base === userShell;
}

/**
 * The agent's launch wrapper marked its exit and nothing has reported since,
 * with a shell, not a restarted agent, in the foreground.
 */
export function isBackAtShell(
	atShell: boolean | undefined,
	currentCommand: string | null | undefined,
): boolean {
	return Boolean(atShell) && isShellCommand(currentCommand);
}

/** An agent back at its shell has ended, though its terminal lives on. */
export function agentRuns(
	facts: Pick<AgentFacts, 'exited' | 'reported' | 'currentCommand'>,
): boolean {
	return (
		!facts.exited &&
		!isBackAtShell(facts.reported?.atShell, facts.currentCommand)
	);
}

// What the agents whose input box `parseAgentScreen` reads report as their app
// or run as. Claude under tmux reports no app.
const COMPOSER_AGENTS = new Set([
	'claude',
	'claude-code',
	'codex',
	'agy',
	'antigravity',
	'opencode',
	'opencode2',
]);
// macOS names the native Claude install's process by its version.
const CLAUDE_VERSION = /^\d+\.\d+\.\d+$/;

/** Whether this is an agent whose input box Pappardelle can read, on screen now or not. */
export function hasReadableComposer(
	facts: Pick<AgentFacts, 'reported' | 'currentCommand'>,
): boolean {
	const command = normalizeCommandName(facts.currentCommand);
	return (
		COMPOSER_AGENTS.has(facts.reported?.info.app ?? '') ||
		COMPOSER_AGENTS.has(command) ||
		CLAUDE_VERSION.test(command)
	);
}

/**
 * Whether Claude's `blocked` has outlived its dialog. Claude reports nothing
 * when a prompt is approved, only when the approved command ends, and nothing
 * at all when a question is dismissed. Its dialogs take the place of its input
 * box, so with the box on screen none is open.
 */
export function isStaleClaudeBlock(
	status: ProgramStatusInfo,
	screen: Pick<AgentScreen, 'composer'>,
): boolean {
	return (
		status.app === 'claude-code' &&
		status.status === 'blocked' &&
		status.kind !== 'auth' &&
		screen.composer !== null
	);
}

export function classifyAgent(
	status: ProgramStatusInfo | null,
	screen: AgentScreen | null,
	pane?: AgentPaneState | null,
): AgentState {
	if (!screen) return 'no_session';
	if (pane?.dead) return 'exited';
	// An agent such as agy leaves its last frame, composer and all, above the
	// shell prompt, so the screen alone would read as idle and a send would be
	// typed into the shell.
	if (isBackAtShell(pane?.atShell, pane?.currentCommand)) return 'exited';
	if (screen.permission) return 'permission';
	if (screen.question) return 'question';
	// An exhausted Models & Quota panel is a usage limit (while still exposing
	// agyDialog: 'quota_panel' so scheduled wake-ups dismiss it with Escape).
	if (screen.agyDialog === 'quota_panel' && screen.usageLimit) {
		return 'usage_limit';
	}

	// Modal dialogs (such as agy's trust dialog or /artifact review) can also
	// carry an OSC blocked/permission report; classify them as dialog first.
	if (screen.codexDialog || screen.agyDialog) return 'dialog';
	// Claude's hook or OSC says it's blocked for prompts the screen doesn't parse.
	// Agy keeps OSC blocked/permission "Approve plan" while showing its open
	// composer under `N artifact · /artifact to review`; that is not a modal prompt.
	if (status?.status === 'blocked' && !isStaleClaudeBlock(status, screen)) {
		if (status.kind === 'question') return 'question';
		if (status.kind === 'auth') return 'auth';
		if (!isAgyArtifactBanner(status, screen)) return 'permission';
	}

	if (screen.usageLimit) return 'usage_limit';
	if (status?.status === 'working' || screen.spinner) return 'working';
	if (draftIn(screen) !== null) return 'draft';
	// Require a prior status source from this session so a newly started shell
	// (including a respawned Claude space with a stale hook on disk) or an
	// unmonitored stub does not report as exited before the agent launches.
	const hasLiveSource =
		status?.source === 'osc' ||
		(status?.source === 'hook' && pane?.hookFresh !== false);
	if (
		screen.composer === null &&
		hasLiveSource &&
		isShellCommand(pane?.currentCommand)
	) {
		return 'exited';
	}

	return 'idle';
}

export type AgentStateDeps = {
	repo: string;
	runtime: TerminalRuntime;
	now: () => Date;
	/** The hook's status key: the space key, or `{repo}-{branch}` for main. */
	hookKey: string;
	readHook: (key: string) => Promise<ClaudeStatusInfo>;
	prompts: AgentPrompts;
};

const SCREEN_TAIL_LINES = 40;

/** The keys of every space with a live agent or companion. */
export async function listAgentKeys(
	runtime: Pick<TerminalRuntime, 'liveSpaces'>,
	repo: string,
): Promise<{kind: 'keys'; keys: string[]} | Unavailable> {
	const live = await runtime.liveSpaces(repo);
	return live.kind === 'live' ? {kind: 'keys', keys: [...live.keys]} : live;
}

/** The agent's screen, parsed. */
export type ScreenRead =
	| {kind: 'screen'; screen: AgentScreen}
	| {kind: 'no-session'}
	| Unavailable;

/** The agent's screen with `lines` of history. */
export async function readAgentScreen(
	space: SpaceRef,
	lines: number,
	runtime: Pick<TerminalRuntime, 'capture'>,
	now: Date,
): Promise<ScreenRead> {
	const captured = await runtime.capture(space, lines);
	return captured.kind === 'screen'
		? {
				kind: 'screen',
				screen: parseAgentScreen(captured.text, now, {
					styled: captured.styled,
				}),
			}
		: captured;
}

/** An unreachable runtime is no answer about the agent, never `no_session`. */
export type AgentStateRead =
	| {kind: 'report'; report: AgentStateReport}
	| Unavailable;

export async function readAgentState(
	key: string,
	deps: AgentStateDeps,
): Promise<AgentStateRead> {
	const space = {repo: deps.repo, key};
	const read = await readAgentScreen(
		space,
		SCREEN_TAIL_LINES,
		deps.runtime,
		deps.now(),
	);
	if (read.kind === 'unavailable') return read;
	const screen = read.kind === 'screen' ? read.screen : null;
	const lookup = screen ? await deps.runtime.agentFacts(space) : null;
	if (lookup?.kind === 'unavailable') return lookup;
	const facts = lookup?.kind === 'agent' ? lookup.facts : null;
	const hook = await deps.readHook(deps.hookKey);
	const status = mergeProgramStatus(hook, facts?.reported ?? null);
	const hookFresh =
		hook?.lastUpdate !== undefined && typeof facts?.startedAtMs === 'number'
			? hook.lastUpdate >= facts.startedAtMs
			: true;
	const classified = classifyAgent(status, screen, {
		dead: facts?.exited,
		currentCommand: facts?.currentCommand,
		hookFresh,
		atShell: facts?.reported?.atShell,
	});
	const shown = {
		permission: screen?.permission ?? null,
		question: screen?.question ?? null,
	};
	// Only a prompt that is up is asked about, so polling an idle space costs
	// no lookup.
	const prompt =
		classified === 'permission' || classified === 'question'
			? mergePrompt(shown, await deps.prompts.read(shown))
			: null;
	// The status says blocked; only the agent's record can say on what when
	// the screen didn't parse it.
	const state =
		prompt && !shown.permission && !shown.question
			? prompt.kind === 'question'
				? 'question'
				: 'permission'
			: classified;
	const live = state !== 'exited';
	const report: AgentStateReport = {
		key,
		state,
		app: status?.app ?? null,
		status,
		permission: live ? shown.permission : null,
		question: live ? shown.question : null,
		prompt,
		usageLimit: live ? (screen?.usageLimit ?? null) : null,
		codexDialog: live ? (screen?.codexDialog ?? null) : null,
		agyDialog: live ? (screen?.agyDialog ?? null) : null,
		composer:
			live && typeof screen?.composer === 'string' ? screen.composer : null,
		screen: (screen?.lines ?? [])
			.map(line => line.trimEnd())
			.filter(line => line !== '')
			.slice(-SCREEN_TAIL_LINES)
			.join('\n'),
	};
	return {kind: 'report', report};
}
