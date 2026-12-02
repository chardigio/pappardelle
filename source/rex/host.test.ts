// Rex layout host tests: hostContract, dedicated `pappardelle-<repo>` session
// entry, in-place space switching (preserving rail width and skipping config
// reads), full companion grid + side splits, reconcile & companion width, drag
// detection, Rex floating-layer popups, and end-to-end tests against a live
// isolated Rex server.

import {expect, test} from 'bun:test';
import {fakeRex, type FakeRexClientInfo} from '../../test/helpers/fake-rex.ts';
import {
	hostContract,
	INPUTS,
	readySession,
	type HostHarness,
} from '../../test/helpers/host-contract.ts';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {setTestEnv} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {readStatus} from '../../test/helpers/tmux-status.ts';
import {unreachable} from '../../test/helpers/unreachable.ts';
import {until} from '../../test/helpers/wait.ts';
import type {ShowRequest, SpaceRef, StartPolicy} from '../backend-port.ts';
import {createBackend, readBackendEnv} from '../backends.ts';
import {layoutInputs} from '../layout-plan.ts';
import {showSpace} from '../show-space.ts';
import type {TuiMarker} from '../tui-marker.ts';
import {dedicatedSessionLabel, REX_TERMINAL_FLAVOR} from './blocks.ts';
import type {RexClient} from './client.ts';
import {rexLayoutHost} from './host.ts';
import {
	blockRectIn,
	blocksInWindow,
	findWindowOfBlock,
	tiledLayer,
	type RexSessionView,
} from './layout-tree.ts';
import {floatingLayerBounds} from './popup.ts';

const space: SpaceRef = {repo: 'rexrepo', key: 'REX-1'};

function startingRequest(): ShowRequest {
	const cwd = tempDir('rexhost-');
	const start: StartPolicy = {
		kind: 'start',
		prepare: async () => ({
			kind: 'prepared',
			launch: {command: 'sleep 600', reportExit: false, cwd, env: {}},
		}),
	};
	return {
		label: 'agent · REX-1',
		start: async () => ({
			agent: start,
			companion: start,
			title: () => 'agent · REX-1',
		}),
	};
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

function rexBackendOn(
	client: RexClient,
	envOverrides: Record<string, string>,
	marker: TuiMarker | null = null,
) {
	return createBackend('rex', {
		env: readBackendEnv(envOverrides),
		identities: {
			get: () => unreachable('rex names blocks by label'),
			list: () => unreachable('rex names blocks by label'),
		},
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
	const backend = rexBackendOn(fake.client, {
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

test('rex host advertises floating popups, prompt-in-popup, and native borders', () => {
	const fake = fakeRex();
	const backend = rexBackendOn(fake.client, {});
	expect(backend.layout.popupAvailable()).toBe(true);
	expect(backend.layout.promptInPopup).toBe(true);
	expect(backend.layout.nativeBorders).toBe(true);
});

test('dedicated session: creates pappardelle-<repo>, focuses via Remote Control when allowed, else prints hint', async () => {
	const clients: FakeRexClientInfo[] = [
		{client_id: 'client:app1', kind: 'app', allowPerform: true},
	];
	const fake = fakeRex({clients});
	const backend = rexBackendOn(fake.client, {});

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
	const insideDedicated = rexBackendOn(fake.client, {
		REX_SESSION: dedicated!.session_id,
		REX_BLOCK: railBlockId,
	});
	expect(await insideDedicated.layout.enter(LAUNCH)).toEqual({kind: 'inside'});

	// With Remote Control disabled, prints a fallback message and still delegates.
	const lockedFake = fakeRex({
		clients: [{client_id: 'client:app1', kind: 'app', allowPerform: false}],
	});
	const printed: string[] = [];
	const host = rexLayoutHost({
		place: readBackendEnv({}).rex,
		runtime: rexBackendOn(lockedFake.client, {}).runtime,
		client: lockedFake.client,
		tuiMarker: {read: () => null},
		print: line => printed.push(line),
	});
	expect(await host.enter(LAUNCH)).toEqual({kind: 'delegated', exitCode: 0});
	expect(printed.join('\n')).toContain('pappardelle-rexrepo');
});

// ---- Fast in-place space switching, message blocks, and clean close ----

test('in-place space swap preserves rail width, skips request.start() for warm spaces, and keeps rail focused', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = rexBackendOn(fake.client, {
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

test('failing space and missing companion show message blocks and clean them up on next show', async () => {
	const fake = fakeRex();
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = rexBackendOn(fake.client, {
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
	const backend = rexBackendOn(fake.client, {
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

	// Narrow window past stacking threshold -> reconcile rebuilds stacked without companion.
	fake.resizeWindow(70, 40);
	const stacked = await session.reconcile(false, INPUTS);
	expect(stacked.kind).toBe('reconciled');
	if (stacked.kind === 'reconciled') {
		expect(stacked.plan.stacked).toBe(true);
		expect(stacked.rebuilt).toBe(true);
		expect(stacked.companionColumns).toBeNull();
	}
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
	const backend = rexBackendOn(client, {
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

test('overlapping show and reconcile calls serialize cleanly with no stray panes', async () => {
	const fake = fakeRex({windowCols: 240, windowRows: 60});
	const {sessionId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel(space.repo),
	);
	const backend = rexBackendOn(fake.client, {
		REX_SESSION: sessionId,
		REX_BLOCK: railBlockId,
	});
	const session = await readySession(backend.layout);

	const s1 = {repo: space.repo, key: 'REX-1'};
	const s2 = {repo: space.repo, key: 'REX-2'};
	const s3 = {repo: space.repo, key: 'REX-3'};

	// Warm all three spaces first.
	expect(
		await session.show(s1, {...startingRequest(), label: 'agent · REX-1'}),
	).toEqual({kind: 'shown'});
	expect(
		await session.show(s2, {...startingRequest(), label: 'agent · REX-2'}),
	).toEqual({kind: 'shown'});
	expect(
		await session.show(s3, {...startingRequest(), label: 'agent · REX-3'}),
	).toEqual({kind: 'shown'});

	// Fire overlapping switches + reconcile simultaneously; cancel the middle one.
	const abortMiddle = new AbortController();
	const p1 = session.show(s1, {...startingRequest(), label: 'agent · REX-1'});
	const p2 = session.show(s2, {
		...startingRequest(),
		label: 'agent · REX-2',
		signal: abortMiddle.signal,
	});
	abortMiddle.abort();
	const pRec = session.reconcile(false, INPUTS);
	const p3 = session.show(s3, {...startingRequest(), label: 'agent · REX-3'});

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

		const backend = rexBackendOn(iso.client, {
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
		expect(term).toBeDefined();
		if (term && !('cancelled' in term)) {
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
		}

		// runCommand executes in a floating layer and returns exit code 0.
		const code = await session.popup!.runCommand('true', {
			cwd: iso.dir,
			title: 'check',
		});
		expect(code).toBe(0);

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
