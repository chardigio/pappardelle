import {readStatus} from '../test/helpers/tmux-status.ts';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {connection, terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {publishSnapshot, snapshotOf} from '../test/helpers/program-status.ts';
import {
	recordIdentities,
	testState,
	testTmuxState,
	writeClaudeStatus,
} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {createBackend, readBackendEnv} from './backends.ts';
import {parseStatusPane} from './program-status-monitor.ts';
import type {QuestionRelay} from './question-relays.ts';
import {worktreePathFor} from './space-identity.ts';
import {claudeProjectDir} from './space-state.ts';
import {runSuperviseCommand} from './supervise-command.ts';
import {
	defaultSuperviseDeps,
	readAgyQuota,
	timerEnv,
} from './supervise-runtime.ts';
import {sanitizedSideEnv} from './side-command.ts';

test('a supervised wait ends early when a hook status or a native status changes', async () => {
	const state = await testState();
	const deps = await defaultSuperviseDeps(async raw => raw, 'tmux', state.daos);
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
		...(await defaultSuperviseDeps(async raw => raw, 'herdr', state.daos)),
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
		env: await readBackendEnv({HC_SOCKET: socket, HC_SESSION: 'ppt'}),
		identities: {
			get: () => unreachable('no space is read'),
			list: () => unreachable('no space is read'),
		},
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
		env: await readBackendEnv({
			TMUX_TMPDIR: '/run/tmux-dir',
			PAPPARDELLE_TMUX_SOCKET: 'inner-test',
		}),
		identities: {
			get: () => unreachable('no space is read'),
			list: () => unreachable('no space is read'),
		},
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
	const deps = await defaultSuperviseDeps(async raw => raw, 'tmux', state.daos);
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

test("a relay's answer is the one the chef gave in the space's Claude transcript", async () => {
	const state = await testTmuxState();
	const home = tempDir('papp-relay-home-');
	await recordIdentities(state, ['STA-1'], home);
	await state.daos.spaceState.write('STA-1', {
		agentProfile: {name: 'claude', isClaude: true},
	});
	const worktree = worktreePathFor(home, state.repo, 'STA-1');
	fs.mkdirSync(worktree, {recursive: true});
	const project = claudeProjectDir(worktree);
	teardown(() => {
		fs.rmSync(project, {recursive: true, force: true});
	});
	fs.mkdirSync(project, {recursive: true});
	const transcript = path.join(project, 'session.jsonl');
	fs.writeFileSync(
		transcript,
		`${JSON.stringify({
			timestamp: '2026-12-02T12:06:00.000Z',
			toolUseResult: {answers: {'Which toppings do you want?': 'Cheese'}},
		})}\n`,
	);
	const relay: QuestionRelay = {
		key: 'STA-1',
		group: 'group',
		header: '1',
		relayer: 'main',
		fingerprint: 'fingerprint',
		question: 'Which toppings do you want?',
		state: {kind: 'resolved', outcome: 'closed', told: false},
		createdAt: '2026-12-02T12:00:00.000Z',
		dialogEndedAt: null,
	};
	const deps = await defaultSuperviseDeps(async raw => raw, 'tmux', state.daos);

	expect(await deps.relayAnswer(relay)).toBe('Cheese');
	fs.writeFileSync(transcript, '');
	expect(await deps.relayAnswer(relay)).toBe(null);
});
