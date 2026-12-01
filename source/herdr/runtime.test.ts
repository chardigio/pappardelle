// The runtime contract against a fake core, and against a real isolated core
// when the run found a real `hc`.
import {readStatus} from '../../test/helpers/tmux-status.ts';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	connection,
	terminalCore,
} from '../../test/helpers/fake-terminal-core.ts';
import {startIsolatedCore} from '../../test/helpers/isolated-hc.ts';
import {companionPanesContract} from '../../test/helpers/companion-panes-contract.ts';
import {runtimeContract} from '../../test/helpers/runtime-contract.ts';
import {setTestEnv, teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_HC} from '../../test/helpers/test-run-env.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import type {SpaceRef, StartPolicy} from '../backend-port.ts';
import {createBackend, readBackendEnv} from '../backends.ts';
import {HC_INSTALL_HINT} from './cli.ts';
import {CoreConnection, coreStarter} from './client.ts';
import {
	findTerminalsByLabels,
	KIND_LABEL,
	SPACE_LABEL,
	type Core,
} from './terminals.ts';

function herdrRuntimeOn(core: Core, terminalId?: string) {
	return createBackend('herdr', {
		env: readBackendEnv(terminalId ? {HC_TERMINAL_ID: terminalId} : {}),
		identities: {
			get: () => unreachable('herdr names terminals by key'),
			list: () => unreachable('herdr names terminals by key'),
		},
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

function harness(core: Core) {
	const cwd = tempDir('hrt-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {argv: ['sleep', '600'], cwd, env: {}},
		}),
	};
	return {
		runtime: herdrRuntimeOn(core),
		// Nothing listens there, and starting a core there does nothing.
		down: herdrRuntimeOn(connection(path.join(tempDir('hcdown-'), 'c.sock'))),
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
	{core, restart}: {core: Core; restart: () => void | Promise<void>},
	sent: () => readonly string[],
) {
	const {runtime, space, start} = harness(core);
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
	const socket = path.join(tempDir('hcmiss-'), 'c.sock');
	const core = new CoreConnection({
		socket,
		start: coreStarter(socket, {
			executable: path.join(tempDir('nohc-'), 'hc'),
		}),
	});
	teardown(() => {
		core.close();
	});
	const {space, start} = harness(core);

	const ensured = await herdrRuntimeOn(core).ensureAgent(space, start);
	expect(ensured.kind).toBe('unavailable');
	expect(ensured.kind === 'unavailable' && ensured.reason).toContain(
		HC_INSTALL_HINT,
	);
});

// A split's shell must not read the user's own rc files.
function splitShell() {
	setTestEnv('SHELL', '/bin/sh');
}

companionPanesContract('herdr-core (fake)', async () => {
	splitShell();
	const {core} = await terminalCore([], {echo: true});
	return {...harness(core), replaces: true, timeoutMs: 2000};
});

// hc waits for a quiet screen before it types, a few seconds each time.
companionPanesContract(
	'herdr-core (isolated)',
	async () => {
		splitShell();
		const {core} = await startIsolatedCore();
		return {...harness(core), replaces: true, timeoutMs: 30_000};
	},
	process.env[TEST_REAL_HC] ? test : test.skip,
);

test('an agent that reported itself blocked on a permission is blocked, by its own word', async () => {
	const {core, terminals} = await terminalCore();
	const {runtime} = harness(core);
	const space = {repo: 'r', key: 'K-1'};
	await runtime.ensureAgent(space, {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {argv: ['codex'], cwd: '/work', env: {}},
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
	const {runtime, space, start} = harness(core);
	await runtime.ensureAgent(space, start);
	const lookup = await runtime.agentFacts(space);
	expect(lookup.kind === 'agent' && lookup.facts.reported).toBe(null);
});

test('a restarted main keeps its labels, so its splits are not seeded again', async () => {
	const {core, terminals} = await terminalCore();
	const {runtime, space, start} = harness(core);
	await runtime.ensureCompanion(space, start);
	const panes = runtime.companionPanes;
	expect(await panes.markSeeded(space)).toEqual({kind: 'done'});

	expect(
		await panes.run(space, 'main', {command: 'htop', split: 'down'}),
	).toEqual({kind: 'restarted', replaced: true});
	const listing = await panes.list(space);
	expect(listing.kind === 'panes' && listing.seeded).toBe(true);
	// The old run's record is gone, not left finished beside the new one.
	expect(
		terminals.filter(terminal => terminal.labels[KIND_LABEL] === 'companion')
			.length,
	).toBe(1);
});
