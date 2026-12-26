import {readStatus} from '../test/helpers/tmux-status.ts';
import {fixedConfig} from '../test/helpers/memory-config-source.ts';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {mkdirSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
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
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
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
import {newSpaceIdentity} from './space-identity.ts';
import {claudeProjectDir} from './space-state.ts';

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

test("a message goes on a Codex space's queue, and is typed to a Codex partner, held ones too, whose recorded thread may not be the one it shows", async () => {
	const state = await testState({spaces: ['STA-1']});
	await state.daos.spaceParents.record({
		key: 'STA-1',
		parent: 'held',
		kind: 'partner',
	});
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
	const {started} = systemProcesses.processes()!.get(process.pid)!;
	for (const key of ['STA-1', 'bot', 'held'])
		recordAgentSessions(stateDbPath(state.stateDir), state.repo, key, {
			codex: {sessionId: `thread-${key}`, pid: process.pid, started},
		});

	expect(await deps.messageChannel?.('STA-1', 'main')).toMatchObject({
		name: 'codex-queue',
	});
	expect(await deps.messageChannel?.('bot', 'main')).toBeNull();
	expect(await deps.messageChannel?.('held', 'main')).toBeNull();
});

test("beside a held OpenCode partner, main and the partner are typed into and read from the screen, not through OpenCode's service", async () => {
	const state = await testState({spaces: ['STA-1']});
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(
			testConfig({
				agent_profile: 'oc',
				agent_profiles: {oc: {command: 'opencode'}},
			}),
		),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	expect(await deps.messageChannel('main', 'STA-1')).toMatchObject({
		name: 'opencode-api',
	});

	await state.daos.spaceState.write('bot', {
		agentProfile: {name: 'oc', isClaude: false},
	});
	await state.daos.spaceParents.record({
		key: 'STA-1',
		parent: 'bot',
		kind: 'partner',
	});
	expect(await deps.messageChannel('main', 'bot')).toBeNull();
	expect(await deps.messageChannel('bot', 'main')).toBeNull();
	expect(await deps.messageChannel('STA-1', 'main')).toMatchObject({
		name: 'opencode-api',
	});
	const prompts = await deps.prompts('main');
	expect(await prompts.read({permission: null, question: null})).toMatchObject({
		kind: 'unavailable',
	});
});

/** An `opencode` whose service runs and lists the sessions in `listing`, with no prompt pending. */
function stubOpencode() {
	const dir = tempDir('stub-opencode-');
	const listing = path.join(dir, 'sessions.json');
	const command = path.join(dir, 'opencode');
	writeFileSync(
		command,
		`#!/bin/sh
case "$*" in
'service status') echo http://127.0.0.1:4096 ;;
'api GET /api/session') cat '${listing}' ;;
*) echo '{"data":[]}' ;;
esac
`,
		{mode: 0o755},
	);
	return {
		command,
		dir,
		list(...sessions: Array<{id: string; directory: string; at: number}>) {
			writeFileSync(
				listing,
				JSON.stringify({
					data: sessions.map(({id, directory, at}) => ({
						id,
						location: {directory},
						time: {updated: at, idle: at, viewed: at},
					})),
				}),
			);
		},
	};
}

test("main's prompts are not looked up in the session a removed OpenCode partner left behind", async () => {
	const state = await testState();
	const fake = await terminalCore();
	setTestEnv('HC_SOCKET', fake.socket);
	const {command, dir, list} = stubOpencode();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'herdr',
		state.daos,
		fixedConfig(
			testConfig({
				agent_profile: 'oc',
				agent_profiles: {oc: {command}},
			}),
		),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	await deps.runtime.ensureAgent(
		{repo: state.repo, key: 'main'},
		{
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {command, reportExit: false, cwd: dir, env: {}},
			}),
		},
	);
	fake.report(fake.terminals[0]!.address, {state: 'idle', app: 'opencode'});
	const ended = fake.terminals[0]!.status_ms!;
	const lookup = async () => {
		const prompts = await deps.prompts('main');
		return prompts.read({permission: null, question: null});
	};

	const main = {id: 'ses_main', directory: dir, at: ended};
	list(main);
	expect(await lookup()).toEqual({kind: 'none'});
	list({id: 'ses_partner', directory: dir, at: ended + 60_000}, main);
	expect(await lookup()).toMatchObject({kind: 'unavailable'});
});

test.each([
	[
		'running in the main checkout',
		(root: string) =>
			`printf '0\\t42\\t1700000000\\topencode\\t%s\\n' '${root}'`,
	],
	["whose tmux can't be read", () => 'exit 1'],
])(
	"prompts of an attach partner %s are not looked up in main's OpenCode session",
	async (_, script) => {
		const state = await testState();
		const checkout = testCheckout(state.repo);
		const {command, dir, list} = stubOpencode();
		const tmux = path.join(dir, 'tmux');
		writeFileSync(
			tmux,
			`#!/bin/sh
${script(checkout.mainRoot)}
`,
			{mode: 0o755},
		);
		const deps = await defaultSuperviseDeps(
			async raw => raw,
			'tmux',
			state.daos,
			fixedConfig(
				testConfig({
					agent_profile: 'oc',
					agent_profiles: {oc: {command}},
					agents: {bot: {attach: {socket: 'bots', session: 'bot', tmux}}},
				}),
			),
			checkout,
			NO_TRACKER,
			await readSettings(process.env),
		);
		list({id: 'ses_main', directory: checkout.mainRoot, at: Date.now()});
		const prompts = await deps.prompts('bot');
		expect(
			await prompts.read({permission: null, question: null}),
		).toMatchObject({
			kind: 'unavailable',
		});
	},
);

test("a held Claude partner's prompt is read from its own transcript, not the newest in the main checkout's folder", async () => {
	const state = await testState({spaces: ['STA-1']});
	await state.daos.spaceParents.record({
		key: 'STA-1',
		parent: 'held',
		kind: 'partner',
	});
	const checkout = testCheckout(state.repo);
	await state.daos.spaceIdentities.record(
		newSpaceIdentity({
			repo: state.repo,
			key: 'held',
			worktreePath: checkout.mainRoot,
			socket: state.innerSocket,
		}),
	);
	const folder = claudeProjectDir(checkout.mainRoot);
	mkdirSync(folder, {recursive: true});
	const now = Date.now();
	for (const [session, writtenAt] of [
		['main-session', now],
		['held-session', now - 60_000],
	] as const) {
		const file = path.join(folder, `${session}.jsonl`);
		writeFileSync(
			file,
			JSON.stringify({
				timestamp: new Date(writtenAt).toISOString(),
				message: {
					content: [
						{
							type: 'tool_use',
							id: session,
							name: 'Bash',
							input: {command: `echo ${session}`},
						},
					],
				},
			}),
		);
		utimesSync(file, writtenAt / 1000, writtenAt / 1000);
		teardown(() => {
			rmSync(file, {force: true});
		});
	}

	await writeClaudeStatus(state, {
		sessionId: 'held-session',
		workspaceName: 'repo-held',
		status: 'waiting_for_approval',
		lastUpdate: now,
		cwd: checkout.mainRoot,
	});
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(testConfig({})),
		checkout,
		NO_TRACKER,
		await readSettings(process.env),
	);
	const prompts = await deps.prompts('held');
	expect(await prompts.read({permission: null, question: null})).toMatchObject({
		kind: 'prompt',
		prompt: {action: {command: 'echo held-session'}},
	});
});

test("a configured OpenCode partner's prompts are read from the screen, since it has a server of its own", async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'tmux',
		state.daos,
		fixedConfig(
			testConfig({
				agent_profile: 'oc',
				agent_profiles: {oc: {command: 'opencode'}},
				agents: {bot: {}},
			}),
		),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	const prompts = await deps.prompts('bot');
	expect(await prompts.read({permission: null, question: null})).toMatchObject({
		kind: 'unavailable',
		reason: expect.stringContaining('a server of its own'),
	});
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
	await until(() => fake.subscriberCount() === 0, {
		what: 'the ended command to close its watch',
	});
});

test('the waits of a command share one watch, which keeps a change made between two of them', async () => {
	const state = await testState();
	const fake = await terminalCore();
	setTestEnv('HC_SOCKET', fake.socket);
	const deps = await defaultSuperviseDeps(
		async raw => raw,
		'herdr',
		state.daos,
		fixedConfig(),
		testCheckout(state.repo),
		NO_TRACKER,
		await readSettings(process.env),
	);
	teardown(deps.stopStatusWatch);
	await deps.runtime.ensureAgent(
		{repo: deps.repo(), key: 'STA-1'},
		{
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: 'codex',
					reportExit: false,
					cwd: tempDir('waits-'),
					env: {},
				},
			}),
		},
	);

	for (let wait = 0; wait < 3; wait++) await deps.waitForStatusChange(50);
	await until(() => fake.subscriberCount() > 0, {what: 'the watch to start'});
	expect(fake.methods.filter(name => name === 'events.subscribe')).toHaveLength(
		1,
	);

	fake.report(fake.terminals[0]!.address, {state: 'working', app: 'codex'});
	await delay(50);
	const started = performance.now();
	await deps.waitForStatusChange(3000);
	expect(performance.now() - started).toBeLessThan(1500);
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

test('readAgyQuota strips PAPPARDELLE_*, TMUX*, and REX_*, forwards env/unset/model, and handles errors', async () => {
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

	const gemini = await readAgyQuota('/home/qa/bin/agy', {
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

	const claude = await readAgyQuota('/home/qa/bin/agy', {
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
	expect(
		await readAgyQuota('/home/qa/bin/agy', {baseEnv, now, run}),
	).toStrictEqual({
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
