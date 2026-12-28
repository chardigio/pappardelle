// The runtime contract against a tmux server of the test's own, on a socket
// under the run's tmpdir.
import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {expect, test} from 'bun:test';
import path from 'node:path';
import {companionPanesContract} from '../test/helpers/companion-panes-contract.ts';
import {NOT_FOUND} from '../test/helpers/process-outcome.ts';
import {stopProcessesNaming} from '../test/helpers/processes.ts';
import {runtimeContract} from '../test/helpers/runtime-contract.ts';
import {
	recordIdentities,
	testState,
	testTmuxState,
	TEST_REPO,
	spacesNamedBy,
} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {tmuxTest} from '../test/helpers/tmux-test.ts';
import {REAL_TMUX_TIMEOUT_MS, untilValue} from '../test/helpers/wait.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {submitPrompt} from './agent-send.ts';
import type {SpaceRef, StartPolicy} from './backend-port.ts';
import {createBackend, readSettings, type BackendDeps} from './backends.ts';
import {runStatusTmux} from './program-status-monitor.ts';
import {
	defaultOuterTmuxRunner,
	innerTmuxRunner,
	type AsyncTmuxRunner,
} from './tmux.ts';
import {reportedAgents, tmuxRuntime} from './tmux-runtime.ts';
import {tmuxResult, tmuxStdout} from './tmux-result.ts';

/** tmux as it fails when it is not installed. */
const missingTmux: AsyncTmuxRunner = async () => tmuxResult(NOT_FOUND);

/** A tmux server of the test's own, and the space `key` named on it. */
async function serverWithSpace(key: string) {
	const root = tempDir('tmux-runtime-');
	const socket = path.join(root, 's');
	const state = await testTmuxState({repo: TEST_REPO, innerSocket: socket});
	// The panes' monitors write to the state and start a status daemon of
	// their own when the state's goes, so they end first. kill-server returns
	// before they have.
	teardown(async () => {
		spawnSync('tmux', ['-S', socket, 'kill-server']);
		await stopProcessesNaming(state.stateDir);
	});
	const space = {repo: state.repo, key};
	await recordIdentities(state, [key]);
	return {root, socket, state, inner: innerTmuxRunner(socket), space};
}

async function tmuxHarness() {
	const {root, socket, state, inner, space} = await serverWithSpace('RT-1');
	const deps = async (
		tmux: Omit<BackendDeps['tmux'], 'status'>,
		env: NodeJS.ProcessEnv = {},
	): Promise<BackendDeps> => ({
		settings: await readSettings({PAPPARDELLE_TMUX_SOCKET: socket, ...env}),
		checkout: {repoName: state.repo},
		spaces: state.spaces,
		tmux: {
			...tmux,
			status: {
				snapshots: {
					read: async () => null,
					monitor: () => unreachable('only the rail monitors panes'),
					monitored: () => unreachable('only the rail monitors panes'),
					watch: () => unreachable('no report is watched'),
				},
				monitors: 'read',
				run: runStatusTmux,
			},
		},
		connectCore: () => unreachable('tmux reaches no core'),
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd: root, env: {}},
		}),
	};
	return {
		runtime: createBackend(
			'tmux',
			await deps({
				inner,
				outer: defaultOuterTmuxRunner,
			}),
		).runtime,
		down: createBackend(
			'tmux',
			await deps({
				inner: () => tmuxResult(NOT_FOUND),
				outer: () => tmuxResult(NOT_FOUND),
				run: missingTmux,
			}),
		).runtime,
		space,
		start,
		cwd: root,
		async inside(inSpace: SpaceRef) {
			const lookup = state.daos.spaceIdentities.get(inSpace.key);
			if (lookup.kind !== 'identity') throw new Error('no stored names');
			const read = [
				'display-message',
				'-p',
				'-t',
				`=${lookup.identity.tmux.agentSession}:`,
				'#{pane_id}',
			];
			const pane = tmuxStdout(read, inner(read)).trim();
			return createBackend(
				'tmux',
				await deps(
					{inner, outer: defaultOuterTmuxRunner},
					{TMUX: `${socket},1,0`, TMUX_PANE: pane},
				),
			).runtime;
		},
	};
}

runtimeContract('tmux', tmuxHarness, tmuxTest);

companionPanesContract(
	'tmux',
	async () => {
		// A split's shell must not read the user's own rc files.
		setTestEnv('SHELL', '/bin/sh');
		return {
			...(await tmuxHarness()),
			replaces: false,
			timeoutMs: REAL_TMUX_TIMEOUT_MS,
		};
	},
	tmuxTest,
);

/** The runtime as the rail has it: it monitors the agents of `server`. */
function railOn({
	state,
	inner,
}: Pick<Awaited<ReturnType<typeof serverWithSpace>>, 'state' | 'inner'>) {
	return tmuxRuntime({
		spaces: state.spaces,
		runners: {inner, outer: defaultOuterTmuxRunner},
		place: OUTSIDE_TMUX,
		status: {
			snapshots: state.daos.programStatus,
			monitors: 'start',
			run: runStatusTmux,
		},
	});
}

tmuxTest(
	'the rail sends nothing to the shell of an agent that ended since its last refresh',
	async () => {
		const {root, state, inner, space} = await serverWithSpace('RT-3');
		const rail = railOn({state, inner});

		// As Codex does, the agent draws on the alternate screen, so nothing of
		// it is left above the shell prompt once it ends.
		const quit = path.join(root, 'quit');
		spawnSync('mkfifo', [quit]);
		const command = [
			String.raw`printf '\033[?1049h\033]7501;state=idle:app=codex\007'`,
			`cat '${quit}'`,
			String.raw`printf '\033[?1049l\033]133;A\007'`,
			'exec sh',
		].join('; ');
		await rail.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {command, reportExit: false, cwd: root, env: {}},
			}),
		});
		const foreground = ['list-panes', '-a', '-F', '#{pane_current_command}'];
		// Before the rail looks: it would keep a listing that names the shell.
		await untilValue(
			() => tmuxStdout(foreground, inner(foreground)).trim(),
			command => command === 'cat',
			{
				what: 'the agent to run',
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
				intervalMs: 50,
			},
		);
		const facts = async () => {
			const lookup = await rail.agentFacts(space);
			return lookup.kind === 'agent' ? lookup.facts : null;
		};
		const running = await untilValue(
			facts,
			seen => seen?.reported?.info.status === 'idle',
			{
				what: 'the agent to report itself idle',
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
			},
		);
		expect(running?.currentCommand).toBe('cat');

		writeFileSync(quit, '');
		const ended = await untilValue(
			facts,
			seen => seen?.reported?.atShell === true,
			{what: "the agent's exit mark", timeoutMs: REAL_TMUX_TIMEOUT_MS},
		);
		// As `restart --hard` from another repo reads it.
		const listed = await reportedAgents({
			identities: state.daos.spaceIdentities,
			snapshots: state.daos.programStatus,
			run: runStatusTmux,
			innerSocket: state.innerSocket,
		});
		expect(listed.kind === 'agents' && listed.facts.get(space.key)).toEqual(
			ended!,
		);
		expect(
			await submitPrompt(rail, space, 'hello', {
				lock: {dir: path.join(root, 'locks')},
			}),
		).toBe('exited');
	},
	REAL_TMUX_TIMEOUT_MS * 2,
);

tmuxTest(
	'an agent started again from its shell is seen to end again',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const {root, state, inner, space} = await serverWithSpace('RT-4');
		const rail = railOn({state, inner});
		const quit = path.join(root, 'quit');
		spawnSync('mkfifo', [quit]);
		const agent = path.join(root, 'agent');
		writeFileSync(
			agent,
			String.raw`#!/bin/sh
printf '\033]7501;state=idle:app=codex\007'
exec cat '${quit}'
`,
			{mode: 0o755},
		);
		const facts = async () => {
			const lookup = await rail.agentFacts(space);
			return lookup.kind === 'agent' ? lookup.facts : null;
		};
		const running = async () =>
			untilValue(facts, seen => seen?.reported?.info.status === 'idle', {
				what: 'the agent to report itself idle',
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
				intervalMs: 50,
			});
		const end = async () => {
			writeFileSync(quit, '');
			await untilValue(facts, seen => seen?.reported?.atShell === true, {
				what: 'the agent to be seen to end',
				timeoutMs: REAL_TMUX_TIMEOUT_MS,
				intervalMs: 50,
			});
		};

		await rail.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {command: agent, reportExit: true, cwd: root, env: {}},
			}),
		});
		await running();
		await end();
		for (const _time of ['second', 'third']) {
			await rail.submitText(space, agent);
			const again = await running();
			expect(again?.reported?.atShell).toBe(false);
			await end();
			expect(
				await submitPrompt(rail, space, 'hello', {
					lock: {dir: path.join(root, 'locks')},
				}),
			).toBe('exited');
		}
	},
	REAL_TMUX_TIMEOUT_MS * 3,
);

test("inside a space's agent, companion or still-unrenamed claude session, the current space is that space", async () => {
	const state = await testState({repo: TEST_REPO});
	await recordIdentities(state, ['RT-2']);
	const lookup = state.daos.spaceIdentities.get('RT-2');
	if (lookup.kind !== 'identity') throw new Error('no stored names');
	const {agentSession, companionSession} = lookup.identity.tmux;
	const inSession = (session: string) =>
		tmuxRuntime({
			spaces: spacesNamedBy(state.daos.spaceIdentities),
			runners: {
				inner: args =>
					args[0] === 'display-message' && args[3] === '%7'
						? {status: 0, stdout: `${session}\n`}
						: {status: 1, stdout: ''},
				outer: () => unreachable('only the inner server is asked'),
			},
			place: {...OUTSIDE_TMUX, pane: '%7', onInner: true},
			status: readStatus(),
		}).currentSpace(TEST_REPO);

	expect(await inSession(agentSession)).toEqual({
		kind: 'space',
		key: 'RT-2',
		role: 'agent',
	});
	expect(await inSession(agentSession.replace(/^agent-/, 'claude-'))).toEqual({
		kind: 'space',
		key: 'RT-2',
		role: 'agent',
	});
	expect(await inSession(companionSession)).toEqual({
		kind: 'space',
		key: 'RT-2',
		role: 'companion',
	});
	expect(await inSession('pappardelle-elsewhere')).toEqual({kind: 'none'});
});
