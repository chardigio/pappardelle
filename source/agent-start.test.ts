import path from 'node:path';
import {test, expect} from 'bun:test';
import {
	testState,
	writeClaudeStatus,
	spacesNamedBy,
} from '../test/helpers/state.ts';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {readStatus} from '../test/helpers/tmux-status.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {waitForAgentStart} from './agent-start.ts';
import type {
	AgentFacts,
	AgentFactsLookup,
	ReportedStatus,
} from './backend-port.ts';
import {createBackend, readSettings} from './backends.ts';
import type {ClaudeSessionState} from './claude-status.ts';

async function fixture() {
	const state = await testState();
	const {daos, stateDir: dir} = state;
	const statusKey = 'test-repo-TEST-1';
	const worktree = path.join(dir, '.worktrees', 'test-repo', 'TEST-1');
	const since = Date.now();
	const write = async (
		status: Pick<ClaudeSessionState, 'event' | 'cwd' | 'lastUpdate'>,
	) =>
		writeClaudeStatus(state, {
			sessionId: 'session',
			workspaceName: statusKey,
			status: 'waiting_for_input',
			...status,
		});

	const wait = async (timeoutMs = 0) =>
		waitForAgentStart({
			claudeStatus: daos.claudeStatus,
			statusKey,
			worktree,
			since,
			timeoutMs,
			pollMs: 20,
		});
	return {dir, worktree, since, write, wait};
}

test('a fresh SessionStart from the worktree confirms the agent', async () => {
	const f = await fixture();
	await f.write({event: 'SessionStart', cwd: f.worktree, lastUpdate: f.since});
	expect(await f.wait()).toBe(true);
});

test('a SessionStart from a subdirectory of the worktree counts', async () => {
	const f = await fixture();
	await f.write({
		event: 'SessionStart',
		cwd: path.join(f.worktree, 'packages', 'app'),
		lastUpdate: f.since,
	});
	expect(await f.wait()).toBe(true);
});

test('a later event that replaced SessionStart counts', async () => {
	const f = await fixture();
	await f.write({event: 'Stop', cwd: f.worktree, lastUpdate: f.since});
	expect(await f.wait()).toBe(true);
});

test('a status written before the open does not count', async () => {
	const f = await fixture();
	await f.write({
		event: 'SessionStart',
		cwd: f.worktree,
		lastUpdate: f.since - 1,
	});
	expect(await f.wait()).toBe(false);
});

test("another repo's space with the same key does not count", async () => {
	const f = await fixture();
	await f.write({
		event: 'SessionStart',
		cwd: path.join(f.dir, '.worktrees', 'test-repo-other', 'TEST-1'),
		lastUpdate: f.since,
	});
	expect(await f.wait()).toBe(false);
});

test('an ended agent does not count', async () => {
	const f = await fixture();
	await f.write({event: 'SessionEnd', cwd: f.worktree, lastUpdate: f.since});
	expect(await f.wait()).toBe(false);
});

test('no status file times out', async () => {
	const f = await fixture();
	expect(await f.wait()).toBe(false);
});

test('an agent that starts during the wait is confirmed', async () => {
	const f = await fixture();
	setTimeout(() => {
		void f.write({
			event: 'SessionStart',
			cwd: f.worktree,
			lastUpdate: Date.now(),
		});
	}, 100);
	expect(await f.wait(5000)).toBe(true);
});

/** A space whose agent the runtime reports with `facts`, read on each poll. */
async function oscFixture() {
	const state = await testState();
	const issueKey = 'TEST-1';
	const worktree = path.join(
		state.stateDir,
		'.worktrees',
		state.repo,
		issueKey,
	);
	const wait = async (
		facts: () => AgentFactsLookup,
		options: {since: number; timeoutMs?: number},
	) =>
		waitForAgentStart({
			claudeStatus: state.daos.claudeStatus,
			statusKey: `${state.repo}-${issueKey}`,
			worktree,
			since: options.since,
			timeoutMs: options.timeoutMs ?? 0,
			pollMs: 20,
			agentFacts: async () => facts(),
		});
	return {wait};
}

function reportedAgent(
	overrides: Partial<ReportedStatus> = {},
	agent: Partial<AgentFacts> = {},
): AgentFactsLookup {
	return {
		kind: 'agent',
		facts: {
			reported: {
				info: {status: 'idle', app: 'antigravity'},
				authoritative: true,
				exited: false,
				atShell: false,
				generation: 'g1',
				updatedAt: Date.now(),
				...overrides,
			},
			cwd: '/work',
			currentCommand: 'agy',
			exited: false,
			startedAtMs: null,
			pid: null,
			...agent,
		},
	};
}

test('a fresh OSC report arriving during the wait confirms an agy or Codex start', async () => {
	const f = await oscFixture();
	const since = Date.now();
	let current: AgentFactsLookup = {kind: 'no-session'};
	setTimeout(() => {
		current = reportedAgent({updatedAt: Date.now()});
	}, 60);

	expect(await f.wait(() => current, {since, timeoutMs: 5000})).toBe(true);
});

test('an already-running idle OSC agent opened with --resume confirms even when its report predates since', async () => {
	const f = await oscFixture();
	const since = Date.now();
	expect(
		await f.wait(() => reportedAgent({updatedAt: since - 60_000}), {since}),
	).toBe(true);
});

test('an agent that reported idle and then exited to a shell with the same generation does not confirm', async () => {
	const f = await oscFixture();
	for (const shell of ['bash', '-zsh', 'nu']) {
		const since = Date.now();
		const prior = reportedAgent(
			{updatedAt: since - 60_000},
			{currentCommand: shell},
		);
		expect(await f.wait(() => prior, {since})).toBe(false);
	}

	const previousShell = process.env['SHELL'];
	process.env['SHELL'] = '/usr/local/bin/custom-shell';
	try {
		const since = Date.now();
		const prior = reportedAgent(
			{updatedAt: since - 60_000},
			{currentCommand: '-custom-shell'},
		);
		expect(await f.wait(() => prior, {since})).toBe(false);
	} finally {
		if (previousShell === undefined) delete process.env['SHELL'];
		else process.env['SHELL'] = previousShell;
	}
});

test('an exited agent, an ended report, a hook-only status or an unknown status does not confirm', async () => {
	const f = await oscFixture();
	const since = Date.now();
	for (const bad of [
		reportedAgent({}, {exited: true}),
		reportedAgent({exited: true}),
		reportedAgent({authoritative: false}),
		reportedAgent({info: {status: 'unknown'}}),
		{kind: 'unavailable', reason: 'down'} as const,
	]) {
		expect(await f.wait(() => bad, {since})).toBe(false);
	}
});

// The herdr-core runtime runs no tmux: a start is confirmed from what the
// agent reported to hc.
test('under herdr-core, an agent whose OSC report is newer than the open confirms its start', async () => {
	const {core, terminals} = await terminalCore();
	const {runtime} = createBackend('herdr', {
		settings: await readSettings({}),
		checkout: {repoName: 'repo'},
		spaces: spacesNamedBy({
			get: () => unreachable('herdr names terminals by key'),
			list: () => unreachable('herdr names terminals by key'),
		}),
		tmux: {
			inner() {
				throw new Error('herdr runs no tmux');
			},
			outer() {
				throw new Error('herdr runs no tmux');
			},
			status: readStatus(),
		},
		connectCore: () => core,
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});
	const space = {repo: 'repo', key: 'TEST-1'};
	const since = Date.now();
	expect(
		await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {command: 'codex', reportExit: false, cwd: '/work', env: {}},
			}),
		}),
	).toEqual({kind: 'started'});
	setTimeout(() => {
		Object.assign(terminals[0]!, {
			reported: true,
			status: {state: 'idle', app: 'codex'},
			status_ms: Date.now(),
		});
	}, 60);

	const state = await testState();
	expect(
		await waitForAgentStart({
			claudeStatus: state.daos.claudeStatus,
			statusKey: 'repo-TEST-1',
			worktree: '/work',
			since,
			timeoutMs: 5000,
			pollMs: 20,
			agentFacts: async () => runtime.agentFacts(space),
		}),
	).toBe(true);
});
