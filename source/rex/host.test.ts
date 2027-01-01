// Rex layout host tests: hostContract, dedicated `pappardelle-<repo>` session
// entry, in-place space switching (preserving rail width and skipping config
// reads), full companion grid + side splits, reconcile & companion width, drag
// detection, Rex floating-layer popups, and end-to-end tests against a live
// isolated Rex server.

import {rmSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	holdLockInParent,
	shortLockWaits,
} from '../../test/helpers/held-lock.ts';
import {
	DESKTOP_APP,
	PHONE_APP,
	fakeRex,
	type FakeRexClientInfo,
} from '../../test/helpers/fake-rex.ts';
import {
	hostContract,
	INPUTS,
	readySession,
	type HostHarness,
} from '../../test/helpers/host-contract.ts';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {
	stubbornCommand,
	writtenPid,
} from '../../test/helpers/stubborn-command.ts';
import {setTestEnv, teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {readStatus} from '../../test/helpers/tmux-status.ts';
import {spacesNamedBy} from '../../test/helpers/state.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import {until} from '../../test/helpers/wait.ts';
import type {ShowRequest, SpaceRef, StartPolicy} from '../backend-port.ts';
import {createBackend, readBackendEnv, readSettings} from '../backends.ts';
import {layoutInputs} from '../layout-plan.ts';
import {showSpace} from '../show-space.ts';
import type {TuiMarker} from '../tui-marker.ts';
import {
	dedicatedSessionLabel,
	listBlocks,
	REX_TERMINAL_FLAVOR,
} from './blocks.ts';
import {rexArray, type RexClient} from './client.ts';
import {failed, reportedFailure} from './failure.ts';
import {rexLayoutHost} from './host.ts';
import {
	blockRectIn,
	blocksInWindow,
	findSeparatingSplit,
	findWindowOfBlock,
	tiledLayer,
	type RexSessionView,
} from './layout-tree.ts';
import {floatingLayerBounds} from './popup.ts';
import {isPidAlive} from '../file-lock.ts';

const space: SpaceRef = {repo: 'rexrepo', key: 'REX-1'};

function startingRequest(label = 'agent · REX-1'): ShowRequest {
	const cwd = tempDir('rexhost-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd, env: {}},
		}),
	};
	return {
		label,
		start: async () => ({
			agent: start,
			companion: start,
			title: () => label,
		}),
	};
}

async function railWindow(
	client: RexClient,
	sessionId: string,
	railBlockId: string,
) {
	const view = await client.call<RexSessionView>('session.view', undefined, {
		sessionId,
	});
	if (!view.ok) throw new Error(view.failure.message);
	return findWindowOfBlock(view.value, railBlockId)!;
}

function failingRequest(): ShowRequest {
	const refused: StartPolicy = {
		kind: 'start',
		prepare: async () => ({kind: 'failed', reason: 'no profile nosuch'}),
	};
	return {
		start: async () => ({
			agent: refused,
			companion: refused,
			title: () => 'agent · REX-2',
		}),
	};
}

function agentOnlyRequest(): ShowRequest {
	const started = startingRequest();
	return {
		start: async () => ({
			...(await started.start()),
			companion: {
				kind: 'start',
				prepare: async () => ({kind: 'failed', reason: 'no companion'}),
			},
		}),
	};
}

async function rexBackendOn(
	client: RexClient,
	envOverrides: Record<string, string>,
	marker: TuiMarker | null = null,
) {
	return createBackend('rex', {
		settings: await readSettings(envOverrides),
		checkout: {repoName: 'repo'},
		spaces: spacesNamedBy({
			get: () => unreachable('rex names blocks by label'),
			list: () => unreachable('rex names blocks by label'),
		}),
		tuiMarker: {read: () => marker},
		tmux: {
			inner: () => unreachable('rex runs no tmux'),
			outer: () => unreachable('rex runs no tmux'),
			status: readStatus(),
		},
		connectCore: () => unreachable('rex runs no herdr-core'),
		herdr: async () => unreachable('no herdr'),
		herdrApp: async () => unreachable('no Herdr window'),
		rex: client,
	});
}

// ---- Standard host contract ----

hostContract('rex', async (): Promise<HostHarness> => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	return {
		session: await readySession(backend.layout),
		runtime: backend.runtime,
		space,
		request: startingRequest(),
		viewerTargets: () =>
			fake.calls.filter(call => call.method === 'session.move_block').length,
	};
});

// ---- Host capabilities & dedicated session entry ----

const LAUNCH = {
	command: 'pappardelle',
	cwd: '/',
	repo: 'rexrepo',
	laidOut: true,
	resumeReport: null,
};

test('rex host lays out in the session holding REX_BLOCK when REX_SESSION is unset', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {REX_BLOCK: railBlockId});
	await readySession(backend.layout);
	expect(
		fake.calls.some(
			c => c.method === 'session.view' && c.sessionId === sessionId,
		),
	).toBe(true);
});

test('rex host advertises floating popups, prompt-in-popup, and native borders', async () => {
	const fake = fakeRex();
	const backend = await rexBackendOn(fake.client, {});
	expect(backend.layout.popupAvailable()).toBe(true);
	expect(backend.layout.promptInPopup).toBe(true);
	expect(backend.layout.nativeBorders).toBe(true);
});

test('dedicated session: creates pappardelle-<repo>, focuses via Remote Control when allowed, else prints hint', async () => {
	const clients: FakeRexClientInfo[] = [
		{client_id: 'client:app1', kind: 'app', allowPerform: true},
	];
	const fake = fakeRex({clients});
	const backend = await rexBackendOn(fake.client, {});

	expect(await backend.layout.enter(LAUNCH)).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	const dedicated = [...fake.sessions.values()].find(
		s => s.label === 'pappardelle-rexrepo',
	);
	expect(dedicated).toBeDefined();
	expect(dedicated!.windows).toHaveLength(1);
	expect(
		fake.calls.some(
			c =>
				c.method === 'client.perform' &&
				(c.args as {action?: string})?.action === 'session.select',
		),
	).toBe(true);

	// Inside the dedicated session itself, enter returns inside.
	const railBlockId = [...dedicated!.blocks.keys()][0]!;
	const insideDedicated = await rexBackendOn(fake.client, {
		REX_SESSION: dedicated!.session_id,
		REX_BLOCK: railBlockId,
	});
	expect(await insideDedicated.layout.enter(LAUNCH)).toEqual({kind: 'inside'});

	// Rex releases that set only REX_BLOCK still count as inside, rather than
	// opening another window that launches another TUI.
	const windowsBefore = dedicated!.windows.length;
	const insideByBlock = await rexBackendOn(fake.client, {
		REX_BLOCK: railBlockId,
	});
	expect(await insideByBlock.layout.enter(LAUNCH)).toEqual({kind: 'inside'});
	expect(dedicated!.windows).toHaveLength(windowsBefore);

	// With Remote Control disabled, prints a fallback message and still delegates.
	const lockedFake = fakeRex({
		clients: [{client_id: 'client:app1', kind: 'app', allowPerform: false}],
	});
	const printed: string[] = [];
	const {rex: lockedPlace} = await readBackendEnv({});
	const {runtime: lockedRuntime} = await rexBackendOn(lockedFake.client, {});
	const host = rexLayoutHost({
		place: lockedPlace,
		runtime: lockedRuntime,
		client: lockedFake.client,
		tuiMarker: {read: () => null},
		stateDb: '/state.db',
		print: line => printed.push(line),
	});
	expect(await host.enter(LAUNCH)).toEqual({kind: 'delegated', exitCode: 0});
	expect(printed.join('\n')).toContain('pappardelle-rexrepo');
});

test('a relaunch after a Rex restart closes the shell Rex restored in the old rail, instead of leaving a second rail window', async () => {
	const fake = fakeRex();
	const backend = await rexBackendOn(fake.client, {});
	await backend.layout.enter(LAUNCH);
	const dedicated = [...fake.sessions.values()].find(
		s => s.label === 'pappardelle-rexrepo',
	)!;
	const [oldRail] = dedicated.blocks.keys();

	fake.restartServer();
	expect(await backend.layout.enter(LAUNCH)).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	expect(dedicated.windows).toHaveLength(1);
	expect(dedicated.blocks.has(oldRail!)).toBe(false);
	expect(dedicated.blocks.size).toBe(1);
});

test('the rail reports itself to Rex, and a launcher that hands over to it does not', async () => {
	const fake = fakeRex();
	const written: string[] = [];
	const hostOn = async (env: Record<string, string>) => {
		const {rex: place} = await readBackendEnv(env);
		const {runtime} = await rexBackendOn(fake.client, env);
		return rexLayoutHost({
			place,
			runtime,
			client: fake.client,
			tuiMarker: {read: () => null},
			stateDb: '/state.db',
			print() {},
			write: sequence => written.push(sequence),
		});
	};
	const launch = {...LAUNCH, resumeReport: '<report>'};

	const launcher = await hostOn({});
	expect(await launcher.enter(launch)).toEqual({
		kind: 'delegated',
		exitCode: 0,
	});
	expect(written).toEqual([]);

	const dedicated = [...fake.sessions.values()].find(
		s => s.label === 'pappardelle-rexrepo',
	)!;
	const [railBlockId] = dedicated.blocks.keys();
	const rail = await hostOn({
		REX_SESSION: dedicated.session_id,
		REX_BLOCK: railBlockId!,
	});
	expect(await rail.enter(launch)).toEqual({kind: 'inside'});
	expect(written).toEqual(['<report>']);
});

// ---- Fast in-place space switching, message blocks, and clean close ----

test('in-place space swap preserves rail width, skips request.start() for warm spaces, and keeps rail focused', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	const other: SpaceRef = {repo: space.repo, key: 'REX-2'};
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	const view1 = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(view1.ok).toBe(true);
	if (!view1.ok) return;
	const railRectBefore = blockRectIn(
		tiledLayer(findWindowOfBlock(view1.value, railBlockId)!)?.layout,
		railBlockId,
	);

	// Track resize_pane calls during the swap — in-place swap should need zero!
	const resizesBefore = fake.calls.filter(
		c => c.method === 'session.resize_pane',
	).length;
	expect(await session.show(other, startingRequest())).toEqual({kind: 'shown'});
	const resizesAfter = fake.calls.filter(
		c => c.method === 'session.resize_pane',
	).length;
	expect(resizesAfter).toBe(resizesBefore);

	// Switching back to warm `space` skips `request.start()` completely.
	let startCalled = false;
	const warmRequest: ShowRequest = {
		label: 'agent · REX-1',
		async start() {
			startCalled = true;
			return startingRequest().start();
		},
	};
	expect(await session.show(space, warmRequest)).toEqual({kind: 'shown'});
	expect(startCalled).toBe(false);

	// Rail rect never shifted and rail stayed focused.
	const view2 = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	const win = view2.ok ? findWindowOfBlock(view2.value, railBlockId) : null;
	const railRectAfter = blockRectIn(tiledLayer(win!)?.layout, railBlockId);
	expect(railRectAfter).toEqual(railRectBefore);
	expect(win?.focused_block_id).toBe(railBlockId);
	expect(blocksInWindow(win!).length).toBe(3);

	// Both spaces stay live; REX-1 shown, REX-2 detached.
	const live = await backend.runtime.liveSpaces(space.repo);
	expect(live.kind === 'live' && [...live.keys].sort()).toEqual([
		'REX-1',
		'REX-2',
	]);
	const list1 = await backend.runtime.companionPanes.list(space);
	const list2 = await backend.runtime.companionPanes.list(other);
	expect(list1.kind === 'panes' && list1.panes[0]?.shown).toBe(true);
	expect(list2.kind === 'panes' && list2.panes[0]?.shown).toBe(false);

	// Relaunching the rail detaches REX-1 without killing any space block and
	// places a fresh focused rail block beside the old one.
	expect(await session.relaunch('pappardelle')).toEqual({kind: 'rerun'});
	const viewAfter = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	const winAfter = viewAfter.ok
		? findWindowOfBlock(viewAfter.value, railBlockId)
		: null;
	const placedAfter = blocksInWindow(winAfter!).map(b => b.block_id);
	expect(placedAfter).toHaveLength(2);
	expect(placedAfter).toContain(railBlockId);
	expect(winAfter?.focused_block_id).not.toBe(railBlockId);
	const liveAfter = await backend.runtime.liveSpaces(space.repo);
	expect(liveAfter.kind === 'live' && [...liveAfter.keys].sort()).toEqual([
		'REX-1',
		'REX-2',
	]);
});

test('a switch between running spaces is one batch, and no arriving pane gets a width but its final one', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	const other: SpaceRef = {repo: space.repo, key: 'REX-2'};
	for (const [shown, split] of [
		[space, 'down'],
		[other, 'right'],
	] as const) {
		await session.show(shown, startingRequest(`agent · ${shown.key}`));
		await backend.runtime.companionPanes.run(shown, `logs-${shown.key}`, {
			command: 'cat',
			split,
			size: '25%',
			origin: 'request',
		});
		await session.syncSplits(
			shown,
			await backend.runtime.companionPanes.list(shown),
		);
	}

	const state = fake.sessions.get(sessionId)!;
	const leaving = new Set(
		blocksInWindow(await railWindow(fake.client, sessionId, railBlockId)).map(
			block => block.block_id,
		),
	);
	const widths = new Map<string, Set<number>>();
	const stream = fake.client.streamEvents(
		{sessionId},
		{
			onEvent() {
				// Reading the view gives the panes their sizes, as the app does.
				void fake.client.call('session.view', undefined, {sessionId});
				for (const block of state.blocks.values()) {
					if (block.placement !== 'placed' || leaving.has(block.block_id))
						continue;
					widths.set(
						block.block_id,
						(widths.get(block.block_id) ?? new Set()).add(block.cols),
					);
				}
			},
			onEnd() {},
		},
	);

	const writes = layoutCallsSince(fake);
	const batchesBefore = fake.batches.length;
	// REX-1 has a companion width of its own.
	const layout = layoutInputs(null, 2, 60);
	expect(
		await session.show(space, {...startingRequest('agent · REX-1'), layout}),
	).toEqual({kind: 'shown'});
	await session.reconcile(false, layout);
	stream.close();

	const batches = fake.batches.slice(batchesBefore);
	expect(batches).toEqual([
		[
			// The companion border goes where REX-1 has it.
			'session.resize_pane',
			// The agent takes the old one's place.
			'session.move_block',
			'session.detach_block',
			// The old split goes, and the new one is placed.
			'session.detach_block',
			'session.move_block',
			// The companion's main pane takes the old one's place.
			'session.move_block',
			'session.detach_block',
		],
	]);
	expect(writes()).toEqual(batches[0]!);

	expect(widths.size).toBe(3);
	for (const [blockId, seen] of widths)
		expect([...seen]).toEqual([state.blocks.get(blockId)!.cols]);
	const shown = await railWindow(fake.client, sessionId, railBlockId);
	expect(new Set(blocksInWindow(shown).map(block => block.label))).toEqual(
		new Set(['🍝 rexrepo', 'agent · REX-1', 'companion', 'logs-REX-1']),
	);
});

test('a pane that closes under a switch does not leave the old space recorded as shown', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	let closing: string | null = null;
	const backend = await rexBackendOn(
		{
			...fake.client,
			async callInOrder(calls, options) {
				const detach = calls.findIndex(
					call =>
						call.method === 'session.detach_block' &&
						call.args?.['block_id'] === closing,
				);
				if (detach === -1) return fake.client.callInOrder(calls, options);
				const made = await fake.client.callInOrder(
					calls.slice(0, detach),
					options,
				);
				fake.exitBlock(sessionId, closing!);
				fake.sessions.get(sessionId)!.blocks.delete(closing!);
				closing = null;
				return [
					...made,
					...(await fake.client.callInOrder([calls[detach]!], options)),
				];
			},
		},
		{REX_SESSION: sessionId, REX_BLOCK: railBlockId},
	);
	const session = await readySession(backend.layout);
	const other: SpaceRef = {repo: space.repo, key: 'REX-2'};
	await session.show(other, startingRequest('agent · REX-2'));
	await session.show(space, startingRequest());
	closing = [...fake.sessions.get(sessionId)!.blocks.values()].find(
		block => block.label === 'agent · REX-1',
	)!.block_id;

	expect(await session.show(other, startingRequest('agent · REX-2'))).toEqual({
		kind: 'shown',
	});
	const pass = await session.reconcile(false, INPUTS);
	expect(pass.kind === 'reconciled' && pass.rebuilt).toBe(false);
	expect(await session.focus('agent')).toEqual({kind: 'done'});
	const window = await railWindow(fake.client, sessionId, railBlockId);
	expect(
		fake.sessions.get(sessionId)!.blocks.get(window.focused_block_id!)?.label,
	).toBe('agent · REX-2');
});

test('a switch that fails before the old splits are out still lets them be closed', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	let refuse = false;
	const backend = await rexBackendOn(
		{
			...fake.client,
			async callInOrder(calls, options) {
				if (!refuse) return fake.client.callInOrder(calls, options);
				refuse = false;
				return [
					failed(
						reportedFailure({
							call: calls[0]!.method,
							code: 'conflict',
							message: 'too many blocks',
						}),
					),
				];
			},
		},
		{REX_SESSION: sessionId, REX_BLOCK: railBlockId},
	);
	const session = await readySession(backend.layout);
	const other: SpaceRef = {repo: space.repo, key: 'REX-2'};
	await session.show(other, startingRequest('agent · REX-2'));
	await session.show(space, startingRequest());
	await backend.runtime.companionPanes.run(space, 'logs', {
		command: 'cat',
		split: 'down',
		origin: 'request',
	});
	await session.syncSplits(
		space,
		await backend.runtime.companionPanes.list(space),
	);

	refuse = true;
	const refused = await session.show(other, startingRequest('agent · REX-2'));
	expect(refused.kind).toBe('failed');
	await session.closeSplits();
	const window = await railWindow(fake.client, sessionId, railBlockId);
	expect(new Set(blocksInWindow(window).map(block => block.label))).toEqual(
		new Set(['🍝 rexrepo', 'agent · REX-1', 'companion']),
	);
});

test('a split that cannot be placed leaves the rest of the switch as it is', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(
		{
			...fake.client,
			async callInOrder(calls, options) {
				const broken = calls.findIndex(
					call =>
						call.method === 'session.move_block' &&
						fake.sessions
							.get(sessionId)!
							.blocks.get(String(call.args?.['block_id']))?.label === 'logs',
				);
				if (broken === -1) return fake.client.callInOrder(calls, options);
				return [
					...(await fake.client.callInOrder(calls.slice(0, broken), options)),
					failed(
						reportedFailure({
							call: 'session.move_block',
							code: 'conflict',
							message: 'too many blocks',
						}),
					),
				];
			},
		},
		{REX_SESSION: sessionId, REX_BLOCK: railBlockId},
	);
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	await backend.runtime.companionPanes.run(space, 'logs', {
		command: 'cat',
		split: 'down',
		origin: 'request',
	});
	await session.show(
		{repo: space.repo, key: 'REX-2'},
		startingRequest('agent · REX-2'),
	);

	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	const shown = await railWindow(fake.client, sessionId, railBlockId);
	expect(new Set(blocksInWindow(shown).map(block => block.label))).toEqual(
		new Set(['🍝 rexrepo', 'agent · REX-1', 'companion']),
	);
});

test('a space started as it is shown is titled from the config its start read', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	// The label comes from the config the last start read; this start read a
	// newer one that switched the agent profile.
	const started = startingRequest();
	const request: ShowRequest = {
		label: 'codex · REX-1',
		async start() {
			return {...(await started.start()), title: () => 'claude · REX-1'};
		},
	};
	expect(await session.show(space, request)).toEqual({kind: 'shown'});

	const listed = await fake.client.call<{blocks: Array<{label?: string}>}>(
		'session.list_blocks',
		undefined,
		{sessionId},
	);
	expect(listed.ok).toBe(true);
	if (!listed.ok) return;
	const labels = listed.value.blocks.map(block => block.label);
	expect(labels).toContain('claude · REX-1');
	expect(labels).not.toContain('codex · REX-1');
});

test('failing space and missing companion show message blocks and clean them up on next show', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	await session.show(space, startingRequest());
	const failedShow = await showSpace(
		session,
		{repo: space.repo, key: 'REX-FAIL'},
		failingRequest(),
	);
	expect(failedShow.kind).toBe('failed');
	const list1 = await backend.runtime.companionPanes.list(space);
	expect(list1.kind === 'panes' && list1.panes[0]?.shown).toBe(false);

	// Missing companion shows message block in companion slot.
	const agentOnly: SpaceRef = {repo: space.repo, key: 'REX-ONLY'};
	expect(await session.show(agentOnly, agentOnlyRequest())).toEqual({
		kind: 'shown',
	});
	const s = fake.sessions.get(sessionId)!;
	expect(
		[...s.blocks.values()].some(
			b => b.label === 'companion' && b.placement === 'placed',
		),
	).toBe(true);

	// Next full space show removes all temporary message blocks (only 3 blocks placed + detached spaces).
	const blockCountWithMessage = s.blocks.size;
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(s.blocks.size).toBe(blockCountWithMessage - 1);
});

// ---- Companion splits (grid + side splits) & reconcile & drag ----

test('companion splits place side splits and grid panes, reconcile resizes and detects drags', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	expect(session.companionWidth).toEqual({kind: 'adjustable'});

	await session.show(space, startingRequest());
	await backend.runtime.companionPanes.run(space, 'logs', {
		command: 'cat',
		split: 'down',
		size: '25%',
		origin: 'request',
	});
	await backend.runtime.companionPanes.run(space, 'app', {
		command: 'cat',
		split: 'right',
		origin: 'request',
	});
	const listing = await backend.runtime.companionPanes.list(space);
	expect(await session.syncSplits(space, listing)).toEqual({kind: 'applied'});

	// Rail + agent + main + 2 splits = 5 placed blocks, all with clean human labels.
	const view = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	const win = view.ok ? findWindowOfBlock(view.value, railBlockId)! : null;
	expect(win?.label).toBe('🍝 rexrepo');
	expect(blocksInWindow(win!).length).toBe(5);
	const labels = blocksInWindow(win!)
		.map(b => b.label ?? '')
		.sort((a, b) => a.localeCompare(b));
	expect(labels).toEqual([
		'🍝 rexrepo',
		'agent · REX-1',
		'app',
		'companion',
		'logs',
	]);

	// Reconcile with custom companion width resizes borders and reports companionColumns.
	const wideInputs = layoutInputs(null, 1, 90);
	const rec = await session.reconcile(false, wideInputs);
	expect(rec.kind).toBe('reconciled');
	if (rec.kind === 'reconciled') {
		expect(rec.companionColumns).not.toBeNull();
		expect(rec.rebuilt).toBe(false);
	}

	// Repeated reconcile with identical inputs must not loop-resize borders.
	const resizesBeforeRepeat = fake.calls.filter(
		c => c.method === 'session.resize_pane',
	).length;
	const rec2 = await session.reconcile(false, wideInputs);
	expect(rec2.kind).toBe('reconciled');
	const resizesAfterRepeat = fake.calls.filter(
		c => c.method === 'session.resize_pane',
	).length;
	expect(resizesAfterRepeat).toBe(resizesBeforeRepeat);

	// Simulate user dragging the agent/companion border -> watch emits drag(key, cols).
	const drags: Array<{key: string; cols: number}> = [];
	const stop = session.watch({
		focus() {},
		resync() {},
		drag(key, cols) {
			drags.push({key, cols});
		},
	});
	const s = fake.sessions.get(sessionId)!;
	const agentBlk = [...s.blocks.values()].find(
		b => b.label === 'agent · REX-1',
	)!;
	const compBlk = [...s.blocks.values()].find(b => b.label === 'companion')!;
	fake.dragBorder(
		sessionId,
		'horizontal',
		agentBlk.block_id,
		compBlk.block_id,
		0.3,
	);
	await until(() => drags.length > 0);
	expect(drags[0]!.key).toBe(space.key);
	expect(drags[0]!.cols).toBeGreaterThan(0);
	stop();

	// A window narrower than tmux's stacking threshold stays side by side in
	// Rex, dropping the companion that no longer fits.
	fake.resizeWindow(70, 40);
	const narrow = await session.reconcile(false, INPUTS);
	expect(narrow.kind).toBe('reconciled');
	if (narrow.kind === 'reconciled') {
		expect(narrow.plan.stacked).toBe(false);
		expect(narrow.companionColumns).toBeNull();
	}
});

test('reconcile and syncSplits re-place companion splits when the grid flips between vertical and horizontal', async () => {
	// 220x45 window: default companion width (~70) is < 2*45 (90), so 2 grid
	// panes stack vertically; widening companion to 120 (> 90) flips to 2x1
	// horizontal. Reconcile must re-place instead of calling resize_pane with a
	// horizontal split on vertically-split blocks (which Rex rejects with 400).
	const fake = fakeRex({windowCols: 260, windowRows: 45});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(
		await session.reconcile(false, layoutInputs(null, 2, 70)),
	).toMatchObject({kind: 'reconciled'});

	const added = await backend.runtime.companionPanes.run(space, 'browser', {
		command: 'sleep 60',
		split: 'down',
		origin: 'request',
	});
	expect(added.kind).toBe('created');
	const listing = await backend.runtime.companionPanes.list(space);
	expect(await session.syncSplits(space, listing)).toEqual({kind: 'applied'});

	const s = fake.sessions.get(sessionId)!;
	const compBlk = [...s.blocks.values()].find(b => b.label === 'companion')!;
	const splitBlk = [...s.blocks.values()].find(b => b.label === 'browser')!;
	const currentLayout = async () => {
		const v = await fake.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		return v.ok
			? tiledLayer(findWindowOfBlock(v.value, railBlockId)!)?.layout
			: null;
	};

	// Initially vertical (70 < 2*45).
	expect(
		findSeparatingSplit(
			await currentLayout(),
			'vertical',
			compBlk.block_id,
			splitBlk.block_id,
		),
	).not.toBeNull();

	// Widen companion to 120 -> grid flips 1x2 vertical -> 2x1 horizontal.
	const widened = await session.reconcile(false, layoutInputs(null, 2, 120));
	expect(widened).toMatchObject({kind: 'reconciled'});
	if (widened.kind === 'reconciled') {
		expect(widened.companionColumns).toBeGreaterThanOrEqual(115);
	}

	expect(
		findSeparatingSplit(
			await currentLayout(),
			'horizontal',
			compBlk.block_id,
			splitBlk.block_id,
		),
	).not.toBeNull();

	// Narrow window so companion area drops back below 2*height without
	// reconciling first -> syncSplits on the samePlaced path must also re-place
	// cleanly instead of calling resize_pane in the wrong direction.
	fake.resizeWindow(140, 50);
	expect(await session.syncSplits(space, listing)).toEqual({kind: 'applied'});
	expect(
		findSeparatingSplit(
			await currentLayout(),
			'vertical',
			compBlk.block_id,
			splitBlk.block_id,
		),
	).not.toBeNull();
	const narrowed = await session.reconcile(false, layoutInputs(null, 2, 70));
	expect(narrowed).toMatchObject({kind: 'reconciled'});
});

test('the Rex host never asks for a status resync, when a client connects or the rail resizes', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	const focused: boolean[] = [];
	let resyncs = 0;
	teardown(
		session.watch({
			focus(isFocused) {
				focused.push(isFocused);
			},
			resync() {
				resyncs++;
			},
		}),
	);
	await until(() => focused.length > 0);

	// The host reads the view again when a client connects, so the focus
	// change shows that it has handled the event.
	fake.sessions.get(sessionId)!.windows[0]!.focused_block_id = 'block:other';
	// Every `rex capture` and `rex events` on the session raises this.
	fake.emitSessionEvent(sessionId, 'client_connected', {
		client_id: 'client:cli',
	});
	await until(() => focused.at(-1) === false);
	process.stdout.emit('resize');
	expect(resyncs).toBe(0);
});

test('the Rex host follows the session again after its event stream ends, catching up on what it missed', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const env = await readBackendEnv({
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const {runtime} = await rexBackendOn(fake.client, {});
	const host = rexLayoutHost({
		place: env.rex,
		runtime,
		client: fake.client,
		tuiMarker: {read: () => null},
		stateDb: '/state.db',
		resubscribeMs: 10,
	});
	const session = await readySession(host);
	const focused: boolean[] = [];
	let resyncs = 0;
	teardown(
		session.watch({
			focus(isFocused) {
				focused.push(isFocused);
			},
			resync() {
				resyncs++;
			},
		}),
	);
	await until(() => focused.length > 0);

	fake.dropStreams();
	const win = fake.sessions.get(sessionId)!.windows[0]!;
	win.focused_block_id = 'block:other';
	await until(() => resyncs > 0);
	// The new stream's first event, which the host reads the view again on.
	fake.emitSessionEvent(sessionId, 'block_created', {block_id: 'block:x'});
	await until(() => focused.at(-1) === false);
	expect(resyncs).toBe(1);

	win.focused_block_id = railBlockId;
	fake.emitSessionEvent(sessionId, 'client_connected', {
		client_id: 'client:app',
	});
	await until(() => focused.at(-1) === true);
	expect(focused).toEqual([true, false, true]);
});

test('reconcile ignores stale pre-split rail width and converges immediately once GUI resizes', async () => {
	const fake = fakeRex({windowCols: 300, windowRows: 80});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	let railColsOverride: number | null = null;
	const client: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			options?: {sessionId?: string; timeoutMs?: number},
		) {
			const res = await fake.client.call<T>(method, args, options);
			if (
				res.ok &&
				method === 'com.superlogical.terminal.size' &&
				args?.['block_id'] === railBlockId &&
				railColsOverride !== null
			) {
				const patched = {
					...(res.value as Record<string, unknown>),
					columns: railColsOverride,
					owner: 'client:gui',
				};
				return {ok: true, value: patched as T};
			}

			return res;
		},
	};
	const backend = await rexBackendOn(client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	await session.show(space, startingRequest());

	// Simulate a stale pre-split rail size (still 300 cols before Rex GUI
	// sends the post-split resize). Reconcile must NOT slam ratio to MIN_RATIO.
	railColsOverride = 300;
	await session.reconcile(false, INPUTS);
	const viewAfterStale = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewAfterStale.ok).toBe(true);
	if (!viewAfterStale.ok) return;
	const winAfterStale = findWindowOfBlock(viewAfterStale.value, railBlockId)!;
	const ratioAfterStale =
		winAfterStale.layers?.find(l => l.kind === 'tiled')?.layout?.split?.ratio ??
		0;
	expect(ratioAfterStale).toBeGreaterThan(0.1);

	// Now simulate Rex GUI reporting 35 cols (5 cols under plan.listWidth=40
	// due to pane chrome) at the exact nominal ratio. Reconcile must apply the
	// delta correction immediately rather than waiting for another space to open.
	railColsOverride = 35;
	await session.reconcile(false, INPUTS);
	const viewAfterChrome = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewAfterChrome.ok).toBe(true);
	if (!viewAfterChrome.ok) return;
	const winAfterChrome = findWindowOfBlock(viewAfterChrome.value, railBlockId)!;
	const ratioAfterChrome =
		winAfterChrome.layers?.find(l => l.kind === 'tiled')?.layout?.split
			?.ratio ?? 0;
	expect(ratioAfterChrome).toBeGreaterThan(ratioAfterStale + 0.01);
});

test('reconcile before show applies stored companion width when agent and companion stayed in the window across a TUI restart', async () => {
	const fake = fakeRex({windowCols: 240, windowRows: 60});
	const {sessionId, railBlockId: oldRailBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const oldBackend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: oldRailBlockId,
	});
	const oldSession = await readySession(oldBackend.layout);
	await oldSession.show(space, startingRequest());

	// Put the agent/companion border at a narrow companion ratio (~24 cols).
	const s = fake.sessions.get(sessionId)!;
	const agentBlk = [...s.blocks.values()].find(
		b => b.label === 'agent · REX-1',
	)!;
	const compBlk = [...s.blocks.values()].find(b => b.label === 'companion')!;
	fake.dragBorder(
		sessionId,
		'horizontal',
		agentBlk.block_id,
		compBlk.block_id,
		0.88,
	);

	// Simulate a Rex TUI restart: a new rail block replaces the old one while
	// agent and companion remain placed in the window.
	const newRail = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{flavor: 'terminal', label: 'rail'},
		{sessionId},
	);
	if (!newRail.ok) throw new Error('new_block failed');
	const newRailBlockId = newRail.value.block_id;
	await fake.client.call(
		'session.move_block',
		{
			block_id: newRailBlockId,
			anchor_block_id: oldRailBlockId,
			direction: 'horizontal',
			ratio: 0.5,
		},
		{sessionId},
	);
	await fake.client.call(
		'block.close',
		{block_id: oldRailBlockId},
		{sessionId},
	);

	const newBackend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: newRailBlockId,
	});
	const newSession = await readySession(newBackend.layout);

	// App startup order: reconcile runs with stored width 138 before show().
	await newSession.reconcile(false, layoutInputs(null, 1, 138));
	await newSession.show(space, startingRequest());

	const view = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(view.ok).toBe(true);
	if (!view.ok) return;
	const win = findWindowOfBlock(view.value, newRailBlockId)!;
	const tiled = win.layers?.find(l => l.kind === 'tiled')?.layout;
	// Right side is ~200 cols; companion width 138 gives agent/right ≈ 60/198 ≈ 0.30,
	// so companion takes ~70% of the right side (~138 cols), not ~24 cols.
	const compRect = tiled?.split?.after?.split?.after?.rect;
	expect(compRect).toBeDefined();
	const compCols = Math.round((compRect?.[2] ?? 0) * 240);
	expect(compCols).toBeGreaterThanOrEqual(130);
	expect(compCols).toBeLessThanOrEqual(146);
});

test('restarted Rex rail with stale 80x24 size in a narrow slot uses settled leaves, and client_connected triggers relayout', async () => {
	const fake = fakeRex({windowCols: 240, windowRows: 60});
	const {sessionId, railBlockId: oldRailBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const oldBackend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: oldRailBlockId,
	});
	const oldSession = await readySession(oldBackend.layout);
	await oldSession.show(space, startingRequest());

	// Create a restarted rail block next to oldRail (narrow ~0.08 slot) before
	// oldRail closes, and simulate it still reporting stale 80x24 with an owner.
	const newRail = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{flavor: 'terminal', label: 'rail'},
		{sessionId},
	);
	if (!newRail.ok) throw new Error('new_block failed');
	const newRailBlockId = newRail.value.block_id;
	await fake.client.call(
		'session.move_block',
		{
			block_id: newRailBlockId,
			anchor_block_id: oldRailBlockId,
			direction: 'horizontal',
			ratio: 0.5,
		},
		{sessionId},
	);

	const staleRailClient: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			options?: {sessionId?: string; timeoutMs?: number},
		) {
			const res = await fake.client.call<T>(method, args, options);
			if (
				res.ok &&
				method === 'com.superlogical.terminal.size' &&
				args?.['block_id'] === newRailBlockId
			) {
				const patched = {
					...(res.value as Record<string, unknown>),
					columns: 80,
					rows: 24,
					owner: 'client:gui',
				};
				return {ok: true, value: patched as T};
			}

			return res;
		},
	};

	const newBackend = await rexBackendOn(staleRailClient, {
		REX_SESSION: sessionId,
		REX_BLOCK: newRailBlockId,
	});
	const newSession = await readySession(newBackend.layout);

	// Reconcile with stored companion width 138 must not compute cols=1000 from
	// stale 80/0.08 rail size and squish companion down to ~25 cols.
	const rec = await newSession.reconcile(false, layoutInputs(null, 1, 138));
	expect(rec.kind).toBe('reconciled');
	if (rec.kind === 'reconciled') {
		expect(rec.plan.stacked).toBe(false);
		if (!rec.plan.stacked) {
			// In a 240-col window with list=40 and companion=138, agent is ~60 (not ~820!).
			expect(rec.plan.agentWidth).toBeLessThan(120);
		}
	}

	// client_connected should trigger relayout so a session started detached
	// re-applies its stored width once a real-sized client attaches.
	let relayouts = 0;
	const stop = newSession.watch({
		focus() {},
		resync() {},
		relayout() {
			relayouts++;
		},
	});
	fake.emitSessionEvent(sessionId, 'client_connected', {});
	await until(() => relayouts > 0);
	stop();
});

test('session_view_changed overlapping with reconcile does not emit a false drag', async () => {
	const fake = fakeRex({windowCols: 240, windowRows: 60});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);

	let pauseNextSizeRead = false;
	let releaseSizeRead!: () => void;
	let sizeReadPaused!: () => void;
	const paused = new Promise<void>(resolve => {
		sizeReadPaused = resolve;
	});
	const gate = new Promise<void>(resolve => {
		releaseSizeRead = resolve;
	});

	const racingClient: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			options?: {sessionId?: string; timeoutMs?: number},
		) {
			if (pauseNextSizeRead && method === 'com.superlogical.terminal.size') {
				pauseNextSizeRead = false;
				sizeReadPaused();
				await gate;
			}

			return fake.client.call<T>(method, args, options);
		},
	};

	const backend = await rexBackendOn(racingClient, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());

	const drags: Array<{key: string; cols: number}> = [];
	const stop = session.watch({
		focus() {},
		resync() {},
		drag(key, cols) {
			drags.push({key, cols});
		},
	});

	// Trigger an external session_view_changed and pause inspectExternalViewChange
	// while it measures the pre-reconcile layout.
	const s = fake.sessions.get(sessionId)!;
	pauseNextSizeRead = true;
	s.revision++;
	fake.emitSessionEvent(sessionId, 'session_view_changed', {
		revision: s.revision,
	});
	await paused;

	// While inspectExternalViewChange is awaiting measureWindowGeometry on the
	// old layout, reconcile applies the stored width 138 and updates
	// lastAgentCompanionRatio.
	const rec = await session.reconcile(false, layoutInputs(null, 1, 138));
	expect(rec.kind).toBe('reconciled');

	// Resume inspectExternalViewChange: mutationDepth is 0 again, but
	// mutationEpoch changed so the stale layout must not trigger a false drag.
	releaseSizeRead();
	await Bun.sleep(25);
	expect(drags).toEqual([]);

	// A genuine user border drag after reconcile must still be reported once,
	// and a subsequent unrelated view change must not re-emit it.
	const agentBlk = [...s.blocks.values()].find(
		b => b.label === 'agent · REX-1',
	)!;
	const compBlk = [...s.blocks.values()].find(b => b.label === 'companion')!;
	fake.dragBorder(
		sessionId,
		'horizontal',
		agentBlk.block_id,
		compBlk.block_id,
		0.45,
	);
	await until(() => drags.length > 0);
	expect(drags).toHaveLength(1);
	expect(drags[0]!.key).toBe(space.key);

	s.revision++;
	fake.emitSessionEvent(sessionId, 'session_view_changed', {
		revision: s.revision,
	});
	await Bun.sleep(25);
	expect(drags).toHaveLength(1);
	stop();
});

test('restarted rail starting unowned after old rail detached panes restores stored width without dragging', async () => {
	const fake = fakeRex({windowCols: 210, windowRows: 55});
	const {sessionId, railBlockId: oldRailBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const oldBackend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: oldRailBlockId,
	});
	const oldSession = await readySession(oldBackend.layout);
	await oldSession.show(space, startingRequest());

	// Simulate the old rail exiting on SIGHUP and detaching space panes before
	// the restarted rail runs setup().
	await oldSession.close();
	const newRail = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{flavor: 'terminal', label: 'rail'},
		{sessionId},
	);
	if (!newRail.ok) throw new Error('new_block failed');
	const newRailBlockId = newRail.value.block_id;
	await fake.client.call(
		'session.move_block',
		{
			block_id: newRailBlockId,
			anchor_block_id: oldRailBlockId,
			direction: 'horizontal',
			ratio: 0.5,
		},
		{sessionId},
	);
	await fake.client.call(
		'block.close',
		{block_id: oldRailBlockId},
		{sessionId},
	);

	// The restarted rail block is still an unowned 80x24 placeholder (no GUI
	// viewing this session yet), while agent and companion retain real owned sizes.
	const unownedRailClient: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			options?: {sessionId?: string; timeoutMs?: number},
		) {
			const res = await fake.client.call<T>(method, args, options);
			if (
				res.ok &&
				method === 'com.superlogical.terminal.size' &&
				args?.['block_id'] === newRailBlockId
			) {
				const patched = {
					...(res.value as Record<string, unknown>),
					columns: 80,
					rows: 24,
					owner: null,
				};
				return {ok: true, value: patched as T};
			}

			return res;
		},
	};

	const newBackend = await rexBackendOn(unownedRailClient, {
		REX_SESSION: sessionId,
		REX_BLOCK: newRailBlockId,
	});
	const newSession = await readySession(newBackend.layout);

	const drags: Array<{key: string; cols: number}> = [];
	const stop = newSession.watch({
		focus() {},
		resync() {},
		drag(key, cols) {
			drags.push({key, cols});
		},
	});

	// App startup order: show() runs with initialPlan, then reconcile() applies
	// stored companion width 138.
	await newSession.show(space, startingRequest());
	const rec = await newSession.reconcile(false, layoutInputs(null, 1, 138));
	expect(rec.kind).toBe('reconciled');
	if (rec.kind === 'reconciled') {
		expect(rec.plan.stacked).toBe(false);
		if (!rec.plan.stacked)
			expect(rec.plan.companionWidth).toBeGreaterThanOrEqual(115);
	}

	await Bun.sleep(25);
	expect(drags).toEqual([]);
	stop();
});

// ---- A dragged rail (STA-3379) ----

/** A Rex session laid out for REX-1, with the rail border dragged to `ratio`. */
/** Reads the layout calls made from here on. */
function layoutCallsSince(fake: ReturnType<typeof fakeRex>) {
	const from = fake.calls.length;
	return () =>
		fake.calls
			.slice(from)
			.map(call => call.method)
			.filter(method =>
				/^session\.(move_block|detach_block|swap_blocks|resize_pane)$/.test(
					method,
				),
			);
}

async function draggedRailSession(ratio: number) {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	await session.reconcile(false, INPUTS);

	const agent = [...fake.sessions.get(sessionId)!.blocks.values()].find(
		block => block.label === 'agent · REX-1',
	)!;
	fake.dragBorder(sessionId, 'horizontal', railBlockId, agent.block_id, ratio);

	const railRatio = async () => {
		const view = await fake.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		if (!view.ok) throw new Error('session.view failed');
		const layout = tiledLayer(
			findWindowOfBlock(view.value, railBlockId)!,
		)?.layout;
		const rail = blockRectIn(layout, railBlockId);
		if (!rail) throw new Error('rail is not in the window');
		return rail[2];
	};

	const callsBefore = fake.calls.length;
	const railResizes = () =>
		fake.calls
			.slice(callsBefore)
			.filter(
				call =>
					call.method === 'session.resize_pane' &&
					[
						(call.args as Record<string, unknown>)['before_block_id'],
						(call.args as Record<string, unknown>)['after_block_id'],
					].includes(railBlockId),
			);

	return {
		fake,
		sessionId,
		railBlockId,
		agentId: agent.block_id,
		backend,
		session,
		railRatio,
		railResizes,
	};
}

/**
 * A Rex session for REX-1 on a 300-column window whose rail reports
 * `railCols.value` columns, as Rex does with pane chrome or a stale PTY size.
 */
async function reportedRailSession() {
	const fake = fakeRex({windowCols: 300, windowRows: 80});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const railCols: {value: number | null} = {value: null};
	const client: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			options?: {sessionId?: string; timeoutMs?: number},
		) {
			const res = await fake.client.call<T>(method, args, options);
			if (
				res.ok &&
				method === 'com.superlogical.terminal.size' &&
				args?.['block_id'] === railBlockId &&
				railCols.value !== null
			) {
				const patched = {
					...(res.value as Record<string, unknown>),
					columns: railCols.value,
					owner: 'client:gui',
				};
				return {ok: true, value: patched as T};
			}

			return res;
		},
	};
	const backend = await rexBackendOn(client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const agent = [...fake.sessions.get(sessionId)!.blocks.values()].find(
		block => block.label === 'agent · REX-1',
	)!;
	const railResizeCount = () =>
		fake.calls.filter(
			call =>
				call.method === 'session.resize_pane' &&
				(call.args as Record<string, unknown>)['before_block_id'] ===
					railBlockId,
		).length;
	return {
		fake,
		sessionId,
		railBlockId,
		agent,
		session,
		railCols,
		railResizeCount,
	};
}

test('a dragged rail border stays where the user put it', async () => {
	const {fake, session, railRatio, railResizes} = await draggedRailSession(0.3);
	const drags: Array<{key: string; cols: number}> = [];
	const stop = session.watch({
		focus() {},
		resync() {},
		drag(key, cols) {
			drags.push({key, cols});
		},
	});

	await session.reconcile(false, INPUTS);
	fake.resizeWindow(240, 60);
	await session.reconcile(false, INPUTS);
	await session.show(
		{repo: space.repo, key: 'REX-2'},
		startingRequest('agent · REX-2'),
	);
	await session.show({repo: space.repo, key: 'REX-3'}, agentOnlyRequest());
	await session.show({repo: space.repo, key: 'REX-4'}, failingRequest());
	await session.reconcile(false, INPUTS);
	await Bun.sleep(25);
	stop();

	expect(railResizes()).toEqual([]);
	expect(await railRatio()).toBeCloseTo(0.3, 2);
	// The rail border is not the agent/companion border.
	expect(drags).toEqual([]);
});

test('a rail drag is not followed by a write that puts the companion back at its old width', async () => {
	const {fake, sessionId, session} = await draggedRailSession(0.3);
	const companion = [...fake.sessions.get(sessionId)!.blocks.values()].find(
		block => block.label === 'companion',
	)!;
	const dropped = companion.cols;
	const writes = layoutCallsSince(fake);

	await session.reconcile(false, INPUTS);
	// Rounding to whole cells changes what the panes add up to.
	fake.resizeWindow(202, 50);
	await session.reconcile(false, INPUTS);
	expect(writes()).toEqual([]);
	expect(Math.abs(companion.cols - dropped)).toBeLessThanOrEqual(1);

	// A real resize lays the companion out at its planned width again.
	fake.resizeWindow(260, 50);
	await session.reconcile(false, INPUTS);
	expect(writes()).toEqual(['session.resize_pane']);
});

test('a rail drag after a companion drag leaves both borders where they were dropped', async () => {
	const {fake, sessionId, agentId, railBlockId, session} =
		await draggedRailSession(0.3);
	await session.reconcile(false, INPUTS);
	const companion = [...fake.sessions.get(sessionId)!.blocks.values()].find(
		block => block.label === 'companion',
	)!;
	fake.dragBorder(sessionId, 'horizontal', agentId, companion.block_id, 0.4);
	// The app stores the dropped width without laying the panes out again.
	const stored = layoutInputs(null, 1, companion.cols);

	fake.dragBorder(sessionId, 'horizontal', railBlockId, agentId, 0.2);
	const writes = layoutCallsSince(fake);
	await session.reconcile(false, stored);
	await session.reconcile(false, stored);
	expect(writes()).toEqual([]);
});

test('pane sizes the app gives before or after the shares they belong to are not a window resize', async () => {
	// Sizes and shares as recorded in the Rex app, whose padding takes about 4
	// columns of each pane. It sends sizes while a border moves and the share
	// only at the drop, then gives the rail its old width again for a moment.
	const fake = fakeRex({windowCols: 172, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const early = new Map<string, number>();
	const backend = await rexBackendOn(
		{
			...fake.client,
			async call<T = Record<string, unknown>>(
				method: string,
				args?: Record<string, unknown>,
				options?: {sessionId?: string; timeoutMs?: number},
			) {
				const result = await fake.client.call<T>(method, args, options);
				if (method !== 'com.superlogical.terminal.size' || !result.ok)
					return result;
				const size = result.value as {columns: number};
				const columns =
					early.get(String(args?.['block_id'])) ?? size.columns - 4;
				const given: {columns: number} = {...size, columns};
				return {...result, value: given as T};
			},
		},
		{REX_SESSION: sessionId, REX_BLOCK: railBlockId},
	);
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	const stored = layoutInputs(null, 1, 78);
	const {blocks} = fake.sessions.get(sessionId)!;
	const [agentId, companionId] = ['agent · REX-1', 'companion'].map(
		label =>
			[...blocks.values()].find(block => block.label === label)!.block_id,
	) as [string, string];
	const columnsOf = (id: string) => blocks.get(id)!.cols - 4;
	await session.reconcile(false, stored);
	await session.reconcile(false, stored);

	const writes = layoutCallsSince(fake);
	const railBefore = columnsOf(railBlockId);
	fake.dragBorder(sessionId, 'horizontal', railBlockId, agentId, 0.27);
	await fake.client.call('session.view', undefined, {sessionId});
	early.set(railBlockId, railBefore);
	await session.reconcile(false, stored);
	await session.reconcile(false, stored);
	early.clear();
	await session.reconcile(false, stored);

	early.set(railBlockId, columnsOf(railBlockId) - 17);
	early.set(agentId, columnsOf(agentId) + 6);
	early.set(companionId, columnsOf(companionId) + 11);
	await session.reconcile(false, stored);
	early.clear();
	expect(writes()).toEqual([]);

	// One more pane side by side takes 4 more columns of padding.
	await backend.runtime.companionPanes.run(space, 'logs', {
		command: 'cat',
		split: 'right',
		origin: 'request',
	});
	await session.syncSplits(
		space,
		await backend.runtime.companionPanes.list(space),
	);
	const settledWrites = layoutCallsSince(fake);
	await session.reconcile(false, stored);
	expect(settledWrites()).toEqual([]);
});

test('beside a dragged rail, a taller window still lays the companion splits out', async () => {
	const {fake, sessionId, agentId, railBlockId, session, backend} =
		await draggedRailSession(0.2);
	await backend.runtime.companionPanes.run(space, 'logs', {
		command: 'cat',
		split: 'down',
		size: 10,
		origin: 'request',
	});
	await session.syncSplits(
		space,
		await backend.runtime.companionPanes.list(space),
	);
	await session.reconcile(false, INPUTS);
	fake.dragBorder(sessionId, 'horizontal', railBlockId, agentId, 0.3);
	const writes = layoutCallsSince(fake);
	await session.reconcile(false, INPUTS);
	expect(writes()).toEqual([]);

	fake.resizeWindow(200, 80);
	await session.reconcile(false, INPUTS);
	expect(writes()).toEqual(['session.resize_pane']);
	const logs = [...fake.sessions.get(sessionId)!.blocks.values()].find(
		block => block.label === 'logs',
	)!;
	expect(Math.abs(logs.rows - 10)).toBeLessThanOrEqual(1);
});

test('a size the terminal took during a layout pass wins over the older one read from Rex', async () => {
	const {fake, sessionId, railBlockId} = await draggedRailSession(0.2);
	const {columns} = process.stdout;
	teardown(() => {
		process.stdout.columns = columns;
	});
	process.stdout.columns = 40;
	let resized = false;
	const backend = await rexBackendOn(
		{
			...fake.client,
			async call<T = Record<string, unknown>>(
				method: string,
				args?: Record<string, unknown>,
				options?: {sessionId?: string; timeoutMs?: number},
			) {
				const result = await fake.client.call<T>(method, args, options);
				if (resized && method === 'com.superlogical.terminal.size')
					process.stdout.columns = 58;
				return result;
			},
		},
		{REX_SESSION: sessionId, REX_BLOCK: railBlockId},
	);
	const session = await readySession(backend.layout);
	await session.show(space, startingRequest());
	await session.reconcile(false, INPUTS);

	resized = true;
	const pass = await session.reconcile(false, INPUTS);
	expect(pass.kind === 'reconciled' && pass.dimensions.cols).toBe(58);
});

test('a slow rail drag, a column at a time, leaves the companion alone too', async () => {
	const {fake, sessionId, agentId, railBlockId, session} =
		await draggedRailSession(0.21);
	const writes = layoutCallsSince(fake);
	for (let share = 0.215; share < 0.31; share += 0.005) {
		fake.dragBorder(sessionId, 'horizontal', railBlockId, agentId, share);
		await session.reconcile(false, INPUTS);
	}

	expect(writes()).toEqual([]);
});

test('a rail placed again after the companion drops out keeps the dragged width', async () => {
	const {fake, session, railRatio} = await draggedRailSession(0.3);
	await session.reconcile(false, INPUTS);

	fake.resizeWindow(70, 40);
	const narrow = await session.reconcile(false, INPUTS);
	expect(narrow.kind === 'reconciled' && narrow.rebuilt).toBe(true);
	expect(await railRatio()).toBeCloseTo(0.3, 2);

	fake.resizeWindow(200, 50);
	const wide = await session.reconcile(false, INPUTS);
	expect(wide.kind === 'reconciled' && wide.rebuilt).toBe(true);
	expect(await railRatio()).toBeCloseTo(0.3, 2);
});

test('a stored companion width gets its columns beside a dragged rail', async () => {
	const {session} = await draggedRailSession(0.3);
	await session.reconcile(false, INPUTS);

	const rec = await session.reconcile(false, layoutInputs(null, 1, 90));
	expect(rec.kind).toBe('reconciled');
	if (rec.kind !== 'reconciled') return;
	expect(Math.abs((rec.companionColumns ?? 0) - 90)).toBeLessThanOrEqual(1);
});

test('a rail drag while Rex still reports the stale pre-split size wins over the chrome correction', async () => {
	const {
		fake,
		sessionId,
		railBlockId,
		agent,
		session,
		railCols,
		railResizeCount,
	} = await reportedRailSession();
	railCols.value = 300;
	await session.reconcile(false, INPUTS);

	fake.dragBorder(sessionId, 'horizontal', railBlockId, agent.block_id, 0.35);
	railCols.value = 105;
	const resizesAfterDrag = railResizeCount();
	await session.reconcile(false, INPUTS);
	await session.reconcile(false, INPUTS);

	expect(railResizeCount()).toBe(resizesAfterDrag);
});

test('the chrome correction moves the rail once, then leaves it', async () => {
	const {session, railCols, railResizeCount} = await reportedRailSession();
	const resizesAfterShow = railResizeCount();
	railCols.value = 35;
	await session.reconcile(false, INPUTS);
	expect(railResizeCount()).toBe(resizesAfterShow + 1);

	railCols.value = 33;
	await session.reconcile(false, INPUTS);
	await session.reconcile(false, INPUTS);
	expect(railResizeCount()).toBe(resizesAfterShow + 1);
});

test('a rail left alone when the shown space closes opens the next space at the dragged width', async () => {
	const {fake, sessionId, agentId, session, railRatio} =
		await draggedRailSession(0.3);
	await session.reconcile(false, INPUTS);

	fake.exitBlock(sessionId, agentId);
	const rec = await session.reconcile(false, INPUTS);
	expect(rec.kind === 'reconciled' && rec.rebuilt).toBe(true);
	expect(
		await session.show(
			{repo: space.repo, key: 'REX-2'},
			startingRequest('agent · REX-2'),
		),
	).toEqual({kind: 'shown'});

	expect(await railRatio()).toBeCloseTo(0.3, 2);
});

test('overlapping show and reconcile calls serialize cleanly with no stray panes', async () => {
	const fake = fakeRex({windowCols: 240, windowRows: 60});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	const s1 = {repo: space.repo, key: 'REX-1'};
	const s2 = {repo: space.repo, key: 'REX-2'};
	const s3 = {repo: space.repo, key: 'REX-3'};

	// Warm all three spaces first.
	expect(await session.show(s1, startingRequest('agent · REX-1'))).toEqual({
		kind: 'shown',
	});
	expect(await session.show(s2, startingRequest('agent · REX-2'))).toEqual({
		kind: 'shown',
	});
	expect(await session.show(s3, startingRequest('agent · REX-3'))).toEqual({
		kind: 'shown',
	});

	// Fire overlapping switches + reconcile simultaneously; cancel the middle one.
	const abortMiddle = new AbortController();
	const p1 = session.show(s1, startingRequest('agent · REX-1'));
	const p2 = session.show(s2, {
		...startingRequest('agent · REX-2'),
		signal: abortMiddle.signal,
	});
	abortMiddle.abort();
	const pRec = session.reconcile(false, INPUTS);
	const p3 = session.show(s3, startingRequest('agent · REX-3'));

	const [r1, r2, rRec, r3] = await Promise.all([p1, p2, pRec, p3]);
	expect(r1).toEqual({kind: 'cancelled'});
	expect(r2).toEqual({kind: 'cancelled'});
	expect(rRec.kind).toBe('reconciled');
	expect(r3).toEqual({kind: 'shown'});

	// Final window holds strictly rail + REX-3's agent + REX-3's companion.
	const view = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(view.ok).toBe(true);
	if (!view.ok) return;
	const win = findWindowOfBlock(view.value, railBlockId)!;
	expect(blocksInWindow(win).length).toBe(3);
	expect(
		blocksInWindow(win)
			.map(b => b.label ?? '')
			.sort((a, b) => a.localeCompare(b)),
	).toEqual(['🍝 rexrepo', 'agent · REX-3', 'companion']);
});

// ---- Floating layer bounds ----

test('floatingLayerBounds centers popup and clamps within window', () => {
	const [x, y, w, h] = floatingLayerBounds(
		{width: 80, height: 20},
		{cols: 160, rows: 50},
	);
	expect(w).toBeCloseTo(80 / 160, 4);
	// Reserves 1 extra row for Rex's floating-layer title bar.
	expect(h).toBeCloseTo(21 / 50, 4);
	expect(x).toBeCloseTo((1 - w) / 2, 4);
	expect(y).toBeCloseTo((1 - h) / 2, 4);

	// Huge popup clamps to 95% max; tiny popup clamps to minimum.
	const maxBounds = floatingLayerBounds(
		{width: 500, height: 500},
		{cols: 100, rows: 40},
	);
	expect(maxBounds[2]).toBe(0.95);
	expect(maxBounds[3]).toBe(0.95);

	const minBounds = floatingLayerBounds(
		{width: 5, height: 2},
		{cols: 200, rows: 80},
	);
	expect(minBounds[2]).toBe(0.2);
	expect(minBounds[3]).toBe(0.12);
});

// ---- Floating space toggle (sous-chef overlay) ----

test('toggleFloatingSpace floats detached main block, restores previous focus on close, and falls back to rail focus when target vanished', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	const mainSpace: SpaceRef = {repo: space.repo, key: 'main'};
	// Missing live agent fails cleanly.
	const missing = await session.toggleFloatingSpace!(mainSpace);
	expect(missing.kind).toBe('failed');

	// Start main, then switch to REX-1 so main is live and detached.
	expect(
		await session.show(mainSpace, startingRequest('agent · main')),
	).toEqual({
		kind: 'shown',
	});
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(await session.focus('agent')).toEqual({kind: 'done'});

	const s = fake.sessions.get(sessionId)!;
	const mainAgentBlock = [...s.blocks.values()].find(
		b => b.placement === 'detached' && b.label === 'agent · main',
	)!;
	const shownAgentBlock = [...s.blocks.values()].find(
		b => b.placement === 'placed' && b.label === 'agent · REX-1',
	)!;
	expect(mainAgentBlock).toBeDefined();
	expect(shownAgentBlock).toBeDefined();

	// Toggle open: floats main block and focuses it.
	expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({kind: 'done'});
	const viewFloated = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewFloated.ok).toBe(true);
	if (!viewFloated.ok) return;
	const winFloated = findWindowOfBlock(viewFloated.value, railBlockId)!;
	const floatingLayer = winFloated.layers?.find(l => l.kind === 'floating');
	expect(floatingLayer?.bounds).toEqual([0.2, 0.11, 0.6, 0.78]);
	expect(s.blocks.get(mainAgentBlock.block_id)?.label).toContain(
		'· ⇧⌥S to hide',
	);
	expect(floatingLayer?.blocks?.map(b => b.block_id)).toEqual([
		mainAgentBlock.block_id,
	]);
	expect(winFloated.focused_block_id).toBe(mainAgentBlock.block_id);
	// Never passes unsupported `focus` arg to move_block.
	const floatMoveCall = fake.calls.findLast(
		c =>
			c.method === 'session.move_block' &&
			(c.args as {block_id?: string})?.block_id === mainAgentBlock.block_id,
	);
	expect(
		(floatMoveCall?.args as Record<string, unknown> | undefined)?.['focus'],
	).toBeUndefined();

	// Toggle close: detaches main (block stays alive, NOT close_layer) and restores focus to REX-1 agent.
	const closeLayerBefore = fake.calls.filter(
		c => c.method === 'session.close_layer',
	).length;
	expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({kind: 'done'});
	expect(
		fake.calls.filter(c => c.method === 'session.close_layer').length,
	).toBe(closeLayerBefore);
	expect(s.blocks.has(mainAgentBlock.block_id)).toBe(true);
	expect(s.blocks.get(mainAgentBlock.block_id)?.placement).toBe('detached');
	expect(s.blocks.get(mainAgentBlock.block_id)?.label).not.toContain(
		'⇧⌥S to hide',
	);

	const viewClosed = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewClosed.ok).toBe(true);
	if (!viewClosed.ok) return;
	const winClosed = findWindowOfBlock(viewClosed.value, railBlockId)!;
	expect(winClosed.layers?.filter(l => l.kind === 'floating')).toHaveLength(0);
	expect(winClosed.focused_block_id).toBe(shownAgentBlock.block_id);

	// Fallback to rail focus when the previously focused block is gone on close.
	expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({kind: 'done'});
	await fake.client.call(
		'session.detach_block',
		{block_id: shownAgentBlock.block_id},
		{sessionId},
	);
	expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({kind: 'done'});
	const viewFallback = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewFallback.ok).toBe(true);
	if (!viewFallback.ok) return;
	expect(
		findWindowOfBlock(viewFallback.value, railBlockId)?.focused_block_id,
	).toBe(railBlockId);
});

test('toggleFloatingSpace focuses already-tiled space without floating, and show() transitions floated space to tiled', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	const mainSpace: SpaceRef = {repo: space.repo, key: 'main'};
	expect(
		await session.show(mainSpace, startingRequest('agent · main')),
	).toEqual({
		kind: 'shown',
	});
	const s = fake.sessions.get(sessionId)!;
	const mainAgentBlock = [...s.blocks.values()].find(
		b => b.placement === 'placed' && b.label === 'agent · main',
	)!;

	// Already tiled: focuses without calling float_block.
	const floatsBefore = fake.calls.filter(
		c => c.method === 'session.float_block',
	).length;
	expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({kind: 'done'});
	expect(
		fake.calls.filter(c => c.method === 'session.float_block').length,
	).toBe(floatsBefore);
	const viewTiled = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewTiled.ok).toBe(true);
	if (!viewTiled.ok) return;
	const winTiled = findWindowOfBlock(viewTiled.value, railBlockId)!;
	expect(winTiled.focused_block_id).toBe(mainAgentBlock.block_id);
	expect(winTiled.layers?.filter(l => l.kind === 'floating')).toHaveLength(0);

	// Switch to REX-1, float main, then show(main) -> transitions cleanly to tiled.
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({kind: 'done'});
	expect(await session.show(mainSpace, startingRequest())).toEqual({
		kind: 'shown',
	});
	const viewAfterShow = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(viewAfterShow.ok).toBe(true);
	if (!viewAfterShow.ok) return;
	const winAfterShow = findWindowOfBlock(viewAfterShow.value, railBlockId)!;
	expect(winAfterShow.layers?.filter(l => l.kind === 'floating')).toHaveLength(
		0,
	);
	expect(
		tiledLayer(winAfterShow)?.blocks?.some(
			b => b.block_id === mainAgentBlock.block_id,
		),
	).toBe(true);
});

test('close() and relaunch() detach floated space blocks without killing them', async () => {
	// Test close()
	const fakeClose = fakeRex({windowCols: 200, windowRows: 50});
	const closeRail = fakeClose.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backendClose = await rexBackendOn(fakeClose.client, {
		REX_SESSION: closeRail.sessionId,
		REX_BLOCK: closeRail.railBlockId,
	});
	const sessionClose = await readySession(backendClose.layout);
	const mainSpace: SpaceRef = {repo: space.repo, key: 'main'};
	expect(await sessionClose.show(mainSpace, startingRequest())).toEqual({
		kind: 'shown',
	});
	expect(await sessionClose.show(space, startingRequest())).toEqual({
		kind: 'shown',
	});
	expect(await sessionClose.toggleFloatingSpace!(mainSpace)).toEqual({
		kind: 'done',
	});
	expect(await sessionClose.close()).toEqual({kind: 'done'});

	const viewAfterClose = await fakeClose.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId: closeRail.sessionId},
	);
	expect(viewAfterClose.ok).toBe(true);
	if (!viewAfterClose.ok) return;
	const winAfterClose = findWindowOfBlock(
		viewAfterClose.value,
		closeRail.railBlockId,
	)!;
	expect(winAfterClose.layers?.filter(l => l.kind === 'floating')).toHaveLength(
		0,
	);
	const liveAfterClose = await backendClose.runtime.liveSpaces(space.repo);
	expect(
		liveAfterClose.kind === 'live' && [...liveAfterClose.keys].sort(),
	).toEqual(['REX-1', 'main']);

	// Test relaunch()
	const fakeRelaunch = fakeRex({windowCols: 200, windowRows: 50});
	const relaunchRail = fakeRelaunch.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backendRelaunch = await rexBackendOn(fakeRelaunch.client, {
		REX_SESSION: relaunchRail.sessionId,
		REX_BLOCK: relaunchRail.railBlockId,
	});
	const sessionRelaunch = await readySession(backendRelaunch.layout);
	expect(await sessionRelaunch.show(mainSpace, startingRequest())).toEqual({
		kind: 'shown',
	});
	expect(await sessionRelaunch.show(space, startingRequest())).toEqual({
		kind: 'shown',
	});
	expect(await sessionRelaunch.toggleFloatingSpace!(mainSpace)).toEqual({
		kind: 'done',
	});
	expect(await sessionRelaunch.relaunch('pappardelle')).toEqual({
		kind: 'rerun',
	});

	const viewAfterRelaunch = await fakeRelaunch.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId: relaunchRail.sessionId},
	);
	expect(viewAfterRelaunch.ok).toBe(true);
	if (!viewAfterRelaunch.ok) return;
	const winAfterRelaunch = findWindowOfBlock(
		viewAfterRelaunch.value,
		relaunchRail.railBlockId,
	)!;
	expect(
		winAfterRelaunch.layers?.filter(l => l.kind === 'floating'),
	).toHaveLength(0);
	const liveAfterRelaunch = await backendRelaunch.runtime.liveSpaces(
		space.repo,
	);
	expect(
		liveAfterRelaunch.kind === 'live' && [...liveAfterRelaunch.keys].sort(),
	).toEqual(['REX-1', 'main']);
});

test('relaunch() keeps the rail on its Rex server', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const {layout} = await rexBackendOn(fake.client, {
		REX_SERVER: '/run/rex-other.sock',
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(layout);

	expect(await session.relaunch('pappardelle')).toEqual({kind: 'rerun'});

	expect(
		fake.calls.findLast(call => call.method === 'session.new_block'),
	).toMatchObject({
		args: {
			options: {
				env: {REX_SERVER: '/run/rex-other.sock', PAPPARDELLE_BACKEND: 'rex'},
			},
		},
	});
});

test('toggleFloatingSpace rolls back move_block via detach_block when float_block fails', async () => {
	const fake = fakeRex({windowCols: 200, windowRows: 50});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const client: RexClient = {
		...fake.client,
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			options?: {sessionId?: string; timeoutMs?: number},
		) {
			if (method === 'session.float_block') {
				return {
					ok: false,
					failure: {
						kind: 'other',
						transport: null,
						call: method,
						message: 'float rejected',
						hint: null,
					},
				};
			}

			return fake.client.call<T>(method, args, options);
		},
	};
	const backend = await rexBackendOn(client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	const mainSpace: SpaceRef = {repo: space.repo, key: 'main'};
	expect(
		await session.show(mainSpace, startingRequest('agent · main')),
	).toEqual({
		kind: 'shown',
	});
	expect(await session.show(space, startingRequest())).toEqual({kind: 'shown'});
	const s = fake.sessions.get(sessionId)!;
	const mainAgentBlock = [...s.blocks.values()].find(
		b => b.placement === 'detached' && b.label === 'agent · main',
	)!;

	const res = await session.toggleFloatingSpace!(mainSpace);
	expect(res.kind).toBe('failed');
	// Rolled back: main block is detached again and not left tiled in the window.
	expect(s.blocks.get(mainAgentBlock.block_id)?.placement).toBe('detached');
	expect(s.blocks.get(mainAgentBlock.block_id)?.label).not.toContain(
		'⇧⌥S to hide',
	);
	const view = await fake.client.call<RexSessionView>(
		'session.view',
		undefined,
		{sessionId},
	);
	expect(view.ok).toBe(true);
	if (!view.ok) return;
	const win = findWindowOfBlock(view.value, railBlockId)!;
	expect(
		blocksInWindow(win).some(b => b.block_id === mainAgentBlock.block_id),
	).toBe(false);
});

// ---- End-to-end against a real isolated Rex server ----

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: Lua worker speed, in-place switching, companion splits, floating popups, and clean close',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const iso = await startIsolatedRex();

		const createdSess = await iso.client.call<{session_id: string}>(
			'session.create',
			{label: dedicatedSessionLabel('e2e')},
		);
		expect(createdSess.ok).toBe(true);
		if (!createdSess.ok) return;
		const sessionId = createdSess.value.session_id;

		const createdWin = await iso.client.call<{
			window_id: string;
			block_ids: string[];
		}>(
			'session.new_window',
			{
				window_label: 'shell',
				layout: {
					block: {
						flavor: REX_TERMINAL_FLAVOR,
						label: 'rail',
						options: {
							shell: 'none',
							login: false,
							cwd: iso.dir,
							size: {columns: 180, rows: 50},
							command: ['/bin/sh', '-c', 'sleep 60'],
						},
					},
				},
			},
			{sessionId},
		);
		expect(createdWin.ok).toBe(true);
		if (!createdWin.ok) return;
		const railBlockId = createdWin.value.block_ids[0]!;

		const backend = await rexBackendOn(iso.client, {
			REX_SERVER: iso.server,
			REX_SESSION: sessionId,
			REX_BLOCK: railBlockId,
		});
		expect(await backend.layout.enter({...LAUNCH, repo: 'e2e'})).toEqual({
			kind: 'inside',
		});

		const session = await readySession(backend.layout);
		const s1: SpaceRef = {repo: 'e2e', key: 'E2E-1'};
		const s2: SpaceRef = {repo: 'e2e', key: 'E2E-2'};
		expect(await session.show(s1, startingRequest())).toEqual({kind: 'shown'});

		// Add two companion splits (one sized side split, one unsized grid split).
		await backend.runtime.companionPanes.run(s1, 'logs', {
			command: 'sleep 60',
			split: 'down',
			size: '30%',
			origin: 'request',
		});
		await backend.runtime.companionPanes.run(s1, 'app', {
			command: 'sleep 60',
			split: 'right',
			origin: 'request',
		});
		const listing = await backend.runtime.companionPanes.list(s1);
		expect(await session.syncSplits(s1, listing)).toEqual({kind: 'applied'});

		const view1 = await iso.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		expect(view1.ok).toBe(true);
		if (view1.ok) {
			const win = findWindowOfBlock(view1.value, railBlockId)!;
			expect(blocksInWindow(win).length).toBe(5);
		}

		// Switch to s2 -> s1's 4 blocks detach, s2's 2 blocks are placed in place.
		expect(await session.show(s2, startingRequest())).toEqual({kind: 'shown'});
		const view2 = await iso.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		expect(view2.ok).toBe(true);
		if (view2.ok) {
			const win = findWindowOfBlock(view2.value, railBlockId)!;
			expect(blocksInWindow(win).length).toBe(3);
			expect(win.focused_block_id).toBe(railBlockId);
		}

		// Warm switch back to s1 should be very fast via the persistent Lua worker.
		const t0 = performance.now();
		expect(await session.show(s1, startingRequest())).toEqual({kind: 'shown'});
		const swapMs = performance.now() - t0;
		expect(swapMs).toBeLessThan(500);

		// Floating popup terminal opens a live PTY layer and restores rail focus on close.
		expect(session.popup).toBeDefined();
		const term = await session.popup!.openTerminal({width: 60, height: 16});
		if (!term || 'cancelled' in term) {
			expect.unreachable('the popup terminal did not open');
			return;
		}

		const viewPopup = await iso.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		expect(
			viewPopup.ok &&
				findWindowOfBlock(viewPopup.value, railBlockId)!.layers!.length,
		).toBe(2);
		term.close();
		await until(async () => {
			const v = await iso.client.call<RexSessionView>(
				'session.view',
				undefined,
				{sessionId},
			);
			return (
				v.ok && findWindowOfBlock(v.value, railBlockId)!.layers!.length === 1
			);
		});

		const popupLayers = async () => {
			const view = await iso.client.call<RexSessionView>(
				'session.view',
				undefined,
				{sessionId},
			);
			if (!view.ok) throw new Error('session.view failed');
			return findWindowOfBlock(view.value, railBlockId)!.layers!.length - 1;
		};

		const code = await session.popup!.runCommand('true', {
			cwd: iso.dir,
			title: 'check',
			signal: new AbortController().signal,
		});
		expect(code).toBe(0);

		// Aborted, it ends what it runs, a failed command's wait for Enter
		// included, and leaves no layer behind.
		const pidPath = path.join(iso.dir, 'pid');
		for (const command of [
			stubbornCommand(pidPath).command,
			'echo $$ > pid; exit 3',
		]) {
			const quitting = new AbortController();
			rmSync(pidPath, {force: true});
			const running = session.popup!.runCommand(command, {
				cwd: iso.dir,
				title: 'check',
				signal: quitting.signal,
			});
			const pid = await writtenPid(pidPath);
			expect(await popupLayers()).toBe(1);
			quitting.abort();
			expect(await running).toBeUndefined();
			expect(isPidAlive(pid)).toBe(false);
			expect(await popupLayers()).toBe(0);
		}

		// Reconcile succeeds and close detaches s1 while keeping both spaces alive.
		const rec = await session.reconcile(false, INPUTS);
		expect(rec.kind).toBe('reconciled');
		expect(await session.close()).toEqual({kind: 'done'});

		const live = await backend.runtime.liveSpaces('e2e');
		expect(live.kind === 'live' && [...live.keys].sort()).toEqual([
			'E2E-1',
			'E2E-2',
		]);
	},
	30_000,
);

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: a dragged rail border stays through reconcile and a space switch',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const iso = await startIsolatedRex();
		const createdSess = await iso.client.call<{session_id: string}>(
			'session.create',
			{label: dedicatedSessionLabel('rail-e2e')},
		);
		if (!createdSess.ok) throw new Error('session.create failed');
		const sessionId = createdSess.value.session_id;
		const createdWin = await iso.client.call<{block_ids: string[]}>(
			'session.new_window',
			{
				window_label: 'shell',
				layout: {
					block: {
						flavor: REX_TERMINAL_FLAVOR,
						label: 'rail',
						options: {
							shell: 'none',
							login: false,
							cwd: iso.dir,
							size: {columns: 200, rows: 50},
							command: ['/bin/sh', '-c', 'sleep 60'],
						},
					},
				},
			},
			{sessionId},
		);
		if (!createdWin.ok) throw new Error('session.new_window failed');
		const railBlockId = createdWin.value.block_ids[0]!;
		const backend = await rexBackendOn(iso.client, {
			REX_SERVER: iso.server,
			REX_SESSION: sessionId,
			REX_BLOCK: railBlockId,
		});
		const session = await readySession(backend.layout);
		const s1: SpaceRef = {repo: 'rail-e2e', key: 'E2E-1'};
		const s2: SpaceRef = {repo: 'rail-e2e', key: 'E2E-2'};
		expect(await session.show(s1, startingRequest())).toEqual({kind: 'shown'});
		await session.reconcile(false, INPUTS);

		const railSplit = async () => {
			const view = await iso.client.call<RexSessionView>(
				'session.view',
				undefined,
				{sessionId},
			);
			if (!view.ok) throw new Error('session.view failed');
			const window = findWindowOfBlock(view.value, railBlockId)!;
			const layout = tiledLayer(window)?.layout;
			const agent = blocksInWindow(window).find(
				block =>
					block.block_id !== railBlockId && block.label?.startsWith('agent'),
			)!;
			return {
				agentId: agent.block_id,
				share: blockRectIn(layout, railBlockId)![2],
			};
		};

		const expectRailShare = async (share: number) => {
			const now = await railSplit();
			expect(now.share).toBeCloseTo(share, 2);
		};

		// The user drags the rail border from another client.
		const before = await railSplit();
		const dragged = await iso.client.call(
			'session.resize_pane',
			{
				direction: 'horizontal',
				before_block_id: railBlockId,
				after_block_id: before.agentId,
				ratio: 0.35,
			},
			{sessionId},
		);
		expect(dragged.ok).toBe(true);
		await expectRailShare(0.35);

		await session.reconcile(false, INPUTS);
		await expectRailShare(0.35);
		expect(await session.show(s2, startingRequest())).toEqual({kind: 'shown'});
		await session.reconcile(false, INPUTS);
		await expectRailShare(0.35);
		expect(await session.close()).toEqual({kind: 'done'});
	},
	30_000,
);

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: toggleFloatingSpace open and close round-trip keeps space alive',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const iso = await startIsolatedRex();

		const createdSess = await iso.client.call<{session_id: string}>(
			'session.create',
			{label: dedicatedSessionLabel('float-e2e')},
		);
		expect(createdSess.ok).toBe(true);
		if (!createdSess.ok) return;
		const sessionId = createdSess.value.session_id;

		const createdWin = await iso.client.call<{
			window_id: string;
			block_ids: string[];
		}>(
			'session.new_window',
			{
				window_label: 'shell',
				layout: {
					block: {
						flavor: REX_TERMINAL_FLAVOR,
						label: 'rail',
						options: {
							shell: 'none',
							login: false,
							cwd: iso.dir,
							size: {columns: 180, rows: 50},
							command: ['/bin/sh', '-c', 'sleep 60'],
						},
					},
				},
			},
			{sessionId},
		);
		expect(createdWin.ok).toBe(true);
		if (!createdWin.ok) return;
		const railBlockId = createdWin.value.block_ids[0]!;

		const backend = await rexBackendOn(iso.client, {
			REX_SERVER: iso.server,
			REX_SESSION: sessionId,
			REX_BLOCK: railBlockId,
		});
		const session = await readySession(backend.layout);

		const mainSpace: SpaceRef = {repo: 'float-e2e', key: 'main'};
		const workSpace: SpaceRef = {repo: 'float-e2e', key: 'WORK-1'};
		expect(await session.show(mainSpace, startingRequest())).toEqual({
			kind: 'shown',
		});
		expect(await session.show(workSpace, startingRequest())).toEqual({
			kind: 'shown',
		});

		// Toggle open: floats detached `main` agent block in a floating layer and focuses it.
		expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({
			kind: 'done',
		});
		const viewOpen = await iso.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		expect(viewOpen.ok).toBe(true);
		if (!viewOpen.ok) return;
		const winOpen = findWindowOfBlock(viewOpen.value, railBlockId)!;
		const floatingLayersOpen = (winOpen.layers ?? []).filter(
			l => l.kind === 'floating',
		);
		expect(floatingLayersOpen).toHaveLength(1);
		const floatedBlockId = floatingLayersOpen[0]?.blocks?.[0]?.block_id;
		expect(floatedBlockId).toBeDefined();
		expect(winOpen.focused_block_id).toBe(floatedBlockId);

		// Toggle close: detaches without killing the block and restores rail focus.
		expect(await session.toggleFloatingSpace!(mainSpace)).toEqual({
			kind: 'done',
		});
		const viewClosed = await iso.client.call<RexSessionView>(
			'session.view',
			undefined,
			{sessionId},
		);
		expect(viewClosed.ok).toBe(true);
		if (!viewClosed.ok) return;
		const winClosed = findWindowOfBlock(viewClosed.value, railBlockId)!;
		expect(
			(winClosed.layers ?? []).filter(l => l.kind === 'floating'),
		).toHaveLength(0);
		expect(winClosed.focused_block_id).toBe(railBlockId);

		// Both spaces remain live.
		const live = await backend.runtime.liveSpaces('float-e2e');
		expect(live.kind === 'live' && [...live.keys].sort()).toEqual([
			'WORK-1',
			'main',
		]);
		expect(await session.close()).toEqual({kind: 'done'});
	},
	30_000,
);

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'the rail block closes when the TUI in it quits, so no shell is left beside the next rail',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const iso = await startIsolatedRex();
		const env = {REX_SERVER: iso.server};
		const {rex: place} = await readBackendEnv(env);
		const {runtime} = await rexBackendOn(iso.client, env);
		const host = rexLayoutHost({
			place,
			runtime,
			client: iso.client,
			tuiMarker: {read: () => null},
			stateDb: '/state.db',
			print() {},
		});
		expect(
			await host.enter({...LAUNCH, command: 'sleep 1', cwd: iso.dir}),
		).toEqual({kind: 'delegated', exitCode: 0});
		const railBlocks = async () => {
			const sessions = await iso.client.call<{
				sessions: Array<{session_id: string; label?: string}>;
			}>('session.list', {});
			const session = sessions.ok
				? sessions.value.sessions.find(
						s => s.label === dedicatedSessionLabel(LAUNCH.repo),
					)
				: undefined;
			if (!session) return null;
			const listed = await iso.client.call<{blocks: unknown[]}>(
				'session.list_blocks',
				undefined,
				{sessionId: session.session_id},
			);
			return listed.ok ? rexArray(listed.value.blocks).length : null;
		};

		expect(await railBlocks()).toBe(1);
		await until(async () => (await railBlocks()) === 0, {timeoutMs: 5000});
	},
	30_000,
);

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: widening companion across the grid flip threshold re-places splits without bad_request',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const iso = await startIsolatedRex();

		const createdSess = await iso.client.call<{session_id: string}>(
			'session.create',
			{label: dedicatedSessionLabel('grid-flip-e2e')},
		);
		expect(createdSess.ok).toBe(true);
		if (!createdSess.ok) return;
		const sessionId = createdSess.value.session_id;

		const createdWin = await iso.client.call<{
			window_id: string;
			block_ids: string[];
		}>(
			'session.new_window',
			{
				window_label: 'shell',
				layout: {
					block: {
						flavor: REX_TERMINAL_FLAVOR,
						label: 'rail',
						options: {
							shell: 'none',
							login: false,
							cwd: iso.dir,
							size: {columns: 260, rows: 45},
							command: ['/bin/sh', '-c', 'sleep 60'],
						},
					},
				},
			},
			{sessionId},
		);
		expect(createdWin.ok).toBe(true);
		if (!createdWin.ok) return;
		const railBlockId = createdWin.value.block_ids[0]!;

		const backend = await rexBackendOn(iso.client, {
			REX_SERVER: iso.server,
			REX_SESSION: sessionId,
			REX_BLOCK: railBlockId,
		});
		const session = await readySession(backend.layout);

		const s1: SpaceRef = {repo: 'grid-flip-e2e', key: 'GF-1'};
		expect(await session.show(s1, startingRequest())).toEqual({kind: 'shown'});
		expect(
			await session.reconcile(false, layoutInputs(null, 2, 70)),
		).toMatchObject({kind: 'reconciled'});

		const added = await backend.runtime.companionPanes.run(s1, 'browser', {
			command: 'sleep 60',
			split: 'down',
			origin: 'request',
		});
		expect(added.kind).toBe('created');
		const listing = await backend.runtime.companionPanes.list(s1);
		expect(await session.syncSplits(s1, listing)).toEqual({kind: 'applied'});

		// Widen companion to 120 (> 2*45=90) -> flips 1x2 vertical to 2x1 horizontal.
		const widened = await session.reconcile(false, layoutInputs(null, 2, 120));
		expect(widened.kind).toBe('reconciled');
		if (widened.kind === 'reconciled') {
			expect(widened.companionColumns).toBeGreaterThanOrEqual(115);
		}

		// Narrow back to 70 -> flips 2x1 horizontal back to 1x2 vertical.
		const narrowed = await session.reconcile(false, layoutInputs(null, 2, 70));
		expect(narrowed.kind).toBe('reconciled');
		expect(await session.close()).toEqual({kind: 'done'});
	},
	30_000,
);

(process.env[TEST_REAL_REX] ? test : test.skip)(
	'isolated Rex server: a message block whose metadata cannot be written is closed and the message fails',
	async () => {
		setTestEnv('SHELL', '/bin/sh');
		const iso = await startIsolatedRex();
		const createdSess = await iso.client.call<{session_id: string}>(
			'session.create',
			{label: dedicatedSessionLabel('msg-e2e')},
		);
		if (!createdSess.ok) throw new Error('no session created');
		const sessionId = createdSess.value.session_id;
		const createdWin = await iso.client.call<{
			window_id: string;
			block_ids: string[];
		}>(
			'session.new_window',
			{
				window_label: 'shell',
				layout: {
					block: {
						flavor: REX_TERMINAL_FLAVOR,
						label: 'rail',
						options: {
							shell: 'none',
							login: false,
							cwd: iso.dir,
							size: {columns: 180, rows: 50},
							command: ['/bin/sh', '-c', 'sleep 60'],
						},
					},
				},
			},
			{sessionId},
		);
		if (!createdWin.ok) throw new Error('no window created');
		const railBlockId = createdWin.value.block_ids[0]!;
		const backend = await rexBackendOn(iso.client, {
			REX_SERVER: iso.server,
			REX_SESSION: sessionId,
			REX_BLOCK: railBlockId,
		});
		expect(await backend.layout.enter({...LAUNCH, repo: 'msg-e2e'})).toEqual({
			kind: 'inside',
		});
		const session = await readySession(backend.layout);
		await holdLockInParent(path.join(iso.dir, 'pappardelle-blocks.json'));
		shortLockWaits();

		const shown = await session.showMessage('agent', 'hello');

		expect(shown).toMatchObject({
			kind: 'failed',
			reason: expect.stringContaining('message block not recorded'),
		});
		const blocks = await listBlocks(sessionId, iso.client);
		expect(blocks.ok && blocks.value.map(block => block.block_id)).toEqual([
			railBlockId,
		]);
	},
	30_000,
);

test('a single-pane viewer is the phone app still attached to the session', async () => {
	const fake = fakeRex({clients: [DESKTOP_APP]});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = await rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	expect(await session.singlePaneViewer!()).toEqual({kind: 'absent'});
	fake.setClients([DESKTOP_APP, PHONE_APP]);
	expect(await session.singlePaneViewer!()).toEqual({kind: 'attached'});
	fake.setClients([DESKTOP_APP, {...PHONE_APP, connectionState: 'lost'}]);
	expect(await session.singlePaneViewer!()).toEqual({kind: 'absent'});
	fake.sessions.delete(sessionId);
	expect(await session.singlePaneViewer!()).toMatchObject({
		kind: 'unavailable',
	});
});
