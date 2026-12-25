import {test, expect} from 'bun:test';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {testState} from '../test/helpers/state.ts';
import type {PappardelleConfig} from './config.ts';
import {
	closedLine,
	heldLine,
	LAUNCH_MS,
	PartnerReconciler,
} from './partner-reconcile.ts';
import {readStations} from './space-parents-sqlite.ts';
import type {StateDaos} from './state-daos.ts';

const withAgents = (
	agents: PappardelleConfig['agents'],
	extra: Partial<PappardelleConfig> = {},
): PappardelleConfig =>
	testConfig({
		agent_profiles: {codex: {command: 'codex'}, agy: {command: 'agy'}},
		agent_profile: 'codex',
		agents,
		...extra,
	});

/** A reconciler over `daos` whose sessions are a set the test can read. */
function kitchen(
	daos: StateDaos,
	config: PappardelleConfig | null,
	up: string[],
) {
	const sessions = new Set(up);
	const starts: string[] = [];
	const forgot: string[] = [];
	const lines: string[] = [];
	const added: string[] = [];
	const clock = {now: 0};
	const reconciler = new PartnerReconciler(
		{
			repoName: 'repo',
			readStations: () => readStations(daos),
			agentRunning: async key => sessions.has(key),
			async closeSessions(key) {
				sessions.delete(key);
			},
			async startSessions(key, options) {
				starts.push(options?.relaunch ? `${key} (relaunch)` : key);
				sessions.add(key);
			},
			async forgetConversation(key) {
				forgot.push(key);
			},
			raise(line) {
				lines.push(line);
			},
			dismiss(line) {
				lines.splice(lines.indexOf(line), 1);
			},
			added(key) {
				added.push(key);
			},
			now: () => clock.now,
			home: '/home',
		},
		config,
	);
	return {reconciler, sessions, starts, forgot, lines, added, clock};
}

test('a stopped launched partner is started for its automations, an exited one relaunched', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}, other: {}}), []);
	await k.reconciler.ensureRunning('bot', 'no-session');
	await k.reconciler.ensureRunning('other', 'exited');
	expect(k.starts).toEqual(['bot', 'other (relaunch)']);
	await k.reconciler.ensureRunning('bot', 'no-session');
	expect(k.starts).toHaveLength(2);
});

test('a partner whose agent exited is relaunched though its session is still up', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.ensureRunning('bot', 'exited');
	expect(k.starts).toEqual(['bot (relaunch)']);
});

test('an attach, removed or held partner is never started for its automations', async () => {
	const {daos} = await testState({spaces: ['KID-1']});
	await daos.spaceParents.record({
		key: 'KID-1',
		parent: 'held',
		kind: 'partner',
	});
	const k = kitchen(
		daos,
		withAgents({
			viewer: {attach: {socket: 's', session: 's'}},
			held: {},
			gone: {},
		}),
		[],
	);
	await k.reconciler.reconcile(
		withAgents({viewer: {attach: {socket: 's', session: 's'}}}),
	);
	for (const name of ['viewer', 'held', 'gone'])
		await k.reconciler.ensureRunning(name, 'no-session');
	expect(k.starts).toEqual([]);
});

test('a partner taken out of agents: closes', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}, other: {}}), ['bot', 'other']);
	await k.reconciler.reconcile(withAgents({other: {}}));
	expect([...k.sessions]).toEqual(['other']);
	expect(k.lines).toEqual([]);
});

test('a removed partner with an open child is held until its last child closes', async () => {
	const {daos} = await testState({spaces: ['KID-1', 'KID-2']});
	for (const key of ['KID-1', 'KID-2'])
		await daos.spaceParents.record({key, parent: 'bot', kind: 'partner'});
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);

	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions]).toEqual(['bot']);
	expect(k.lines).toEqual([heldLine('bot')]);

	await daos.registry.remove('KID-1');
	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions]).toEqual(['bot']);

	await daos.registry.remove('KID-2');
	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions]).toEqual([]);
	expect(k.lines).toEqual([closedLine('bot')]);
});

test('a running partner whose launch changed is up again after a restart', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {agent_profile: 'agy'}}));
	expect(k.starts).toEqual(['bot']);
	expect([...k.sessions]).toEqual(['bot']);
});

test('a stopped partner whose launch changed stays down', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), []);
	await k.reconciler.reconcile(withAgents({bot: {agent_profile: 'agy'}}));
	expect(k.starts).toEqual([]);
	expect([...k.sessions]).toEqual([]);
});

test('an edit made while a restarted partner is still launching restarts it again', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {description: 'one'}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {description: 'two'}}));
	// Its new terminal isn't there yet, or still shows the launch's shell.
	k.sessions.delete('bot');
	k.clock.now += LAUNCH_MS - 1;
	await k.reconciler.reconcile(withAgents({bot: {description: 'three'}}));
	expect(k.starts).toEqual(['bot', 'bot']);
});

test('a partner that was stopped after its restart stays down on the next edit', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {description: 'one'}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {description: 'two'}}));
	k.sessions.delete('bot');
	k.clock.now += LAUNCH_MS;
	await k.reconciler.reconcile(withAgents({bot: {description: 'three'}}));
	expect(k.starts).toEqual(['bot']);
});

test('a first prompt changed while a restarted partner is still launching runs at once', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {description: 'one'}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {description: 'two'}}));
	k.sessions.delete('bot');
	await k.reconciler.reconcile(
		withAgents({bot: {description: 'two', initialization_command: 'triage'}}),
	);
	expect(k.starts).toEqual(['bot', 'bot']);
	expect(k.forgot).toEqual(['bot']);
});

test('an emoji edit leaves a running partner alone', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {emoji: '🐴'}}));
	expect(k.starts).toEqual([]);
	expect([...k.sessions]).toEqual(['bot']);
});

test('a removed attach partner loses the viewer Pappardelle ran for it', async () => {
	const {daos} = await testState();
	const k = kitchen(
		daos,
		withAgents({trotbot: {attach: {socket: 'trotbot', session: 'trotbot'}}}),
		['trotbot'],
	);
	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions]).toEqual([]);
});

test('an attach partner pointed at a session not up yet is shown again', async () => {
	const {daos} = await testState();
	const k = kitchen(
		daos,
		withAgents({trot: {attach: {socket: 'trot', session: 'old'}}}),
		[],
	);
	await k.reconciler.reconcile(
		withAgents({trot: {attach: {socket: 'trot', session: 'new'}}}),
	);
	expect(k.starts).toEqual(['trot']);
});

test('an attach partner switched to a launch is started in its place', async () => {
	const {daos} = await testState();
	const k = kitchen(
		daos,
		withAgents({trot: {attach: {socket: 'trot', session: 'trot'}}}),
		[],
	);
	await k.reconciler.reconcile(withAgents({trot: {}}));
	expect(k.starts).toEqual(['trot']);
});

test('an invalid edit read as the same config changes nothing', async () => {
	const {daos} = await testState();
	const config = withAgents({bot: {}});
	const k = kitchen(daos, config, ['bot']);
	await k.reconciler.reconcile(config);
	expect(k.starts).toEqual([]);
	expect([...k.sessions]).toEqual(['bot']);
});

test('re-adding a held partner takes its removed line down and has it shown again', async () => {
	const {daos} = await testState({spaces: ['KID-1']});
	await daos.spaceParents.record({
		key: 'KID-1',
		parent: 'bot',
		kind: 'partner',
	});
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.reconcile(withAgents({}));
	expect(k.lines).toEqual([heldLine('bot')]);
	await k.reconciler.reconcile(withAgents({bot: {}}));
	expect(k.lines).toEqual([]);
	expect(k.added).toEqual(['bot']);
	expect([...k.sessions]).toEqual(['bot']);
});

test('a launched partner added to agents: starts at once', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({other: {}}), []);
	await k.reconciler.reconcile(withAgents({other: {}, bot: {}}));
	expect(k.starts).toEqual(['bot']);
});

test('an attach partner added to agents: starts nothing, since something else runs it', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({}), []);
	await k.reconciler.reconcile(
		withAgents({trot: {attach: {socket: 'trot', session: 'trot'}}}),
	);
	expect(k.added).toEqual(['trot']);
	expect(k.starts).toEqual([]);
});

test('the config the TUI started with starts no partner: they start when shown', async () => {
	const {daos} = await testState();
	const config = withAgents({bot: {}});
	const k = kitchen(daos, config, []);
	await k.reconciler.reconcile(config);
	expect(k.starts).toEqual([]);
});

test('a config that loads after an invalid start starts no partner', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, null, []);
	await k.reconciler.reconcile(withAgents({bot: {}}));
	expect(k.starts).toEqual([]);
	expect(k.forgot).toEqual([]);
});

test('a new first prompt starts a running partner fresh, once, even with its launch changed too', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {initialization_command: 'old'}}), [
		'bot',
	]);
	await k.reconciler.reconcile(
		withAgents({bot: {initialization_command: 'new', agent_profile: 'agy'}}),
	);
	expect(k.forgot).toEqual(['bot']);
	expect(k.starts).toEqual(['bot']);
});

test('a new first prompt leaves a stopped partner down, to start fresh when next started', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), []);
	await k.reconciler.reconcile(
		withAgents({bot: {initialization_command: 'hello'}}),
	);
	expect(k.forgot).toEqual(['bot']);
	expect(k.starts).toEqual([]);
});
