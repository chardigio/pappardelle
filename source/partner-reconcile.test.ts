import {test, expect} from 'bun:test';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {testState} from '../test/helpers/state.ts';
import type {AgentFacts, AgentListing} from './backend-port.ts';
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

const RUNNING: AgentFacts = {
	reported: null,
	cwd: null,
	currentCommand: 'codex',
	exited: false,
	startedAtMs: -LAUNCH_MS,
	pid: null,
};

/** A reconciler over `daos` whose sessions are a map the test can read. */
function kitchen(
	daos: StateDaos,
	config: PappardelleConfig | null,
	up: string[],
) {
	const sessions = new Map(up.map(name => [name, RUNNING]));
	const runtime = {listed: true, kills: true, forgets: true, spacesRead: true};
	const starts: string[] = [];
	const forgot: string[] = [];
	const lines: string[] = [];
	const added: string[] = [];
	const clock = {now: 0};
	const reconciler = new PartnerReconciler(
		{
			repoName: 'repo',
			readStations: () =>
				runtime.spacesRead
					? readStations(daos)
					: {kind: 'unreadable', error: new Error('database is locked')},
			agents: async (): Promise<AgentListing> =>
				runtime.listed
					? {kind: 'agents', facts: sessions}
					: {kind: 'unavailable', reason: 'no server'},
			async closeSessions(key) {
				if (!runtime.kills) return {kind: 'unavailable', reason: 'no server'};
				sessions.delete(key);
				return {kind: 'killed'};
			},
			async startSessions(key, options) {
				starts.push(options?.relaunch ? `${key} (relaunch)` : key);
				const atShell = sessions.get(key)?.currentCommand === 'zsh';
				if (!sessions.has(key) || (options?.relaunch && atShell))
					sessions.set(key, RUNNING);
			},
			async forgetConversation(key) {
				if (!runtime.forgets) throw new Error('database is locked');
				forgot.push(key);
			},
			raise(line) {
				lines.push(line);
			},
			dismiss(line) {
				const index = lines.indexOf(line);
				if (index !== -1) lines.splice(index, 1);
			},
			added(key) {
				added.push(key);
			},
			now: () => clock.now,
			home: '/home',
		},
		config,
	);
	return {
		reconciler,
		sessions,
		runtime,
		starts,
		forgot,
		lines,
		added,
		clock,
	};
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

test('a partner a restart took down is started again, and one still up is not relaunched', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}, other: {}}), ['other']);
	await k.reconciler.ensureRunning('bot', 'restarted');
	await k.reconciler.ensureRunning('other', 'restarted');
	expect(k.starts).toEqual(['bot', 'other']);
	expect(k.forgot).toEqual([]);
});

test('an attach, removed or held partner is never started for its automations or after a restart', async () => {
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
	for (const name of ['viewer', 'held', 'gone']) {
		await k.reconciler.ensureRunning(name, 'no-session');
		await k.reconciler.ensureRunning(name, 'restarted');
	}

	expect(k.starts).toEqual([]);
});

test('a partner taken out of agents: closes and loses its conversation', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}, other: {}}), ['bot', 'other']);
	await k.reconciler.reconcile(withAgents({other: {}}));
	expect([...k.sessions.keys()]).toEqual(['other']);
	expect(k.lines).toEqual([]);
	// At the close, as the TUI may not run when it is added back.
	expect(k.forgot).toEqual(['bot']);
});

test('a partner removed before the TUI could tell starts fresh when added back', async () => {
	const {daos} = await testState();
	// An invalid config at its start, then one without the partner.
	const k = kitchen(daos, null, []);
	await k.reconciler.reconcile(withAgents({}));
	expect(k.forgot).toEqual([]);
	await k.reconciler.reconcile(withAgents({bot: {}}));
	expect(k.forgot).toEqual(['bot']);
	expect(k.starts).toEqual(['bot']);
});

test('a removed partner with an open child is held until its last child closes', async () => {
	const {daos} = await testState({spaces: ['KID-1', 'KID-2']});
	for (const key of ['KID-1', 'KID-2'])
		await daos.spaceParents.record({key, parent: 'bot', kind: 'partner'});
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);

	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions.keys()]).toEqual(['bot']);
	expect(k.lines).toEqual([heldLine('bot')]);

	await daos.registry.remove('KID-1');
	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions.keys()]).toEqual(['bot']);
	expect(k.forgot).toEqual([]);

	await daos.registry.remove('KID-2');
	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions.keys()]).toEqual([]);
	expect(k.lines).toEqual([closedLine('bot')]);
	expect(k.forgot).toEqual(['bot']);
});

test('a running partner whose launch changed is up again after a restart', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {agent_profile: 'agy'}}));
	expect(k.starts).toEqual(['bot']);
	expect([...k.sessions.keys()]).toEqual(['bot']);
	expect(k.forgot).toEqual([]);
});

test('a stopped partner whose launch changed stays down', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), []);
	await k.reconciler.reconcile(withAgents({bot: {agent_profile: 'agy'}}));
	expect(k.starts).toEqual([]);
	expect([...k.sessions.keys()]).toEqual([]);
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

// How a partner looks however it was started: by its row being shown, by
// Enter, or by another process.
const listedAs: Array<[string, Partial<AgentFacts>, boolean]> = [
	['its agent in front', {}, true],
	['a shell in front', {currentCommand: 'zsh'}, false],
	['nothing in front', {currentCommand: null}, false],
	['its terminal ended', {exited: true}, false],
	[
		'its agent reported as ended',
		{
			reported: {
				info: {status: 'idle'},
				authoritative: true,
				exited: true,
				atShell: false,
				generation: 'g',
				updatedAt: 0,
			},
		},
		false,
	],
	[
		'a shell in front of a terminal made a moment ago',
		{currentCommand: 'zsh', startedAtMs: 1},
		true,
	],
	[
		'a shell in front of a terminal of unknown age',
		{currentCommand: 'zsh', startedAtMs: null},
		false,
	],
];
for (const [what, facts, restarts] of listedAs) {
	test(`an edit ${restarts ? 'restarts' : 'leaves down'} a partner with ${what}`, async () => {
		const {daos} = await testState();
		const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
		k.sessions.set('bot', {...RUNNING, ...facts});
		k.clock.now = LAUNCH_MS;
		await k.reconciler.reconcile(withAgents({bot: {description: 'two'}}));
		expect(k.starts).toEqual(restarts ? ['bot'] : []);
	});
}

test('edits made while the agents cannot be listed wait until they can', async () => {
	const {daos} = await testState();
	const k = kitchen(
		daos,
		withAgents({bot: {}, fresh: {}, stopped: {}, undone: {}}),
		['bot', 'fresh', 'undone'],
	);
	k.runtime.listed = false;
	expect(
		await k.reconciler.reconcile(
			withAgents({
				bot: {description: 'two'},
				fresh: {initialization_command: 'triage'},
				stopped: {description: 'two'},
				undone: {description: 'two'},
			}),
		),
	).toBe('retry');
	const latest = withAgents({
		bot: {description: 'two'},
		fresh: {initialization_command: 'triage'},
		stopped: {description: 'two'},
		undone: {},
	});
	expect(await k.reconciler.reconcile(latest)).toBe('retry');
	expect(k.starts).toEqual([]);
	// So that a start before the edit is applied runs the new first prompt.
	expect(new Set(k.forgot)).toEqual(new Set(['fresh']));

	k.runtime.listed = true;
	expect(await k.reconciler.reconcile(latest)).toBe('settled');
	expect(k.starts).toEqual(['bot', 'fresh']);
	expect(await k.reconciler.reconcile(latest)).toBe('settled');
	expect(k.starts).toHaveLength(2);
});

test('an edit whose old session could not be closed is applied once it can be', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	const edited = withAgents({bot: {initialization_command: 'triage'}});
	k.runtime.kills = false;
	expect(await k.reconciler.reconcile(edited)).toBe('retry');
	expect(k.starts).toEqual([]);

	// The failed close had ended the agent by then.
	k.sessions.delete('bot');
	k.runtime.kills = true;
	k.forgot.length = 0;
	expect(await k.reconciler.reconcile(edited)).toBe('settled');
	expect(k.starts).toEqual(['bot']);
	expect(k.forgot).toEqual(['bot']);

	k.sessions.delete('bot');
	k.clock.now = LAUNCH_MS;
	await k.reconciler.reconcile(
		withAgents({bot: {initialization_command: 'triage', description: 'two'}}),
	);
	expect(k.starts).toHaveLength(1);
});

test('a removed partner that could not be closed is closed on a later run', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	k.runtime.kills = false;
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('retry');
	expect(k.lines).toEqual([]);
	// Its agent may still run, and would record its conversation again.
	expect(k.forgot).toEqual([]);

	k.runtime.kills = true;
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('settled');
	expect([...k.sessions.keys()]).toEqual([]);
	expect(k.lines).toEqual([]);
	expect(k.forgot).toEqual(['bot']);
});

test('a removed partner whose conversation could not be dropped holds up no other edit, and loses it later', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}, other: {}}), ['bot', 'other']);
	const edited = withAgents({other: {description: 'two'}, fresh: {}});
	k.runtime.forgets = false;
	await expect(k.reconciler.reconcile(edited)).rejects.toThrow('locked');
	k.runtime.forgets = true;
	expect(await k.reconciler.reconcile(edited)).toBe('settled');
	expect(k.starts).toEqual(['other', 'fresh']);
	expect(k.forgot).toContain('bot');
	expect(k.lines).toEqual([]);
});

test('a held partner that could not be closed says it closed only once it has', async () => {
	const {daos} = await testState({spaces: ['KID-1']});
	await daos.spaceParents.record({
		key: 'KID-1',
		parent: 'bot',
		kind: 'partner',
	});
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.reconcile(withAgents({}));
	await daos.registry.remove('KID-1');
	k.runtime.kills = false;
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('retry');
	expect(k.lines).toEqual([heldLine('bot')]);

	k.runtime.kills = true;
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('settled');
	expect(k.lines).toEqual([closedLine('bot')]);
});

test('an edit made while the spaces cannot be read is applied once they can', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	const edited = withAgents({bot: {description: 'two'}});
	k.runtime.spacesRead = false;
	expect(await k.reconciler.reconcile(edited)).toBe('retry');
	expect(k.starts).toEqual([]);

	k.runtime.spacesRead = true;
	expect(await k.reconciler.reconcile(edited)).toBe('settled');
	expect(k.starts).toEqual(['bot']);
});

test('a partner whose failed close ended its agent is started again though its edit was undone', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	k.runtime.kills = false;
	await k.reconciler.reconcile(withAgents({bot: {description: 'two'}}));
	k.sessions.delete('bot');
	k.runtime.kills = true;
	expect(await k.reconciler.reconcile(withAgents({bot: {}}))).toBe('settled');
	expect(k.starts).toEqual(['bot']);
});

test('a partner removed and added back before it could be closed is closed first', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	const old = k.sessions.get('bot');
	k.sessions.set('bot', {...old!, pid: 1});
	const back = withAgents({bot: {description: 'two'}});
	k.runtime.kills = false;
	await k.reconciler.reconcile(withAgents({}));
	expect(await k.reconciler.reconcile(back)).toBe('retry');
	expect(k.starts).toEqual([]);

	k.runtime.kills = true;
	expect(await k.reconciler.reconcile(back)).toBe('settled');
	expect(k.starts).toEqual(['bot']);
	expect(k.sessions.get('bot')?.pid).toBeNull();
});

test('a partner that could not be closed and is then held for its child is left be', async () => {
	const {daos} = await testState({spaces: ['KID-1']});
	await daos.spaceParents.record({
		key: 'KID-1',
		parent: 'bot',
		kind: 'partner',
	});
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	k.runtime.kills = false;
	await k.reconciler.reconcile(withAgents({bot: {description: 'two'}}));
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('settled');
	expect(k.lines).toEqual([heldLine('bot')]);
});

test('an edit is applied after a run that failed partway', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({one: {}, two: {}}), ['one', 'two']);
	const edited = withAgents({
		one: {description: 'new'},
		two: {description: 'new'},
	});
	const {get} = k.sessions;
	k.sessions.get = () => {
		throw new Error('database is locked');
	};

	await expect(k.reconciler.reconcile(edited)).rejects.toThrow('locked');
	k.sessions.get = get;
	expect(await k.reconciler.reconcile(edited)).toBe('settled');
	expect(k.starts).toEqual(['one', 'two']);
});

test('a partner is started for its automations when the agents cannot be listed', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), []);
	k.runtime.listed = false;
	await k.reconciler.ensureRunning('bot', 'no-session');
	expect(k.starts).toEqual(['bot']);
});

test('a partner held for a child still starting asks to be looked at again, and closes once that start is gone', async () => {
	const {daos} = await testState({spaces: ['KID-1']});
	for (const key of ['KID-1', 'KID-2'])
		await daos.spaceParents.record({key, parent: 'bot', kind: 'partner'});
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	// An open child is watched, so nothing has to look again for it.
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('settled');

	await daos.registry.reserveStart('KID-2', process.pid);
	await daos.registry.remove('KID-1');
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('retry');
	expect([...k.sessions.keys()]).toEqual(['bot']);

	await daos.registry.remove('KID-2');
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('settled');
	expect([...k.sessions.keys()]).toEqual([]);
	expect(k.lines).toEqual([closedLine('bot')]);
});

test('an emoji edit leaves a running partner alone', async () => {
	const {daos} = await testState();
	const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
	await k.reconciler.reconcile(withAgents({bot: {emoji: '🐴'}}));
	expect(k.starts).toEqual([]);
	expect([...k.sessions.keys()]).toEqual(['bot']);
});

test('a removed attach partner loses the viewer Pappardelle ran for it', async () => {
	const {daos} = await testState();
	const k = kitchen(
		daos,
		withAgents({trotbot: {attach: {socket: 'trotbot', session: 'trotbot'}}}),
		['trotbot'],
	);
	await k.reconciler.reconcile(withAgents({}));
	expect([...k.sessions.keys()]).toEqual([]);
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
	expect([...k.sessions.keys()]).toEqual(['bot']);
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
	expect([...k.sessions.keys()]).toEqual(['bot']);
});

/** A partner with an open child, so it is held once it is taken out of agents:. */
async function heldKitchen(config = withAgents({bot: {}})) {
	const {daos} = await testState({spaces: ['KID-1']});
	await daos.spaceParents.record({
		key: 'KID-1',
		parent: 'bot',
		kind: 'partner',
	});
	const k = kitchen(daos, config, []);
	k.sessions.set('bot', OLD_LAUNCH);
	return {...k, closeChild: async () => daos.registry.remove('KID-1')};
}

const OLD_LAUNCH: AgentFacts = {...RUNNING, pid: 1};
const AT_SHELL: AgentFacts = {...OLD_LAUNCH, currentCommand: 'zsh'};

for (const [what, entry, forgot] of [
	['launch', {description: 'two'}, []],
	['first prompt', {initialization_command: 'triage'}, ['bot']],
] as const) {
	for (const [state, facts] of [
		['running', OLD_LAUNCH],
		['back at its shell', AT_SHELL],
		['gone', undefined],
	] as const) {
		test(`a held partner added back with a new ${what} runs it, when its agent was ${state}`, async () => {
			const k = await heldKitchen();
			await k.reconciler.reconcile(withAgents({}));
			if (facts) k.sessions.set('bot', facts);
			else k.sessions.delete('bot');

			const back = withAgents({bot: entry});
			expect(await k.reconciler.reconcile(back)).toBe('settled');
			expect(k.sessions.get('bot')).toEqual(RUNNING);
			expect(k.forgot).toEqual([...forgot]);

			await k.reconciler.reconcile(back);
			expect(k.starts).toHaveLength(1);
		});
	}
}

test('a held partner added back unchanged keeps the agent it runs', async () => {
	const k = await heldKitchen();
	await k.reconciler.reconcile(withAgents({}));
	await k.reconciler.reconcile(withAgents({bot: {}}));
	expect(k.sessions.get('bot')).toEqual(OLD_LAUNCH);
	expect(k.forgot).toEqual([]);
});

test('a held partner that stopped is started when it is added back unchanged', async () => {
	const k = await heldKitchen();
	await k.reconciler.reconcile(withAgents({}));
	k.sessions.delete('bot');
	await k.reconciler.reconcile(withAgents({bot: {}}));
	expect(k.sessions.get('bot')).toEqual(RUNNING);

	await k.reconciler.reconcile(withAgents({}));
	k.sessions.set('bot', AT_SHELL);
	await k.reconciler.reconcile(withAgents({bot: {}}));
	expect(k.sessions.get('bot')).toEqual(RUNNING);
	expect(k.forgot).toEqual([]);
});

test('a partner held since before the TUI started is started when added back if it stopped, and else left alone', async () => {
	const back = withAgents({bot: {description: 'two'}});
	for (const [facts, after] of [
		[OLD_LAUNCH, OLD_LAUNCH],
		[AT_SHELL, RUNNING],
	]) {
		const k = await heldKitchen(withAgents({}));
		await k.reconciler.reconcile(withAgents({}));
		k.sessions.set('bot', facts!);
		k.runtime.listed = false;
		expect(await k.reconciler.reconcile(back)).toBe('retry');
		expect(k.sessions.get('bot')).toEqual(facts!);

		k.runtime.listed = true;
		expect(await k.reconciler.reconcile(back)).toBe('settled');
		expect(k.sessions.get('bot')).toEqual(after!);
		expect(k.forgot).toEqual([]);
	}
});

test('an attach partner held since before the TUI started is shown on the session it is added back with', async () => {
	const k = await heldKitchen(withAgents({}));
	await k.reconciler.reconcile(withAgents({}));
	await k.reconciler.reconcile(
		withAgents({bot: {attach: {socket: 'bot', session: 'new'}}}),
	);
	expect(k.sessions.get('bot')).toEqual(RUNNING);
});

test('a held partner whose close failed partway is started when it is added back unchanged', async () => {
	const k = await heldKitchen();
	await k.reconciler.reconcile(withAgents({}));
	await k.closeChild();
	k.runtime.kills = false;
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('retry');

	k.runtime.kills = true;
	expect(await k.reconciler.reconcile(withAgents({bot: {}}))).toBe('settled');
	expect(k.sessions.get('bot')).toEqual(RUNNING);
	// Its last child had closed, so its conversation was over.
	expect(k.forgot).toEqual(['bot']);
});

for (const [what, entry] of [
	['unchanged', {}],
	['with a new first prompt', {initialization_command: 'triage'}],
] as const) {
	test(`a removed partner whose close failed starts fresh when added back ${what}`, async () => {
		const {daos} = await testState();
		const k = kitchen(daos, withAgents({bot: {}}), ['bot']);
		k.runtime.kills = false;
		await k.reconciler.reconcile(withAgents({}));
		k.runtime.kills = true;
		await k.reconciler.reconcile(withAgents({bot: entry}));
		expect(k.forgot).toEqual(['bot']);
		expect(k.starts).toEqual(['bot']);
	});
}

test('a held partner added back changed waits until its old session can be closed', async () => {
	const k = await heldKitchen();
	await k.reconciler.reconcile(withAgents({}));
	k.runtime.kills = false;
	const back = withAgents({bot: {description: 'two'}});
	expect(await k.reconciler.reconcile(back)).toBe('retry');
	expect(k.starts).toEqual([]);

	k.runtime.kills = true;
	expect(await k.reconciler.reconcile(back)).toBe('settled');
	expect(k.sessions.get('bot')).toEqual(RUNNING);
});

test('an edit still waiting when its partner is held is applied once it is added back', async () => {
	const k = await heldKitchen();
	const edited = withAgents({bot: {description: 'two'}});
	k.runtime.listed = false;
	expect(await k.reconciler.reconcile(edited)).toBe('retry');
	expect(await k.reconciler.reconcile(withAgents({}))).toBe('settled');

	k.runtime.listed = true;
	expect(await k.reconciler.reconcile(edited)).toBe('settled');
	expect(k.sessions.get('bot')).toEqual(RUNNING);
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
