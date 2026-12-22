import {test, expect} from 'bun:test';
import {
	type CloseCommandDeps,
	runCloseCommand,
	runCloseTeardown,
} from './close-command.ts';
import type {TrackerIssue} from './providers/types.ts';
import {readBackendEnv} from './backends.ts';
import {herdrRuntime} from './herdr/runtime.ts';
import {KIND_LABEL, REPO_LABEL, SPACE_LABEL} from './herdr/terminals.ts';
import {readStations} from './space-parents-sqlite.ts';
import {killSpaceSessions, type AsyncTmuxRunner} from './tmux.ts';
import {tmuxRuntime} from './tmux-runtime.ts';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {
	recordIdentities,
	testState,
	testTmuxState,
} from '../test/helpers/state.ts';
import {OUTSIDE_TMUX, readStatus} from '../test/helpers/tmux-status.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {unreachableHerdrRuntime} from '../test/helpers/unreachable-runtime.ts';
import {answering} from '../test/helpers/process-outcome.ts';

const ISSUE: TrackerIssue = {
	identifier: 'STA-1',
	title: 'Fix it',
	state: {name: 'Done', type: 'completed', color: '#fff'},
};

function fakeRegistry(
	open: string[],
	events: string[] = [],
): CloseCommandDeps['registry'] {
	return {
		phase: key =>
			open.includes(key) ? {kind: 'phase', phase: 'open'} : {kind: 'unknown'},
		async settle() {},
		async markClosing(key) {
			events.push(`closing ${key}`);
		},
		async reopen(key) {
			events.push(`reopen ${key}`);
		},
		async remove(key) {
			events.push(`unregister ${key}`);
		},
	};
}

function fakeDeps(overrides: Partial<CloseCommandDeps> = {}) {
	const events: string[] = [];
	const deps: CloseCommandDeps = {
		registry: fakeRegistry(['STA-1', 'STA-2'], events),
		async getIssue() {
			return ISSUE;
		},
		worktreePath: async key => `/wt/${key}`,
		async runHooks(space) {
			events.push(
				`hooks ${space.name} ${space.worktreePath} ${space.trackerIssue?.identifier ?? 'no-issue'}`,
			);
			return {kind: 'ran'};
		},
		async killSpaceSessions(key) {
			events.push(`kill ${key}`);
			return {kind: 'killed'};
		},
		async cleanup(key) {
			events.push(`cleanup ${key}`);
			return true;
		},
		currentSpace: async () => ({kind: 'none'}),
		liveSpaces: async () => ({kind: 'live', keys: new Set()}),
		stations: () => ({
			kind: 'stations',
			stations: {open: new Set(), starting: new Set(), parents: new Map()},
		}),
		mainRepoRoot: '/repo',
		spawnTeardown(key, cwd) {
			events.push(`spawn ${key} ${cwd}`);
		},
		isTTY: false,
		async confirm(question) {
			events.push(`confirm ${question}`);
			return false;
		},
		print(line) {
			events.push(`print ${line}`);
		},
		logError(message) {
			events.push(`log ${message}`);
		},
		...overrides,
	};
	return {deps, events};
}

test('--yes runs hooks, then kills before unregistering', async () => {
	const {deps, events} = fakeDeps();
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(0);
	expect(events).toStrictEqual([
		'print Running pre_workspace_deinit hooks...',
		'hooks STA-1 /wt/STA-1 STA-1',
		'print Ending sessions...',
		'closing STA-1',
		'kill STA-1',
		'unregister STA-1',
		'cleanup STA-1',
	]);
});

test('an unregistered key or main closes nothing', async () => {
	for (const key of ['STA-9', 'main']) {
		const {deps, events} = fakeDeps({
			registry: fakeRegistry(['STA-1', 'main']),
		});
		expect(await runCloseCommand({key, yes: true}, deps)).toBe(1);
		expect(events).toStrictEqual([`print No open space ${key}`]);
	}
});

test('without --yes off a terminal it refuses and closes nothing', async () => {
	const {deps, events} = fakeDeps();
	expect(await runCloseCommand({key: 'STA-1', yes: false}, deps)).toBe(1);
	expect(events).toStrictEqual([
		'print close needs --yes when not run from a terminal',
	]);
});

test('without --yes on a terminal it asks, and a no closes nothing', async () => {
	const {deps, events} = fakeDeps({isTTY: true});
	expect(await runCloseCommand({key: 'STA-1', yes: false}, deps)).toBe(0);
	expect(events).toStrictEqual([
		'confirm Close STA-1? Runs pre_workspace_deinit hooks and ends its agent and companion sessions. [y/N] ',
	]);
});

test('a yes at the prompt closes the space', async () => {
	const {deps, events} = fakeDeps({
		isTTY: true,
		async confirm() {
			return true;
		},
	});
	expect(await runCloseCommand({key: 'STA-1', yes: false}, deps)).toBe(0);
	expect(events.includes('unregister STA-1')).toBe(true);
});

test('a failed hook names the hook and leaves the space open', async () => {
	const {deps, events} = fakeDeps({
		async runHooks() {
			return {kind: 'failed', failedCommand: 'remove worktree'};
		},
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(1);
	expect(events).toStrictEqual([
		'print Running pre_workspace_deinit hooks...',
		'print pre_workspace_deinit hook failed: remove worktree. STA-1 is still open',
	]);
});

test('an invalid config closes the space and says the deinit commands were skipped', async () => {
	const {deps, events} = fakeDeps({
		async runHooks() {
			return {
				kind: 'config-invalid',
				errors: ['agent_profiles.opus.model: must be a string'],
			};
		},
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(0);
	expect(events.includes('unregister STA-1')).toBe(true);
	expect(
		events.includes(
			'print Skipped the deinit commands of STA-1: the config is invalid\nInvalid .pappardelle.yml configuration:\n  - agent_profiles.opus.model: must be a string',
		),
	).toBe(true);
});

test('a failed kill leaves the space registered', async () => {
	const {deps, events} = fakeDeps({
		async killSpaceSessions() {
			return {kind: 'failed', reason: 'tmux refused'};
		},
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(1);
	expect(events.some(event => event.startsWith('unregister'))).toBe(false);
	expect(
		events.includes("print Failed to end STA-1's programs: tmux refused"),
	).toBe(true);
});

test('a close under herdr-core with no core to reach says what failed, naming no tmux', async () => {
	const runtime = unreachableHerdrRuntime();
	const {deps, events} = fakeDeps({
		killSpaceSessions: async key => runtime.kill({repo: 'repo', key}),
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(1);
	const failure = events.find(event => event.startsWith('print Failed'));
	expect(failure).toStartWith("print Failed to end STA-1's programs: ");
	expect(failure).toContain('hc is not installed');
	expect(events.join('\n')).not.toContain('tmux');
});

test('a tracker failure warns and still runs the global hooks', async () => {
	for (const getIssue of [
		async () => null,
		async () => {
			throw new Error('offline');
		},
	]) {
		const {deps, events} = fakeDeps({getIssue});
		expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(0);
		expect(events.slice(0, 3)).toStrictEqual([
			"print Couldn't load STA-1 from the tracker; skipping profile pre_workspace_deinit hooks",
			'print Running pre_workspace_deinit hooks...',
			'hooks STA-1 /wt/STA-1 no-issue',
		]);
		expect(events.includes('unregister STA-1')).toBe(true);
	}
});

test('closing the space this process runs in hands teardown to a detached child', async () => {
	for (const role of ['agent', 'companion', 'split'] as const) {
		const {deps, events} = fakeDeps({
			currentSpace: async () => ({kind: 'space', key: 'STA-1', role}),
		});
		expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(0);
		expect(events).toStrictEqual([
			'print Running pre_workspace_deinit hooks...',
			'hooks STA-1 /wt/STA-1 STA-1',
			'print Ending this session; teardown finishes in the background',
			'spawn STA-1 /repo',
		]);
	}
});

test("another space's session tears down in-process", async () => {
	const {deps, events} = fakeDeps({
		currentSpace: async () => ({kind: 'space', key: 'STA-2', role: 'agent'}),
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(0);
	expect(events.some(event => event.startsWith('spawn'))).toBe(false);
	expect(events.includes('kill STA-1')).toBe(true);
});

test('closing a space from inside its own herdr-core terminal hands teardown to a detached child', async () => {
	const {core, terminals} = await terminalCore([
		{
			name: 'agent-sta-1',
			cwd: '/wt/STA-1',
			state: 'live',
			labels: {
				[SPACE_LABEL]: 'STA-1',
				[KIND_LABEL]: 'agent',
				[REPO_LABEL]: 'repo',
			},
		},
	]);
	const {core: address} = await readBackendEnv({});
	const runtime = herdrRuntime({
		core,
		address,
		terminalId: terminals[0]!.address,
		launch: {backend: 'herdr', mainRepoRoot: () => undefined},
		events: () => core,
	});
	const {deps, events} = fakeDeps({
		currentSpace: async () => runtime.currentSpace('repo'),
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(0);
	expect(events.at(-1)).toBe('spawn STA-1 /repo');
});

test('teardown-only skips the prompt and hooks and logs failures', async () => {
	const {deps, events} = fakeDeps({
		async killSpaceSessions(key) {
			events.push(`kill ${key}`);
			return {kind: 'failed', reason: 'tmux refused'};
		},
	});
	expect(await runCloseTeardown('STA-1', deps)).toBe(1);
	expect(events).toStrictEqual([
		'closing STA-1',
		'kill STA-1',
		'reopen STA-1',
		"log Failed to end STA-1's programs: tmux refused",
	]);

	const ok = fakeDeps();
	expect(await runCloseTeardown('STA-1', ok.deps)).toBe(0);
	expect(ok.events).toStrictEqual([
		'closing STA-1',
		'kill STA-1',
		'unregister STA-1',
		'cleanup STA-1',
	]);
});

test('teardown-only refuses main and keys that are not open', async () => {
	for (const key of ['main', 'STA-9']) {
		const {deps, events} = fakeDeps({
			registry: fakeRegistry(['STA-1', 'main']),
		});
		expect(await runCloseTeardown(key, deps)).toBe(1);
		expect(events).toStrictEqual([`log No open space ${key}`]);
	}
});

test('close waits for simulator cleanup before it returns', async () => {
	for (const close of [
		async (deps: CloseCommandDeps) =>
			runCloseCommand({key: 'STA-1', yes: true}, deps),
		async (deps: CloseCommandDeps) => runCloseTeardown('STA-1', deps),
	]) {
		const {deps, events} = fakeDeps({
			async cleanup(key) {
				await new Promise(resolve => {
					setTimeout(resolve, 20);
				});
				events.push(`cleanup done ${key}`);
				return true;
			},
		});
		expect(await close(deps)).toBe(0);
		expect(events.at(-1)).toBe('cleanup done STA-1');
	}
});

const closes = [
	async (deps: CloseCommandDeps) =>
		runCloseCommand({key: 'STA-1', yes: true}, deps),
	async (deps: CloseCommandDeps) => runCloseTeardown('STA-1', deps),
];

function busyRegistry(
	failing: 'markClosing' | 'remove',
	events: string[],
): CloseCommandDeps['registry'] {
	return {
		...fakeRegistry(['STA-1'], events),
		async [failing]() {
			throw new Error('database is locked');
		},
	};
}

// idow opens it when setup finishes, which would undo the close.
test('a space still being set up is not closed', async () => {
	for (const close of closes) {
		const events: string[] = [];
		const {deps} = fakeDeps({
			registry: {
				...fakeRegistry([], events),
				phase: () => ({kind: 'phase', phase: 'starting'}),
			},
		});
		expect(await close(deps)).toBe(1);
		expect(
			events.some(event => /^(closing|kill|unregister) /.test(event)),
		).toBe(false);
	}
});

// No pid is this high, so the owner reads as dead.
const DEAD_PID = 2_147_483_646;

test('a space whose setup died is closed when its sessions run, and is gone when they do not', async () => {
	for (const running of [true, false]) {
		const state = await testState();
		await recordIdentities(state, ['STA-1']);
		await state.daos.registry.reserveStart('STA-1', DEAD_PID);
		const {deps, events} = fakeDeps({
			registry: state.daos.registry,
			liveSpaces: async () => ({
				kind: 'live',
				keys: new Set(running ? ['STA-1'] : []),
			}),
		});
		expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(
			running ? 0 : 1,
		);
		expect(events.includes('kill STA-1')).toBe(running);
		expect(state.daos.registry.phase('STA-1')).toStrictEqual({kind: 'unknown'});
	}
});

test('a space still being set up by a live idow is not closed', async () => {
	const state = await testState();
	await recordIdentities(state, ['STA-1']);
	await state.daos.registry.reserveStart('STA-1', process.ppid);
	const {deps, events} = fakeDeps({
		registry: state.daos.registry,
		liveSpaces: async () => ({kind: 'live', keys: new Set(['STA-1'])}),
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(1);
	expect(events.includes('kill STA-1')).toBe(false);
});

/** Stores where STA-2 was opened as a child of STA-1, which is open. */
async function parentStores() {
	const state = await testState();
	await recordIdentities(state, ['STA-1', 'STA-2']);
	await state.daos.registry.add('STA-1');
	await state.daos.spaceParents.record({
		key: 'STA-2',
		parent: 'STA-1',
		kind: 'space',
		baseBranch: 'STA-1',
	});
	return {
		registry: state.daos.registry,
		stations: () => readStations(state.daos),
	};
}

test('a parent is not closed while a child is open, and is once the child has closed', async () => {
	const stores = await parentStores();
	await stores.registry.add('STA-2');
	for (const close of closes) {
		const {deps, events} = fakeDeps(stores);
		expect(await close(deps)).toBe(1);
		expect(events.length).toBe(1);
		expect(events[0]!).toMatch(
			/^(print|log) STA-1 still has child spaces: STA-2; close them first$/,
		);
	}

	const child = fakeDeps(stores);
	expect(await runCloseCommand({key: 'STA-2', yes: true}, child.deps)).toBe(0);
	const parent = fakeDeps(stores);
	expect(await runCloseCommand({key: 'STA-1', yes: true}, parent.deps)).toBe(0);
	expect(stores.registry.phase('STA-1')).toStrictEqual({kind: 'unknown'});
});

// idow opens the child when its setup finishes, under a parent that would be gone.
test('a parent is not closed while a child is still being set up', async () => {
	const stores = await parentStores();
	await stores.registry.reserveStart('STA-2', process.ppid);
	const {deps, events} = fakeDeps({
		...stores,
		liveSpaces: async () => ({kind: 'live', keys: new Set(['STA-2'])}),
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, deps)).toBe(1);
	expect(events).toStrictEqual([
		'print STA-1 still has child spaces: STA-2; close them first',
	]);
});

test('a parent is not closed when a child opened while the confirm waited', async () => {
	const stores = await parentStores();
	const {deps, events} = fakeDeps({
		...stores,
		isTTY: true,
		async confirm() {
			await stores.registry.reserveStart('STA-2', process.ppid);
			return true;
		},
	});
	expect(await runCloseCommand({key: 'STA-1', yes: false}, deps)).toBe(1);
	expect(events).toStrictEqual([
		'print STA-1 still has child spaces: STA-2; close them first',
	]);
});

test('a close that the registry cannot record ends no sessions and says why', async () => {
	for (const close of closes) {
		const {deps, events} = fakeDeps();
		deps.registry = busyRegistry('markClosing', events);
		expect(await close(deps)).toBe(1);
		expect(events.some(event => event.startsWith('kill'))).toBe(false);
		expect(events.at(-1)!).toMatch(
			/^(print|log) Could not start closing STA-1: database is locked\. Its sessions were not ended and it is still open$/,
		);
	}
});

test('a space the registry cannot remove is reported as closed but still registered', async () => {
	for (const close of closes) {
		const {deps, events} = fakeDeps();
		deps.registry = busyRegistry('remove', events);
		expect(await close(deps)).toBe(1);
		expect(events.includes('kill STA-1')).toBe(true);
		expect(events.at(-1)!).toMatch(
			/^(print|log) Ended the sessions of STA-1, but could not remove it from the registry: database is locked\. Run close again to finish$/,
		);
	}
});

// tmux.ts reads one set of stores for the whole process.
test('close kills the sessions stored for the space, and knows its own session by them', async () => {
	const state = await testTmuxState();
	await state.daos.spaceIdentities.record({
		repo: state.repo,
		key: 'STA-1',
		worktreePath: '/wt/STA-1',
		tmux: {
			socket: 'pappardelle_inner',
			agentSession: 'agent-hand-named',
			companionSession: 'companion-hand-named',
		},
	});
	const killed: string[] = [];
	const run: AsyncTmuxRunner = answering(async args => {
		if (args.includes('kill-session')) killed.push(args.at(-1)!);
		return '';
	});

	const {deps} = fakeDeps({
		killSpaceSessions: async key => killSpaceSessions(key, {run}),
	});
	expect(await runCloseTeardown('STA-1', deps)).toBe(0);
	expect(killed).toStrictEqual([
		'=companion-hand-named:',
		'=agent-hand-named:',
		'=claude-hand-named:',
	]);

	const runtime = tmuxRuntime({
		identities: state.daos.spaceIdentities,
		runners: {
			inner: args =>
				args[0] === 'display-message'
					? {status: 0, stdout: 'agent-hand-named\n'}
					: {status: 1, stdout: ''},
			outer: () => unreachable('close reads only the inner server'),
		},
		place: {...OUTSIDE_TMUX, pane: '%9', onInner: true},
		status: readStatus(),
	});
	const inside = fakeDeps({
		currentSpace: async () => runtime.currentSpace('repo'),
	});
	expect(await runCloseCommand({key: 'STA-1', yes: true}, inside.deps)).toBe(0);
	expect(inside.events.includes('spawn STA-1 /repo')).toBe(true);
});

// tmux.ts reads one set of stores for the whole process.
test('a space with no stored names closes with no sessions to end', async () => {
	await testTmuxState();
	const calls: string[][] = [];
	const run: AsyncTmuxRunner = answering(async args => {
		calls.push(args);
		return '';
	});

	const {deps, events} = fakeDeps({
		killSpaceSessions: async key => killSpaceSessions(key, {run}),
	});
	expect(await runCloseTeardown('STA-1', deps)).toBe(0);
	expect(calls).toStrictEqual([]);
	expect(events.includes('unregister STA-1')).toBe(true);
});

test('a partner agent is never closed, whatever the registry holds', async () => {
	const {deps, events} = fakeDeps({
		registry: fakeRegistry(['STA-1', 'trotbot']),
		isPartnerAgent: async key => key === 'trotbot',
	});
	expect(await runCloseCommand({key: 'trotbot', yes: true}, deps)).toBe(1);
	expect(events).toStrictEqual([
		'print trotbot is a partner agent, and partner agents are never closed. Remove it from agents: in the config to remove its row',
	]);
});
