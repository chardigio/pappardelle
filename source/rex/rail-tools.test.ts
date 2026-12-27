import {expect, test} from 'bun:test';
import {RUNNING_AGENT} from '../../test/helpers/agent-facts.ts';
import {fakeRex} from '../../test/helpers/fake-rex.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import {newSpaceIdentity} from '../space-identity.ts';
import {MAIN_WORKTREE_KEY} from '../space-utils.ts';
import {stateDaosByRepo} from '../state-daos.ts';
import {prepareStateDb} from '../state-prepare.ts';
import type {TuiMarker} from '../tui-marker.ts';
import {readBlockMetaMap, setBlockMeta} from './block-meta.ts';
import {dedicatedSessionLabel, listBlocks} from './blocks.ts';
import type {RexClient} from './client.ts';
import {failed, reportedFailure, succeeded} from './failure.ts';
import {
	blocksInWindow,
	findWindowOfBlock,
	type RexSessionView,
} from './layout-tree.ts';
import {rexRailTools} from './rail-tools.ts';

function deferred() {
	let resolveDeferred!: () => void;
	const promise = new Promise<void>(resolve => {
		resolveDeferred = resolve;
	});
	return {promise, resolve: resolveDeferred};
}

async function flushMicrotasks(turns = 10) {
	for (let i = 0; i < turns; i++) {
		await Promise.resolve();
	}
}

test('rexRailTools.restart respawns the rail block in place and waits for the new marker', async () => {
	const fake = fakeRex({windowCols: 180, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel('demo'),
	);

	let marker: TuiMarker | null = {
		pid: 100,
		cliPath: '/old/pappardelle',
		sha: 'old',
		paneId: railBlockId,
		startedAt: 1_700_000_000_000,
		backendEnv: null,
	};
	let ticks = 0;
	const tools = rexRailTools({
		client: fake.client,
		place: {server: null, sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => marker}),
		restoredSpaces: () => unreachable('only a hard restart records spaces'),
		identities: () => unreachable('only a hard restart reads identities'),
		agents: () => unreachable('only a hard restart lists agents'),
		launchCommand: async () => 'pappardelle',
		isTTY: true,
		confirm: async () => true,
		print() {},
		now: () => new Date(1_700_000_000_000 + ticks * 100),
		async sleep() {
			ticks++;
			if (ticks === 2) {
				const blocks = await listBlocks(sessionId, fake.client);
				const newRail = blocks.ok ? blocks.value[0]?.block_id : undefined;
				marker = {
					pid: 200,
					cliPath: '/new/pappardelle',
					sha: 'new',
					paneId: newRail ?? 'unknown',
					startedAt: 1_700_000_005_000,
					backendEnv: null,
				};
			}
		},
	});

	expect(await tools.restart()).toEqual({kind: 'restarted'});

	const blocksAfter = await listBlocks(sessionId, fake.client);
	expect(blocksAfter.ok).toBe(true);
	if (!blocksAfter.ok) return;
	expect(blocksAfter.value.map(b => b.block_id)).not.toContain(railBlockId);
	expect(blocksAfter.value).toHaveLength(1);
});

test('a restarted rail stays on the Rex server it was restarted on', async () => {
	const fake = fakeRex();
	const {railBlockId} = fake.createRailSession(dedicatedSessionLabel('demo'));
	const marker: TuiMarker = {
		pid: 100,
		cliPath: '/old/pappardelle',
		sha: 'old',
		paneId: railBlockId,
		startedAt: 1_700_000_000_000,
		backendEnv: null,
	};
	let ticks = 0;
	const tools = rexRailTools({
		client: fake.client,
		place: {server: '/run/rex-other.sock', sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => marker}),
		restoredSpaces: () => unreachable('only a hard restart records spaces'),
		identities: () => unreachable('only a hard restart reads identities'),
		agents: () => unreachable('only a hard restart lists agents'),
		launchCommand: async () => 'pappardelle',
		isTTY: true,
		confirm: async () => true,
		print() {},
		now: () => new Date(ticks++ * 20_000),
		async sleep() {},
	});

	await tools.restart();

	expect(
		fake.calls.find(call => call.method === 'session.new_block'),
	).toMatchObject({
		args: {
			options: {
				env: {REX_SERVER: '/run/rex-other.sock', PAPPARDELLE_BACKEND: 'rex'},
			},
		},
	});
});

test('rexRailTools.hardRestart closes space blocks and restarts every pappardelle-* rail', async () => {
	const fake = fakeRex({windowCols: 180, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel('demo'),
	);
	const agentRes = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{label: 'agent · DEMO-1'},
		{sessionId},
	);
	expect(agentRes.ok).toBe(true);
	if (!agentRes.ok) return;
	await setBlockMeta(
		{server: null, sessionId, blockId: null},
		fake.client,
		agentRes.value.block_id,
		{kind: 'agent', repo: 'demo', key: 'DEMO-1'},
	);
	// The block `restart --hard` runs in, which it closes last.
	const selfRes = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{label: 'companion'},
		{sessionId},
	);
	expect(selfRes.ok).toBe(true);
	if (!selfRes.ok) return;
	await setBlockMeta(
		{server: null, sessionId, blockId: null},
		fake.client,
		selfRes.value.block_id,
		{kind: 'companion', repo: 'demo', key: 'DEMO-2', seeded: true},
	);
	// Two partner agents with their companions up; only the agent of bot runs.
	for (const key of ['bot', 'stopped']) {
		const companion = await fake.client.call<{block_id: string}>(
			'session.new_block',
			{label: 'companion'},
			{sessionId},
		);
		expect(companion.ok).toBe(true);
		if (!companion.ok) return;
		await setBlockMeta(
			{server: null, sessionId, blockId: null},
			fake.client,
			companion.value.block_id,
			{kind: 'companion', repo: 'demo', key, seeded: true},
		);
	}

	const stateDir = tempDir('rex-restart-');
	await prepareStateDb({stateDir});
	const daosFor = stateDaosByRepo({stateDir});
	for (const key of [MAIN_WORKTREE_KEY, 'bot', 'stopped'])
		await daosFor('demo').spaceIdentities.record(
			newSpaceIdentity({
				repo: 'demo',
				key,
				worktreePath: '/demo',
				socket: 'inner',
			}),
		);

	let marker: TuiMarker | null = {
		pid: 100,
		cliPath: '/old/pappardelle',
		sha: 'old',
		paneId: railBlockId,
		startedAt: 1_700_000_000_000,
		backendEnv: null,
	};
	let ticks = 0;
	let ownedAsRailRestarts: number | undefined;
	const blocksAsAgentsListed: Array<number | null> = [];
	const printed: string[] = [];
	const place = {
		server: '/run/rex-other.sock',
		sessionId: null,
		blockId: selfRes.value.block_id,
	};
	const tools = rexRailTools({
		client: fake.client,
		place,
		repo: () => 'demo',
		tuiMarker: () => ({read: () => marker}),
		restoredSpaces: repo => daosFor(repo).restoredSpaces,
		identities: repo => daosFor(repo).spaceIdentities,
		async agents() {
			const blocks = await listBlocks(sessionId, fake.client);
			blocksAsAgentsListed.push(blocks.ok ? blocks.value.length : null);
			return {kind: 'agents', facts: new Map([['bot', RUNNING_AGENT]])};
		},
		async launchCommand() {
			const owned = await readBlockMetaMap(place, fake.client);
			ownedAsRailRestarts = owned.size;
			return 'pappardelle';
		},
		isTTY: false,
		confirm: async () => false,
		print(line) {
			printed.push(line);
		},
		now: () => new Date(1_700_000_000_000 + ticks * 100),
		async sleep() {
			ticks++;
			const blocks = await listBlocks(sessionId, fake.client);
			const newRail = blocks.ok ? blocks.value[0]?.block_id : undefined;
			if (newRail && newRail !== railBlockId) {
				marker = {
					pid: 201,
					cliPath: '/new/pappardelle',
					sha: 'new',
					paneId: newRail,
					startedAt: 1_700_000_009_000,
					backendEnv: null,
				};
			}
		},
	});

	// Non-TTY without --yes refuses.
	const refused = await tools.hardRestart!(false);
	expect(refused.kind).toBe('failed');
	expect(blocksAsAgentsListed).toEqual([]);

	// With --yes closes agent block and replaces the rail block.
	expect(await tools.hardRestart!(true)).toEqual({kind: 'restarted'});
	expect(printed.at(-1)).toBe(
		'On the Rex server at /run/rex-other.sock, ending 4 agent/companion blocks and restarting 1 TUI',
	);
	// Listed once it goes ahead, with the rail and the 4 blocks still up.
	expect(blocksAsAgentsListed).toEqual([5]);
	// The next TUI takes no space as running, the one this ran in included.
	expect(ownedAsRailRestarts).toBe(0);
	const blocksAfter = await listBlocks(sessionId, fake.client);
	expect(blocksAfter.ok).toBe(true);
	if (!blocksAfter.ok) return;
	expect(blocksAfter.value.map(b => b.block_id)).not.toContain(
		agentRes.value.block_id,
	);
	expect(blocksAfter.value.map(b => b.block_id)).not.toContain(railBlockId);
	expect(blocksAfter.value).toHaveLength(1);
	// The next TUI starts every space whose blocks closed, its own included,
	// but not the partner that was stopped.
	const taken = await daosFor('demo').restoredSpaces.take();
	expect(taken.sort()).toEqual(['DEMO-1', 'DEMO-2', 'bot']);
});

test('rexRailTools.panes lists placed panes across pappardelle-* sessions', async () => {
	const fake = fakeRex({windowCols: 180, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel('demo'),
	);
	const viewRes = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewRes.ok).toBe(true);
	if (!viewRes.ok) return;
	const win = findWindowOfBlock(viewRes.value, railBlockId);
	expect(blocksInWindow(win!).length).toBe(1);

	const tools = rexRailTools({
		client: fake.client,
		place: {server: null, sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => null}),
		restoredSpaces: () => unreachable('only a hard restart records spaces'),
		identities: () => unreachable('only a hard restart reads identities'),
		agents: () => unreachable('only a hard restart lists agents'),
		launchCommand: async () => 'pappardelle',
		isTTY: true,
		confirm: async () => true,
		print() {},
		now: () => new Date(),
		async sleep() {},
	});

	const listed = await tools.panes();
	expect(listed.kind).toBe('rows');
	if (listed.kind !== 'rows') return;
	const lines = listed.text.split('\n');
	expect(lines[0]).toBe('SESSION\tPANE\tTITLE\tRUNNING\tSTARTED AS');
	expect(lines[1]).toContain(`pappardelle-demo\t${railBlockId}`);
});

function makeFocusLogTools(
	client: RexClient,
	options: {
		now?: () => Date;
		sleep?: (ms: number) => Promise<void>;
	} = {},
) {
	return rexRailTools({
		client,
		place: {server: null, sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => null}),
		restoredSpaces: () => unreachable('only a hard restart records spaces'),
		identities: () => unreachable('only a hard restart reads identities'),
		agents: () => unreachable('only a hard restart lists agents'),
		launchCommand: async () => 'pappardelle',
		isTTY: true,
		confirm: async () => true,
		print() {},
		now: options.now ?? (() => new Date(1_700_000_000_000)),
		sleep: options.sleep ?? (async () => {}),
	});
}

async function setupTwoBlockSession() {
	const fake = fakeRex({windowCols: 180, windowRows: 50});
	const {sessionId, windowId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel('demo'),
	);
	const extraRes = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{label: 'agent · DEMO-1'},
		{sessionId},
	);
	if (!extraRes.ok) throw new Error('failed to create extra block');
	const otherId = extraRes.value.block_id;
	await fake.client.call(
		'session.move_block',
		{
			block_id: otherId,
			window_id: windowId,
			direction: 'horizontal',
			anchor_block_id: railBlockId,
		},
		{sessionId},
	);
	return {fake, sessionId, windowId, railBlockId, otherId};
}

test('rexRailTools.focusLog emits baseline immediately and pushes focus transitions without polling', async () => {
	const {fake, sessionId, railBlockId, otherId} = await setupTwoBlockSession();
	const timer = deferred();
	const sleepDurations: number[] = [];
	const lines: string[] = [];

	const tools = makeFocusLogTools(fake.client, {
		sleep(ms) {
			sleepDurations.push(ms);
			return timer.promise;
		},
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();

	// Baseline emitted immediately before the duration timer resolves.
	expect(lines).toHaveLength(1);
	expect(lines[0]).toBe(`22:13:20.000 pappardelle-demo:${railBlockId} | `);
	expect(sleepDurations).toEqual([5000]);

	// Push-driven focus change triggers a new line without any polling loop.
	await fake.client.call(
		'session.focus_block',
		{block_id: otherId},
		{sessionId},
	);
	await flushMicrotasks();
	expect(lines).toHaveLength(2);
	expect(lines[1]).toBe(`22:13:20.000 pappardelle-demo:${otherId} | `);
	expect(sleepDurations).toEqual([5000]);

	timer.resolve();
	expect(await run).toEqual({kind: 'done'});
});

test('rexRailTools.focusLog tracks client connect and disconnect and ignores lost clients', async () => {
	const {fake, sessionId, railBlockId} = await setupTwoBlockSession();
	const timer = deferred();
	const lines: string[] = [];

	let returnLostClient = false;
	const wrappedClient: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			callOptions?: {sessionId?: string; timeoutMs?: number},
		) {
			if (method === 'session.list_clients' && returnLostClient) {
				return succeeded({
					clients: [
						{client_id: 'c1', connection_state: 'connected'},
						{client_id: 'c2', connection_state: 'lost'},
					],
				} as T);
			}

			return fake.client.call<T>(method, args, callOptions);
		},
	};

	const tools = makeFocusLogTools(wrappedClient, {
		sleep: () => timer.promise,
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();
	expect(lines).toEqual([`22:13:20.000 pappardelle-demo:${railBlockId} | `]);

	fake.setClients([{client_id: 'c1', kind: 'app'}], 'client_joined');
	await flushMicrotasks();
	expect(lines).toHaveLength(2);
	expect(lines[1]).toBe(
		`22:13:20.000 pappardelle-demo:${railBlockId} | pappardelle-demo:1`,
	);

	// Lost clients do not increment the connected count.
	returnLostClient = true;
	fake.emitTopLevelEvent('client_changed', {});
	await flushMicrotasks();
	expect(lines).toHaveLength(2);

	returnLostClient = false;
	fake.setClients([], 'client_left');
	await flushMicrotasks();
	expect(lines).toHaveLength(3);
	expect(lines[2]).toBe(`22:13:20.000 pappardelle-demo:${railBlockId} | `);

	// Session-level client_connected also triggers a refresh.
	fake.setClients([{client_id: 'c3', kind: 'cli'}], 'client_changed');
	await flushMicrotasks();
	expect(lines).toHaveLength(4);
	expect(lines[3]).toContain(`pappardelle-demo:1`);
	expect(sessionId).toBeTruthy();

	timer.resolve();
	expect(await run).toEqual({kind: 'done'});
});

test('rexRailTools.focusLog falls back cleanly when session.list_clients fails', async () => {
	const {fake, railBlockId} = await setupTwoBlockSession();
	const lines: string[] = [];

	const wrappedClient: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			callOptions?: {sessionId?: string; timeoutMs?: number},
		) {
			if (method === 'session.list_clients') {
				return failed(
					reportedFailure({
						call: method,
						code: 'method_not_found',
						message: 'unsupported',
					}),
				);
			}

			return fake.client.call<T>(method, args, callOptions);
		},
	};

	const tools = makeFocusLogTools(wrappedClient);
	expect(await tools.focusLog(0.1, line => lines.push(line))).toEqual({
		kind: 'done',
	});
	expect(lines).toEqual([`22:13:20.000 pappardelle-demo:${railBlockId} | `]);
});

test('rexRailTools.focusLog deduplicates unchanged state and ignores block_event noise', async () => {
	const {fake, sessionId, railBlockId, otherId} = await setupTwoBlockSession();
	const timer = deferred();
	const lines: string[] = [];

	const tools = makeFocusLogTools(fake.client, {
		sleep: () => timer.promise,
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();
	expect(lines).toHaveLength(1);

	// Layout resize emits session_view_changed without changing focus or clients.
	fake.dragBorder(sessionId, 'horizontal', railBlockId, otherId, 0.3);
	await flushMicrotasks();
	expect(lines).toHaveLength(1);

	// Focusing the already-focused block produces no duplicate line.
	await fake.client.call(
		'session.focus_block',
		{block_id: railBlockId},
		{sessionId},
	);
	await flushMicrotasks();
	expect(lines).toHaveLength(1);

	// Unrelated block_event traffic does not even trigger a snapshot RPC.
	const callsBeforeNoise = fake.calls.length;
	fake.reportStatus(sessionId, railBlockId, [
		{id: '', state: 'running', updated_at: '2026-01-01T00:00:00Z'},
	]);
	await flushMicrotasks();
	expect(fake.calls.length).toBe(callsBeforeNoise);
	expect(lines).toHaveLength(1);

	timer.resolve();
	expect(await run).toEqual({kind: 'done'});
});

test('rexRailTools.focusLog coalesces concurrent event bursts without dropping final state', async () => {
	const {fake, sessionId, railBlockId, otherId} = await setupTwoBlockSession();
	const timer = deferred();
	const lines: string[] = [];

	let gateFirstRefresh: ReturnType<typeof deferred> | null = null;
	let listCalls = 0;
	const wrappedClient: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			callOptions?: {sessionId?: string; timeoutMs?: number},
		) {
			if (method === 'session.list') {
				listCalls++;
				// Pause the first event-triggered refresh (call #2) so burst events arrive mid-flight.
				if (listCalls === 2 && gateFirstRefresh) {
					await gateFirstRefresh.promise;
				}
			}

			return fake.client.call<T>(method, args, callOptions);
		},
	};

	const tools = makeFocusLogTools(wrappedClient, {
		sleep: () => timer.promise,
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();
	expect(lines).toHaveLength(1);

	gateFirstRefresh = deferred();
	await fake.client.call(
		'session.focus_block',
		{block_id: otherId},
		{sessionId},
	);
	await fake.client.call(
		'session.focus_block',
		{block_id: railBlockId},
		{sessionId},
	);
	await fake.client.call(
		'session.focus_block',
		{block_id: otherId},
		{sessionId},
	);

	// While refresh #1 is paused, no overlapping session.list was started.
	expect(listCalls).toBe(2);

	gateFirstRefresh.resolve();
	await flushMicrotasks(20);

	// Only one follow-up dirty pass ran, and the final state was emitted.
	expect(listCalls).toBe(3);
	expect(lines.at(-1)).toBe(`22:13:20.000 pappardelle-demo:${otherId} | `);

	timer.resolve();
	expect(await run).toEqual({kind: 'done'});
});

test('rexRailTools.focusLog reconnects once after stream drop and keeps logging', async () => {
	const {fake, sessionId, railBlockId, otherId} = await setupTwoBlockSession();
	const timer = deferred();
	const lines: string[] = [];

	const tools = makeFocusLogTools(fake.client, {
		sleep: () => timer.promise,
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();
	expect(lines).toHaveLength(1);

	// Change focus in the session directly while dropping the stream so the
	// reconnect resnapshot (not a later event) is what observes the new focus.
	const sess = fake.sessions.get(sessionId);
	if (sess?.windows[0]) sess.windows[0].focused_block_id = otherId;
	fake.dropStreams();
	await flushMicrotasks();
	expect(lines).toHaveLength(2);
	expect(lines[0]).toContain(`pappardelle-demo:${railBlockId}`);
	expect(lines[1]).toContain(`pappardelle-demo:${otherId}`);

	timer.resolve();
	expect(await run).toEqual({kind: 'done'});
});

test('rexRailTools.focusLog fails on a second stream drop before the deadline', async () => {
	const {fake} = await setupTwoBlockSession();
	const timer = deferred();
	const lines: string[] = [];

	const tools = makeFocusLogTools(fake.client, {
		sleep: () => timer.promise,
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();

	// First drop reconnects.
	fake.dropStreams();
	await flushMicrotasks();

	// Second drop fails immediately without waiting for the duration timer.
	fake.dropStreams();
	const outcome = await run;
	expect(outcome.kind).toBe('failed');
	if (outcome.kind === 'failed') {
		expect(outcome.reason).toContain('dropped');
	}
});

test('rexRailTools.focusLog closes its event stream cleanly when duration elapses', async () => {
	const {fake, sessionId, otherId} = await setupTwoBlockSession();
	const timer = deferred();
	const lines: string[] = [];
	let openStreams = 0;
	let closeCalls = 0;

	const wrappedClient: RexClient = {
		...fake.client,
		streamEvents(options, handlers) {
			openStreams++;
			const inner = fake.client.streamEvents(options, handlers);
			return {
				close() {
					closeCalls++;
					inner.close();
				},
			};
		},
	};

	const tools = makeFocusLogTools(wrappedClient, {
		sleep: () => timer.promise,
	});

	const run = tools.focusLog(5, line => lines.push(line));
	await flushMicrotasks();
	expect(openStreams).toBe(1);
	expect(closeCalls).toBe(0);

	timer.resolve();
	expect(await run).toEqual({kind: 'done'});
	expect(closeCalls).toBe(1);

	// Events after completion do not emit lines or call Rex.
	const callsAfterDone = fake.calls.length;
	await fake.client.call(
		'session.focus_block',
		{block_id: otherId},
		{sessionId},
	);
	await flushMicrotasks();
	expect(lines).toHaveLength(1);
	expect(fake.calls.length).toBe(callsAfterDone + 1);
});
