import {readStatus} from '../test/helpers/tmux-status.ts';
import {fixedConfig} from '../test/helpers/memory-config-source.ts';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import type {PappardelleConfig} from './config.ts';
import type {LaunchedAgentProfile} from './space-state.ts';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {connection, terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {publishSnapshot, snapshotOf} from '../test/helpers/program-status.ts';
import {
	recordAgentSessions,
	testState,
	writeClaudeStatus,
	testCheckout,
	spacesNamedBy,
} from '../test/helpers/state.ts';
import {setTestEnv} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {createBackend, readSettings} from './backends.ts';
import {parseStatusPane} from './program-status-monitor.ts';
import {runSuperviseCommand} from './supervise-command.ts';
import {
	defaultSuperviseDeps,
	readAgyQuota,
	timerEnv,
} from './supervise-runtime.ts';
import {sanitizedSideEnv} from './side-command.ts';
import {systemProcesses} from './process-tree.ts';
import {stateDbPath} from './state-db.ts';

const NO_TRACKER = {
	getIssueLineage: async () => unreachable('the tracker is not stubbed'),
	setIssueParent: async () => unreachable('the tracker is not stubbed'),
};

test("a Claude space reports to a Claude sous-chef with SendMessage under main's session name", async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(testConfig({sous_chef: {enabled: true}})),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	expect(deps.sousChefMode()).toBe(true);
	expect(await deps.reportToSousChef('STA-1')).toBe(
		'Update `repo-sous-chef` with SendMessage when blocked, done, opening a PR or changing plan.',
	);
});

test('a space reports to a sous-chef that is not Claude with space_message', async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(
			testConfig({
				sous_chef: {enabled: true, agent_profile: 'neon'},
				agent_profiles: {neon: {command: 'agy'}},
			}),
		),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	expect(await deps.reportToSousChef('STA-1')).toBe(
		'Update `sous-chef` with `space_message` when blocked, done, opening a PR or changing plan.',
	);
});

test("a message goes on a Codex space's queue, and is typed to a Codex partner, whose recorded thread may not be the one it shows", async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(
			testConfig({
				agent_profile: 'codex',
				agent_profiles: {codex: {command: 'codex'}},
				agents: {bot: {description: 'A partner'}},
			}),
		),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	const {started} = systemProcesses.processes().get(process.pid)!;
	for (const key of ['STA-1', 'bot'])
		recordAgentSessions(stateDbPath(state.stateDir), state.repo, key, {
			codex: {sessionId: `thread-${key}`, pid: process.pid, started},
		});

	expect(await deps.messageChannel?.('STA-1', 'main')).toMatchObject({
		name: 'codex-queue',
	});
	expect(await deps.messageChannel?.('bot', 'main')).toBeNull();
});

test('OpenCode main and a held partner are typed into, and their prompts read from the screen, while a launched partner is on OpenCode', async () => {
	const nothingShown = {permission: null, question: null};
	const reach = async (
		agents: PappardelleConfig['agents'],
		held?: LaunchedAgentProfile,
	) => {
		const state = await testState({spaces: ['STA-1']});
		if (held) {
			await state.daos.spaceState.write('gone', {agentProfile: held});
			await state.daos.spaceParents.record({
				key: 'STA-1',
				parent: 'gone',
				kind: 'partner',
			});
		}

		const deps = await defaultSuperviseDeps(
			async raw => raw,
			'tmux',
			state.daos,
			fixedConfig(
				testConfig({
					agent_profile: 'oc',
					agent_profiles: {
						oc: {command: 'opencode'},
						claude: {command: 'claude'},
					},
					agents,
				}),
			),
			testCheckout(state.repo),
			NO_TRACKER,
			await readSettings(process.env),
		);
		return {
			deps,
			channel: async (key: string) =>
				(await deps.messageChannel(key, 'STA-2'))?.name ?? 'typed',
		};
	};

	const attach = {socket: 'bots', session: 'bot'};
	for (const agents of [
		undefined,
		{bot: {agent_profile: 'claude'}},
		{bot: {attach}},
	]) {
		const {channel} = await reach(agents);
		expect(await channel('main')).toBe('opencode-api');
	}

	const partner = await reach({bot: {}});
	expect(await partner.channel('main')).toBe('typed');
	expect(await partner.channel('STA-1')).toBe('opencode-api');
	const prompts = await partner.deps.prompts('main');
	expect(await prompts.read(nothingShown)).toEqual({
		kind: 'unavailable',
		reason:
			"OpenCode's service can't tell its session from another agent's in the same directory",
	});
	const own = await partner.deps.prompts('bot');
	expect(await own.read(nothingShown)).toMatchObject({
		kind: 'unavailable',
		reason: expect.stringContaining('a server of its own'),
	});

	const held = await reach(undefined, {name: 'oc', isClaude: false});
	expect(await held.channel('main')).toBe('typed');
	expect(await held.channel('gone')).toBe('typed');
	const claude = await reach(undefined, {name: 'claude', isClaude: true});
	expect(await claude.channel('main')).toBe('opencode-api');
});

test('a supervised wait ends early when a hook status or a native status changes', async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	const waited = async (ms: number, change?: () => Promise<void> | void) => {
		const started = performance.now();
		const waiting = deps.waitForStatusChange(ms);
		await delay(50);
		await change?.();
		await waiting;
		return performance.now() - started;
	};

	// Before any write: macOS can report a write after a later wait began.
	expect((await waited(200)) >= 190).toBe(true);
	expect(
		(await waited(3000, async () =>
			writeClaudeStatus(state, {
				sessionId: 'session',
				workspaceName: 'repo-STA-1',
				status: 'waiting_for_approval',
				lastUpdate: Date.now(),
			}),
		)) < 2000,
	).toBe(true);
	expect(
		(await waited(3000, async () => {
			await publishSnapshot(
				state,
				snapshotOf(
					{
						repo: 'repo',
						key: 'STA-1',
						pane: parseStatusPane('%1\t12\t0\t1\t12.owner', 'test-status')!,
					},
					[{state: 'working', id: ''}],
				),
			);
		})) < 2000,
	).toBe(true);
});

test("a wait under herdr wakes on the agent's own report, not the next screen poll", async () => {
	const state = await testState();
	const fake = await terminalCore();
	setTestEnv('HC_SOCKET', fake.socket);
	const out: string[] = [];
	const deps = {
		...(await defaultSuperviseDeps(
			async raw => raw,
			'herdr',
			state.daos,
			fixedConfig(),
			testCheckout(state.repo),
			NO_TRACKER,
			await readSettings(process.env),
		)),
		out(text: string) {
			out.push(text);
		},
		err(text: string) {
			out.push(text);
		},
	};
	const space = {repo: deps.repo(), key: 'STA-1'};
	await deps.runtime.ensureAgent(space, {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {
				command: 'codex',
				reportExit: false,
				cwd: tempDir('wait-'),
				env: {},
			},
		}),
	});

	const started = performance.now();
	let ended = Number.POSITIVE_INFINITY;
	const waiting = runSuperviseCommand(
		['wait', 'STA-1', '--until', 'blocked', '--timeout', '30'],
		deps,
	).then(() => {
		ended = performance.now();
	});
	await until(() => fake.methods.includes('events.subscribe'));
	fake.report(fake.terminals[0]!.address, {
		state: 'blocked',
		kind: 'permission',
		app: 'codex',
	});
	await until(() => ended < Number.POSITIVE_INFINITY, {timeoutMs: 1500});
	await waiting;
	expect(ended - started).toBeLessThan(1500);
	expect(out.join('\n')).toContain('STA-1: permission');
});

test('sanitizedSideEnv strips PAPPARDELLE_*, TMUX*, and REX_* while preserving unrelated env', () => {
	expect(
		sanitizedSideEnv({
			HOME: '/home/qa',
			PATH: '/usr/bin:/bin',
			PAPPARDELLE_SPACE: 'STA-1',
			PAPPARDELLE_REPO: 'repo',
			TMUX: '/tmp/tmux-1000/default,1,0',
			TMUX_PANE: '%1',
			REX_SERVER: 'unix:///tmp/rex.sock',
			REX_SESSION: 'ses_123',
			REX_BLOCK: 'blk_456',
			CUSTOM_VAR: 'keep',
		}),
	).toStrictEqual({
		HOME: '/home/qa',
		PATH: '/usr/bin:/bin',
		CUSTOM_VAR: 'keep',
	});
});

test('readAgyQuota strips PAPPARDELLE_*, TMUX*, and REX_*, expands ~/, forwards env/unset/model, and handles errors', async () => {
	const now = () => new Date('2026-11-24T08:00:00Z');
	const baseEnv: NodeJS.ProcessEnv = {
		HOME: '/home/qa',
		PATH: '/bin',
		PAPPARDELLE_SPACE: 'STA-1',
		PAPPARDELLE_REPO: 'repo',
		TMUX: '/tmp/tmux-1000/default,1,0',
		TMUX_PANE: '%1',
		TMUX_TMPDIR: '/tmp',
		REX_SERVER: 'unix:///tmp/rex.sock',
		REX_SESSION: 'ses_1',
		REX_BLOCK: 'blk_1',
		DROP_ME: '1',
	};
	const calls: Array<{
		command: string;
		args: readonly string[];
		env: NodeJS.ProcessEnv;
	}> = [];
	let result: {kind: 'ok'; output: string} | {kind: 'error'} = {
		kind: 'ok',
		output: [
			'Gemini Models\tFive Hour Limit Remaining\t56%\t2026-11-24T09:10:11Z',
			'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-11-24T09:10:11Z',
		].join('\n'),
	};
	const run = async (
		command: string,
		args: readonly string[],
		opts: {env: NodeJS.ProcessEnv},
	) => {
		calls.push({command, args, env: opts.env});
		return result;
	};

	const gemini = await readAgyQuota('~/bin/agy', {
		baseEnv,
		env: {FOO: 'bar'},
		unset: ['DROP_ME'],
		model: 'gemini-4-hydrogen-medium',
		now,
		run,
	});
	expect(gemini).toStrictEqual({kind: 'available'});
	expect(calls[0]).toStrictEqual({
		command: '/home/qa/bin/agy',
		args: ['-p', '/quota'],
		env: {HOME: '/home/qa', PATH: '/bin', FOO: 'bar'},
	});

	const claude = await readAgyQuota('~/bin/agy', {
		baseEnv,
		model: 'claude-sonnet-4-6',
		now,
		run,
	});
	expect(claude).toStrictEqual({
		kind: 'limited',
		limit: {
			resetText: '2026-11-24T09:10:11Z',
			resetAt: new Date('2026-11-24T09:10:11Z'),
			passed: false,
		},
	});

	result = {kind: 'error'};
	expect(await readAgyQuota('~/bin/agy', {baseEnv, now, run})).toStrictEqual({
		kind: 'error',
	});
});

test('a timer started under herdr reaches the same backend and core', async () => {
	const socket = path.join(tempDir('timer-core-'), 'core.sock');
	const backend = createBackend('herdr', {
		settings: await readSettings({HC_SOCKET: socket, HC_SESSION: 'ppt'}),
		checkout: {repoName: 'repo'},
		spaces: spacesNamedBy({
			get: () => unreachable('no space is read'),
			list: () => unreachable('no space is read'),
		}),
		tmux: {
			inner: () => unreachable('herdr runs no tmux'),
			outer: () => unreachable('herdr runs no tmux'),
			status: readStatus(),
		},
		connectCore: address => connection(address.socket),
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});

	const env = timerEnv(backend, {PATH: '/bin', HC_SOCKET: '/elsewhere.sock'});

	expect(env).toMatchObject({
		PATH: '/bin',
		PAPPARDELLE_BACKEND: 'herdr',
		HC_SOCKET: socket,
		HC_SESSION: 'ppt',
	});
});

test('a timer started under tmux reaches the tmux servers this process reaches', async () => {
	const backend = createBackend('tmux', {
		settings: await readSettings({TMUX_TMPDIR: '/run/tmux-dir'}),
		checkout: {repoName: 'repo'},
		spaces: spacesNamedBy(
			{
				get: () => unreachable('no space is read'),
				list: () => unreachable('no space is read'),
			},
			'inner-test',
		),
		tmux: {
			inner: () => unreachable('no tmux runs'),
			outer: () => unreachable('no tmux runs'),
			status: readStatus(),
		},
		connectCore: () => unreachable('tmux runs no core'),
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});

	expect(
		timerEnv(backend, {
			PATH: '/bin',
			TMUX_TMPDIR: '/elsewhere',
			PAPPARDELLE_TMUX_SOCKET: 'other',
		}),
	).toMatchObject({
		PATH: '/bin',
		PAPPARDELLE_BACKEND: 'tmux',
		TMUX_TMPDIR: '/run/tmux-dir',
		PAPPARDELLE_TMUX_SOCKET: 'inner-test',
	});
});

test('defaultSuperviseDeps refuses concurrent answers on one space and allows different spaces', async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	let entered!: () => void;
	let release!: () => void;
	const inside = new Promise<void>(resolve => {
		entered = resolve;
	});
	const done = new Promise<void>(resolve => {
		release = resolve;
	});

	const first = deps.withAnswerLock('STA-1', async () => {
		entered();
		await done;
		return 'ok';
	});
	await inside;

	expect(await deps.withAnswerLock('STA-1', async () => 'second')).toBe('busy');
	expect(await deps.withAnswerLock('STA-2', async () => 'other')).toBe('other');

	release();
	expect(await first).toBe('ok');
	expect(await deps.withAnswerLock('STA-1', async () => 'after')).toBe('after');
});
