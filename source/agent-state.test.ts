import {agentScreenFixture as fixture} from '../test/helpers/agent-screens.ts';
import {snapshotOf} from '../test/helpers/program-status.ts';
import {idowIdentities, spacesNamedBy} from '../test/helpers/state.ts';
import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {test, expect} from 'bun:test';
import {thrownBy} from '../test/helpers/thrown.ts';
import {innerServerOver} from '../test/helpers/tmux-command-list.ts';
import {parseAgentScreen} from './agent-screen.ts';
import {
	agentRuns,
	classifyAgent,
	readAgentState,
	WAIT_TARGETS,
} from './agent-state.ts';
import type {AgentPrompts} from './agent-prompts.ts';
import type {ClaudeStatusInfo} from './claude-status.ts';
import type {PendingPrompt} from './pending-prompt.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {
	parseStatusPane,
	type ProgramStatusSnapshot,
} from './program-status-monitor.ts';
import {
	supervisedInnerTmuxRunner,
	supervisedServerTmuxRunner,
	type OuterTmuxRunner,
} from './tmux.ts';
import {tmuxRuntime} from './tmux-runtime.ts';
import {INNER_SOCKET} from './state-env.ts';

/** One live agent session, `agent-repo-STA-1`, showing `screen`. */
function runner(screen: string | null, paneListing?: string): OuterTmuxRunner {
	return args => {
		if (args[0] === 'list-sessions') {
			return {status: 0, stdout: screen === null ? '' : 'agent-repo-STA-1\n'};
		}

		if (args[0] === 'capture-pane') return {status: 0, stdout: screen ?? ''};
		if (args[0] === 'list-panes' && paneListing !== undefined) {
			return {status: 0, stdout: paneListing};
		}

		return {status: 1, stdout: ''};
	};
}

/** The space's runtime over one tmux, reading `snapshot` for its agent. */
function tmuxOver(tmux: OuterTmuxRunner, snapshot?: ProgramStatusSnapshot) {
	return {
		runtime: tmuxRuntime({
			spaces: spacesNamedBy(idowIdentities('repo', () => ['STA-1'])),
			runners: {
				inner: innerServerOver(tmux),
				outer: () => ({status: 1, stdout: ''}),
			},
			place: OUTSIDE_TMUX,
			status: readStatus({runner: tmux, read: async () => snapshot ?? null}),
			sleep: async () => undefined,
		}),
	};
}

const state = async (
	screen: string | null,
	hook: Partial<ClaudeStatusInfo> = {},
	options: {
		paneListing?: string;
		snapshot?: ProgramStatusSnapshot;
		prompts?: AgentPrompts;
	} = {},
) => {
	const read = await readAgentState('STA-1', {
		repo: 'repo',
		...tmuxOver(runner(screen, options.paneListing), options.snapshot),
		now: () => new Date(2026, 10, 9, 12, 0),
		hookKey: 'STA-1',
		readHook: async () => ({status: 'unknown', ...hook}),
		prompts: options.prompts ?? {
			read: async () => ({kind: 'none'}),
			answer: async () => unreachable('answer'),
			reply: null,
		},
	});
	if (read.kind === 'unavailable') throw new Error(read.reason);
	return read.report;
};
const stateOf = async (
	screen: string | null,
	hook: Partial<ClaudeStatusInfo> = {},
) => {
	const report = await state(screen, hook);
	return report.state;
};

test('a prompt on screen wins over a hook that still says working', async () => {
	const report = await state(fixture('claude-permission-bash'), {
		status: 'processing',
	});
	expect(report.state).toBe('permission');
	expect(report.permission?.command).toBe('cksum greet.js');
});

test("a blocked hook is a prompt even when the screen doesn't parse one", async () => {
	const blocked = (tool: string): Partial<ClaudeStatusInfo> => ({
		status: 'waiting_for_approval',
		tool,
	});
	expect(await stateOf('❯ ', blocked('Write'))).toBe('permission');
	expect(await stateOf('❯ ', blocked('AskUserQuestion'))).toBe('question');
});

test("Claude's hook says nothing when a prompt ends, so its blocked is stale once the input box is back", async () => {
	const blocked: Partial<ClaudeStatusInfo> = {
		status: 'waiting_for_approval',
		tool: 'Bash',
	};
	// The command it asked about was approved and still runs.
	const running = await state(fixture('claude-357-approved-running'), blocked);
	expect(running.state).toBe('working');
	expect(running.prompt).toBe(null);
	// Its question was dismissed with Escape.
	expect(
		await stateOf(fixture('claude-idle'), {
			...blocked,
			tool: 'AskUserQuestion',
		}),
	).toBe('idle');
	// A dialog the parser doesn't know has taken the box's place.
	expect(await stateOf(fixture('claude-357-model-picker'), blocked)).toBe(
		'permission',
	);
});

test("the agent's record of a prompt says what it asks, and the screen's view stays", async () => {
	const recorded: PendingPrompt = {
		kind: 'approval',
		source: {kind: 'structured', from: 'claude-hook', id: 'toolu_1'},
		tool: 'Bash',
		subagent: null,
		description: 'Compute checksum of greet.js',
		action: {
			kind: 'command',
			command: 'cksum greet.js',
			cwd: '/work/STA-1',
			joined: null,
		},
	};
	const report = await state(
		fixture('claude-permission-bash'),
		{},
		{
			prompts: {
				read: async () => ({kind: 'prompt', prompt: recorded}),
				answer: async () => unreachable('answer'),
				reply: null,
			},
		},
	);
	expect(report.state).toBe('permission');
	expect(report.prompt).toEqual(recorded);
	expect(report.permission?.options.map(option => option.number)).toEqual([
		1, 2, 3, 4,
	]);
});

test("a blocked agent's record names the prompt its screen doesn't parse", async () => {
	const form: PendingPrompt = {
		kind: 'question',
		source: {kind: 'structured', from: 'opencode-api', id: 'frm_1'},
		questions: [
			{
				header: 'Favorite color',
				question: 'Favorite color?',
				options: [{label: 'Green'}],
				multiSelect: false,
				other: true,
			},
		],
	};
	const report = await state(
		'❯ ',
		{status: 'waiting_for_approval', tool: 'question'},
		{
			prompts: {
				read: async () => ({kind: 'prompt', prompt: form}),
				answer: async () => unreachable('answer'),
				reply: null,
			},
		},
	);
	expect(report.state).toBe('question');
	expect(report.prompt).toEqual(form);
});

test('an agent that is not blocked is not asked for its prompt', async () => {
	const report = await state(
		fixture('claude-idle'),
		{},
		{
			prompts: {
				read: async () => unreachable('read'),
				answer: async () => unreachable('answer'),
				reply: null,
			},
		},
	);
	expect(report.state).toBe('idle');
	expect(report.prompt).toBe(null);
});

test('the screen alone shows a Codex usage limit, a draft and a spinner', async () => {
	expect(await stateOf(fixture('codex-limit-narrow'))).toBe('usage_limit');
	expect(await stateOf(fixture('codex-draft'))).toBe('draft');
	expect(await stateOf(fixture('claude-working'))).toBe('working');
	expect(await stateOf(fixture('claude-idle'))).toBe('idle');
	expect(await stateOf(fixture('claude-suggestion-named'))).toBe('idle');
	expect(await stateOf(fixture('claude-draft-named'))).toBe('draft');
	expect(await stateOf(fixture('claude-shell-draft'))).toBe('draft');
	expect(await stateOf(fixture('claude-shell-empty'))).toBe('idle');
	expect(await stateOf(fixture('agy-subagent-manage'))).toBe('dialog');
});

test('a space with no agent session says so', async () => {
	expect(await stateOf(null)).toBe('no_session');
});

test('every blocked state counts as ready, and working never does', () => {
	for (const blocked of WAIT_TARGETS.blocked) {
		expect(WAIT_TARGETS.ready.includes(blocked)).toBe(true);
	}

	expect(WAIT_TARGETS.ready.includes('exited')).toBe(true);
	expect(WAIT_TARGETS.ready.includes('working')).toBe(false);
});

const paneRow = (
	command: string,
	{
		pinned = '%1',
		pid = '42',
		dead = false,
		piped = !dead,
		marker = '42.marker',
		createdSeconds,
	}: {
		pinned?: string;
		pid?: string;
		dead?: boolean;
		piped?: boolean;
		marker?: string;
		createdSeconds?: number;
	} = {},
) =>
	[
		'agent-repo-STA-1',
		'1',
		pinned,
		'%1',
		pid,
		dead ? '1' : '0',
		piped ? '1' : '0',
		marker,
		command,
		'/work',
		createdSeconds === undefined ? '' : String(createdSeconds),
	].join('\t') + '\n';

test('dead pane and exited-to-shell panes classify as exited, not idle or permission', async () => {
	// Dead remain-on-exit pane overrides stale hook and frozen prompt on screen.
	const dead = await state(
		fixture('claude-permission-bash'),
		{status: 'waiting_for_approval', tool: 'Bash'},
		{paneListing: paneRow('bash', {pid: '', dead: true})},
	);
	expect(dead.state).toBe('exited');
	expect(dead.permission).toBe(null);

	// Unmonitored dead remain-on-exit pane on tmux 3.8+ (empty pane_pid and marker).
	const unmonitoredDead = await state(
		fixture('claude-permission-bash'),
		{status: 'waiting_for_approval', tool: 'Bash'},
		{
			paneListing: paneRow('bash', {
				pinned: '',
				pid: '',
				dead: true,
				marker: '',
			}),
		},
	);
	expect(unmonitoredDead.state).toBe('exited');
	expect(unmonitoredDead.permission).toBe(null);

	// Alive pane back at login shell after OSC 133;A cleared idle classifies as exited.
	const pane = parseStatusPane('%1\t42\t0\t1\t42.marker', INNER_SOCKET)!;
	const target = {repo: 'repo', key: 'STA-1', pane};
	const shellAfterOsc = await state(
		'[user@host qa-a1]$ ',
		{},
		{
			paneListing: paneRow('zsh'),
			snapshot: snapshotOf(target, [], {updatedAt: 0}),
		},
	);
	expect(shellAfterOsc.state).toBe('exited');

	// Alive pane back at shell after Claude's hook reported also classifies as exited.
	const shellAfterHook = await state(
		'[user@host qa-a1]$ ',
		{status: 'ended'},
		{paneListing: paneRow('bash')},
	);
	expect(shellAfterHook.state).toBe('exited');

	// Exited-to-shell after crash where OSC snapshot retained `done`.
	const crashedAfterDone = await state(
		'[user@host qa-a1]$ ',
		{},
		{
			paneListing: paneRow('bash'),
			snapshot: snapshotOf(
				target,
				[{state: 'done', id: '', app: 'antigravity'}],
				{updatedAt: 0},
			),
		},
	);
	expect(crashedAfterDone.state).toBe('exited');

	// Live agent with a composer or non-shell process stays idle, never exited.
	const liveComposer = await state(
		fixture('agy-idle'),
		{},
		{
			paneListing: paneRow('bash'),
		},
	);
	expect(liveComposer.state).toBe('idle');

	const nonShell = await state(
		'',
		{},
		{
			paneListing: paneRow('agy'),
		},
	);
	expect(nonShell.state).toBe('idle');
});

test("a pane back at the shell after the wrapper's exit mark is exited, whatever the agent left on screen", async () => {
	const pane = parseStatusPane('%1\t42\t0\t1\t42.marker', INNER_SOCKET)!;
	const target = {repo: 'repo', key: 'STA-1', pane};
	// agy's /quit leaves its last frame, its `>` composer included, above the
	// shell prompt.
	const quitScreen = `${fixture('agy-idle')}\n[user@host qa-a1]$ `;
	const atShell = snapshotOf(
		target,
		[{state: 'idle', id: '', app: 'antigravity'}],
		{atShell: true},
	);

	const quit = await state(
		quitScreen,
		{},
		{paneListing: paneRow('bash'), snapshot: atShell},
	);
	expect(quit.state).toBe('exited');
	expect(quit.composer).toBe(null);

	// Without the mark the same screen is a live agent's.
	const live = await state(
		quitScreen,
		{},
		{paneListing: paneRow('bash'), snapshot: {...atShell, atShell: false}},
	);
	expect(live.state).toBe('idle');

	// The agent started again from that shell.
	const relaunched = await state(
		fixture('agy-idle'),
		{},
		{paneListing: paneRow('agy'), snapshot: atShell},
	);
	expect(relaunched.state).toBe('idle');
});

test("Codex's MCP tool approval reads as a permission prompt, not a draft", async () => {
	const report = await state(fixture('codex-mcp-approval'));
	expect(report.state).toBe('permission');
	expect(report.composer).toBe(null);
});

test('a shell foreground with no prior agent status source does not classify as exited', async () => {
	// A newly created space still running its login shell before the agent
	// launches (or an unmonitored test stub) has no status source yet.
	const noStatus = await state(
		'',
		{},
		{
			paneListing: paneRow('bash'),
		},
	);
	expect(noStatus.state).toBe('idle');

	const unknownHook = await state(
		'',
		{status: 'unknown'},
		{paneListing: paneRow('zsh')},
	);
	expect(unknownHook.state).toBe('idle');

	// A respawned Claude space still starting in its shell has an older hook
	// record on disk (lastUpdate < session_created): do not classify as exited.
	const sessionCreatedSeconds = 1_764_162_700;
	const createdListing = paneRow('bash', {
		createdSeconds: sessionCreatedSeconds,
	});
	const staleHook = await state(
		'',
		{status: 'ended', lastUpdate: sessionCreatedSeconds * 1000 - 1000},
		{paneListing: createdListing},
	);
	expect(staleHook.state).toBe('idle');

	// Once Claude has reported in this session (lastUpdate >= session_created),
	// returning to the shell classifies as exited.
	const freshHook = await state(
		'',
		{status: 'ended', lastUpdate: sessionCreatedSeconds * 1000},
		{paneListing: createdListing},
	);
	expect(freshHook.state).toBe('exited');
});

test('agy trust, /artifact review, and plan-approval OSC blocked states classify accurately', () => {
	const now = new Date(2026, 10, 9, 12, 0);
	const oscBlocked = (message: string) => ({
		status: 'blocked' as const,
		kind: 'permission' as const,
		app: 'antigravity',
		message,
		source: 'osc' as const,
	});

	expect(
		classifyAgent(
			oscBlocked('Trust this folder?'),
			parseAgentScreen(fixture('agy-trust'), now, {styled: true}),
		),
	).toBe('dialog');

	expect(
		classifyAgent(
			oscBlocked('Approve plan'),
			parseAgentScreen(fixture('agy-plan-artifact-review'), now, {
				styled: true,
			}),
		),
	).toBe('dialog');

	expect(
		classifyAgent(
			oscBlocked('Approve plan'),
			parseAgentScreen(fixture('agy-plan-approval'), now, {styled: true}),
		),
	).toBe('idle');

	// A real unparsed tool/subagent prompt must never be swallowed by a lingering artifact banner.
	expect(
		classifyAgent(
			oscBlocked('Approve Bash: rm -rf /'),
			parseAgentScreen(fixture('agy-plan-approval'), now, {styled: true}),
		),
	).toBe('permission');

	const planWithDraft = parseAgentScreen(
		[
			'  1 artifact · /artifact to review',
			'────────────────────',
			'\u001B[94m>\u001B[39m add a step 3',
			'────────────────────',
			'-- INSERT -- ? for shortcuts   plan · Gemini 4 Hydrogen · medium',
		].join('\n'),
		now,
		{styled: true},
	);
	expect(classifyAgent(oscBlocked('Approve plan'), planWithDraft)).toBe(
		'draft',
	);
});

test('the supervision runners refuse to end any tmux session', () => {
	const inner = supervisedInnerTmuxRunner('pappardelle_inner');
	for (const verb of ['kill-server', 'kill-session', 'kill-pane']) {
		{
			const error = thrownBy(() => inner([verb]));
			expect(error.message).toBe(`Supervision never runs tmux ${verb}`);
		}
		expect(() => supervisedServerTmuxRunner([verb, '-t', 'x'])).toThrow();
	}
});

test('an agent back at its shell no longer runs, though its terminal does', () => {
	const reported = (atShell: boolean) => ({
		info: {status: 'idle' as const},
		authoritative: true,
		exited: false,
		atShell,
		generation: 'g',
		updatedAt: 0,
	});
	expect(
		agentRuns({exited: false, reported: reported(true), currentCommand: 'zsh'}),
	).toBe(false);
	expect(agentRuns({exited: true, reported: null, currentCommand: null})).toBe(
		false,
	);
	// Started again by hand in that shell: the exit mark predates it.
	expect(
		agentRuns({
			exited: false,
			reported: reported(true),
			currentCommand: 'claude',
		}),
	).toBe(true);
	expect(
		agentRuns({
			exited: false,
			reported: reported(false),
			currentCommand: 'zsh',
		}),
	).toBe(true);
});
