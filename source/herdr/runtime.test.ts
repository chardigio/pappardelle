// The runtime contract against a fake core, and against a real isolated core
// when the run found a real `hc`.
import {readStatus} from '../../test/helpers/tmux-status.ts';
import {spacesNamedBy} from '../../test/helpers/state.ts';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {expect, test} from 'bun:test';
import {
	connection,
	terminalCore,
} from '../../test/helpers/fake-terminal-core.ts';
import {startIsolatedCore} from '../../test/helpers/isolated-hc.ts';
import {companionPanesContract} from '../../test/helpers/companion-panes-contract.ts';
import {runtimeContract} from '../../test/helpers/runtime-contract.ts';
import {setTestEnv, teardown} from '../../test/helpers/teardown.ts';
import {unreachableHerdrRuntime} from '../../test/helpers/unreachable-runtime.ts';
import {until} from '../../test/helpers/wait.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_HC} from '../../test/helpers/test-run-env.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import type {SpaceRef, StartPolicy} from '../backend-port.ts';
import {createBackend, readSettings} from '../backends.ts';
import type {ProgramStatusInfo} from '../program-status.ts';
import {WorkspaceStatuses} from '../workspace-status.ts';
import {watchAgentReports} from './report-watch.ts';
import {HC_INSTALL_HINT} from './cli.ts';
import type {CoreEvents} from './client.ts';
import {findTerminalsByLabels, KIND_LABEL, SPACE_LABEL} from './terminals.ts';

async function herdrRuntimeOn(core: CoreEvents, terminalId?: string) {
	return createBackend('herdr', {
		settings: await readSettings(
			terminalId ? {HC_TERMINAL_ID: terminalId} : {},
		),
		checkout: {repoName: 'repo'},
		spaces: spacesNamedBy({
			get: () => unreachable('herdr names terminals by key'),
			list: () => unreachable('herdr names terminals by key'),
		}),
		tmux: {
			inner: () => unreachable('herdr runs no tmux'),
			outer: () => unreachable('herdr runs no tmux'),
			status: readStatus(),
		},
		connectCore: () => core,
		tuiMarker: {read: () => unreachable('no rail is entered')},
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	}).runtime;
}

async function harness(core: CoreEvents) {
	const cwd = tempDir('hrt-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd, env: {}},
		}),
	};
	return {
		runtime: await herdrRuntimeOn(core),
		// Nothing listens there, and starting a core there does nothing.
		down: await herdrRuntimeOn(
			connection(path.join(tempDir('hcdown-'), 'c.sock')),
		),
		space: {repo: 'r', key: 'K-1'},
		start,
		cwd,
		async inside(space: SpaceRef) {
			const agents = await findTerminalsByLabels(
				{[SPACE_LABEL]: space.key, [KIND_LABEL]: 'agent'},
				{},
				core,
			);
			if (!agents.ok || !agents.value[0]) throw new Error('no agent');
			return herdrRuntimeOn(core, agents.value[0].address);
		},
	};
}

runtimeContract('herdr-core (fake)', async () => {
	const {core} = await terminalCore();
	return harness(core);
});

runtimeContract(
	'herdr-core (isolated)',
	async () => {
		const {core} = await startIsolatedCore();
		return harness(core);
	},
	process.env[TEST_REAL_HC] ? test : test.skip,
);

// hc puts a login shell in place of a `keep` terminal's program when its core
// restarts. Text sent there would run as shell commands.
async function agentAfterCoreRestart(
	{core, restart}: {core: CoreEvents; restart: () => void | Promise<void>},
	sent: () => readonly string[],
) {
	const {runtime, space, start} = await harness(core);
	expect(await runtime.ensureAgent(space, start)).toEqual({kind: 'started'});
	await restart();

	expect(await runtime.submitText(space, 'echo hi')).toEqual({
		kind: 'no-session',
	});
	expect(sent()).toEqual([]);
	const live = await runtime.liveSpaces(space.repo);
	expect(live.kind === 'live' && live.keys.has(space.key)).toBe(false);
	const facts = await runtime.agentFacts(space);
	expect(facts.kind === 'agent' && !facts.facts.exited).toBe(false);

	expect(await runtime.ensureAgent(space, start)).toEqual({kind: 'started'});
	const relaunched = await runtime.agentFacts(space);
	expect(relaunched.kind === 'agent' && relaunched.facts.exited).toBe(false);
	expect(await runtime.submitText(space, 'hi')).toEqual({kind: 'sent'});
}

test('after the core restarts, the agent is relaunched and nothing is typed into a shell', async () => {
	const fake = await terminalCore();
	await agentAfterCoreRestart(fake, () => fake.sent.map(each => each.text));
});

(process.env[TEST_REAL_HC] ? test : test.skip)(
	'after an isolated core restarts, the agent is relaunched and nothing is typed into a shell',
	async () => {
		const isolated = await startIsolatedCore();
		await agentAfterCoreRestart(isolated, () => []);
	},
	30_000,
);

test('with hc missing, starting an agent is unavailable with the way to install it', async () => {
	const ensured = await unreachableHerdrRuntime().ensureAgent(
		{repo: 'r', key: 'K-1'},
		{
			kind: 'start',
			prepare: async () => unreachable('nothing starts without a core'),
		},
	);
	expect(ensured.kind).toBe('unavailable');
	expect(ensured.kind === 'unavailable' && ensured.reason).toContain(
		HC_INSTALL_HINT,
	);
});

test("the rail's statuses hear an agent's own report without waiting for a refresh", async () => {
	const fake = await terminalCore();
	const {runtime, space, start} = await harness(fake.core);
	await runtime.ensureAgent(space, start);
	const statuses = new WorkspaceStatuses(space.repo, runtime, {
		read: async () => ({status: 'unknown'}),
		watch: () => () => {},
	});
	expect(await statuses.read(space.key)).toEqual({status: 'unknown'});
	const updates: Array<ReadonlyMap<string, ProgramStatusInfo>> = [];
	const stop = statuses.watch(
		update => updates.push(update),
		() => true,
	);
	teardown(stop);
	await until(() => fake.methods.includes('events.subscribe'));

	fake.report(fake.terminals[0]!.address, {state: 'working', app: 'codex'});
	await until(() => updates.length > 0);
	expect(updates.at(-1)?.get(space.key)).toMatchObject({status: 'working'});
});

test('a report watch subscribes again after the core restarts, and stops when asked', async () => {
	const fake = await terminalCore();
	const {runtime, space, start} = await harness(fake.core);
	await runtime.ensureAgent(space, start);
	const heard: string[] = [];
	const stop = watchAgentReports(
		() => connection(fake.socket),
		space.repo,
		key => heard.push(key),
		10,
	);
	await until(() => fake.methods.includes('events.subscribe'));

	fake.restart();
	fake.drop();
	await until(
		() => fake.methods.filter(m => m === 'events.subscribe').length > 1,
	);
	await runtime.ensureAgent(space, start);
	const agent = () =>
		fake.terminals.find(each => each.state === 'live')!.address;
	heard.length = 0;
	fake.report(agent(), {state: 'working'});
	await until(() => heard.includes(space.key));

	stop();
	heard.length = 0;
	fake.report(agent(), {state: 'idle'});
	await delay(50);
	expect(heard).toEqual([]);
});

(process.env[TEST_REAL_HC] ? test : test.skip)(
	"an isolated core tells the watch of an agent's report",
	async () => {
		const {core, socket} = await startIsolatedCore();
		const {runtime, space} = await harness(core);
		const heard: string[] = [];
		const stop = watchAgentReports(
			() => connection(socket),
			space.repo,
			key => heard.push(key),
		);
		teardown(stop);
		await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: String.raw`sleep 1; printf '\033]7501;state=working:app=fixture\007'; sleep 60`,
					reportExit: false,
					cwd: tempDir('hrw-'),
					env: {},
				},
			}),
		});
		await until(
			async () => {
				const facts = await runtime.agentFacts(space);
				return facts.kind === 'agent' && facts.facts.reported !== null;
			},
			{timeoutMs: 10_000},
		);
		expect(heard).toContain(space.key);
	},
	30_000,
);

// A split's shell must not read the user's own rc files.
function splitShell() {
	setTestEnv('SHELL', '/bin/sh');
}

companionPanesContract('herdr-core (fake)', async () => {
	splitShell();
	const {core} = await terminalCore([], {echo: true});
	return {...(await harness(core)), replaces: true, timeoutMs: 2000};
});

// hc waits for a quiet screen before it types, a few seconds each time.
companionPanesContract(
	'herdr-core (isolated)',
	async () => {
		splitShell();
		const {core} = await startIsolatedCore();
		return {...(await harness(core)), replaces: true, timeoutMs: 30_000};
	},
	process.env[TEST_REAL_HC] ? test : test.skip,
);

test('an agent that reported itself blocked on a permission is blocked, by its own word', async () => {
	const {core, terminals} = await terminalCore();
	const {runtime} = await harness(core);
	const space = {repo: 'r', key: 'K-1'};
	await runtime.ensureAgent(space, {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'codex', reportExit: false, cwd: '/work', env: {}},
		}),
	});
	Object.assign(terminals[0]!, {
		reported: true,
		status: {state: 'blocked', kind: 'permission', app: 'codex'},
		status_ms: 1234,
	});

	const lookup = await runtime.agentFacts(space);
	expect(lookup.kind === 'agent' && lookup.facts.reported).toMatchObject({
		info: {status: 'blocked', kind: 'permission', app: 'codex'},
		authoritative: true,
		updatedAt: 1234,
	});
	const listed = await runtime.agents(space.repo);
	expect(
		listed.kind === 'agents' && listed.facts.get(space.key)?.reported?.info,
	).toMatchObject({status: 'blocked'});
});

test('an agent that never reported has no reported status', async () => {
	const {core} = await terminalCore();
	const {runtime, space, start} = await harness(core);
	await runtime.ensureAgent(space, start);
	const lookup = await runtime.agentFacts(space);
	expect(lookup.kind === 'agent' && lookup.facts.reported).toBe(null);
});

test('a restarted main keeps its labels, so its splits are not seeded again', async () => {
	const {core, terminals} = await terminalCore();
	const {runtime, space, start} = await harness(core);
	await runtime.ensureCompanion(space, start);
	const panes = runtime.companionPanes;
	expect(await panes.markSeeded(space)).toEqual({kind: 'done'});

	expect(
		await panes.run(space, 'main', {
			command: 'htop',
			split: 'down',
			origin: 'request',
		}),
	).toEqual({kind: 'restarted', replaced: true});
	const listing = await panes.list(space);
	expect(listing.kind === 'panes' && listing.seeded).toBe(true);
	// The old run's record is gone, not left finished beside the new one.
	expect(
		terminals.filter(terminal => terminal.labels[KIND_LABEL] === 'companion')
			.length,
	).toBe(1);
});
