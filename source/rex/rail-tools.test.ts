import {expect, test} from 'bun:test';
import {fakeRex} from '../../test/helpers/fake-rex.ts';
import type {TuiMarker} from '../tui-marker.ts';
import {setBlockMeta} from './block-meta.ts';
import {dedicatedSessionLabel, listBlocks} from './blocks.ts';
import {
	blocksInWindow,
	findWindowOfBlock,
	type RexSessionView,
} from './layout-tree.ts';
import {rexRailTools} from './rail-tools.ts';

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
	};
	let ticks = 0;
	const tools = rexRailTools({
		client: fake.client,
		place: {server: null, sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => marker}),
		launchCommand: 'pappardelle',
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
	setBlockMeta(
		{server: null, sessionId, blockId: null},
		fake.client,
		agentRes.value.block_id,
		{kind: 'agent', repo: 'demo', key: 'DEMO-1'},
	);

	let marker: TuiMarker | null = {
		pid: 100,
		cliPath: '/old/pappardelle',
		sha: 'old',
		paneId: railBlockId,
		startedAt: 1_700_000_000_000,
	};
	let ticks = 0;
	const tools = rexRailTools({
		client: fake.client,
		place: {server: null, sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => marker}),
		launchCommand: 'pappardelle',
		isTTY: false,
		confirm: async () => false,
		print() {},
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
				};
			}
		},
	});

	// Non-TTY without --yes refuses.
	const refused = await tools.hardRestart!(false);
	expect(refused.kind).toBe('failed');

	// With --yes closes agent block and replaces the rail block.
	expect(await tools.hardRestart!(true)).toEqual({kind: 'restarted'});
	const blocksAfter = await listBlocks(sessionId, fake.client);
	expect(blocksAfter.ok).toBe(true);
	if (!blocksAfter.ok) return;
	expect(blocksAfter.value.map(b => b.block_id)).not.toContain(
		agentRes.value.block_id,
	);
	expect(blocksAfter.value.map(b => b.block_id)).not.toContain(railBlockId);
	expect(blocksAfter.value).toHaveLength(1);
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
		launchCommand: 'pappardelle',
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

test('rexRailTools.focusLog records focused block transitions', async () => {
	const fake = fakeRex({windowCols: 180, windowRows: 50});
	const {sessionId, windowId, railBlockId} = fake.createRailSession(
		dedicatedSessionLabel('demo'),
	);
	const extraRes = await fake.client.call<{block_id: string}>(
		'session.new_block',
		{label: 'agent · DEMO-1'},
		{sessionId},
	);
	expect(extraRes.ok).toBe(true);
	if (!extraRes.ok) return;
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

	let nowMs = 1_700_000_000_000;
	let step = 0;
	const lines: string[] = [];
	const tools = rexRailTools({
		client: fake.client,
		place: {server: null, sessionId: null, blockId: null},
		repo: () => 'demo',
		tuiMarker: () => ({read: () => null}),
		launchCommand: 'pappardelle',
		isTTY: true,
		confirm: async () => true,
		print() {},
		now: () => new Date(nowMs),
		async sleep(ms) {
			nowMs += ms;
			step++;
			if (step === 1) {
				await fake.client.call(
					'session.focus_block',
					{block_id: otherId},
					{sessionId},
				);
			}
		},
	});

	expect(await tools.focusLog(0.25, line => lines.push(line))).toEqual({
		kind: 'done',
	});
	expect(lines.length).toBeGreaterThanOrEqual(2);
	expect(lines[0]).toContain(`pappardelle-demo:${railBlockId}`);
	expect(lines[1]).toContain(`pappardelle-demo:${otherId}`);
});
