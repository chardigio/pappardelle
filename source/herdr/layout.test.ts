import net from 'node:net';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {ratioChanges, type HerdrNode} from './layout.ts';
import {herdrPlan, planWeights} from './layout-setup.ts';
import {layoutInputs} from '../layout-plan.ts';
import {herdrRpc} from './rpc.ts';

const pane = (id: string): HerdrNode => ({type: 'pane', pane_id: id});

test('each split gets the share its first side weighs, at any nesting', () => {
	// rail | (agent | companion), and (rail | agent) | companion: a viewer
	// made again lands where herdr puts it, and the sizes come out the same.
	const weights = new Map([
		['r', 1],
		['a', 2],
		['c', 1],
	]);
	const nested: HerdrNode = {
		type: 'split',
		direction: 'right',
		ratio: 0.5,
		first: pane('r'),
		second: {
			type: 'split',
			direction: 'right',
			ratio: 0.5,
			first: pane('a'),
			second: pane('c'),
		},
	};
	const leftHeavy: HerdrNode = {
		type: 'split',
		direction: 'right',
		ratio: 0.5,
		first: {
			type: 'split',
			direction: 'right',
			ratio: 0.5,
			first: pane('r'),
			second: pane('a'),
		},
		second: pane('c'),
	};

	expect(ratioChanges(nested, weights)).toEqual([
		{path: [true], ratio: 0.6667},
		{path: [], ratio: 0.25},
	]);
	expect(ratioChanges(leftHeavy, weights)).toEqual([
		{path: [false], ratio: 0.3333},
		{path: [], ratio: 0.75},
	]);
});

test('a split already at its share, or holding a pane of the person, is left alone', () => {
	const tree: HerdrNode = {
		type: 'split',
		direction: 'right',
		ratio: 0.25,
		first: pane('r'),
		second: {
			type: 'split',
			direction: 'down',
			ratio: 0.5,
			first: pane('a'),
			second: pane('theirs'),
		},
	};

	expect(
		ratioChanges(
			tree,
			new Map([
				['r', 1],
				['a', 3],
			]),
		),
	).toEqual([]);
});

test('a narrow tab stacks the rail over the agent, with no companion', () => {
	const plan = herdrPlan({cols: 60, rows: 40}, layoutInputs(null, 2));
	expect(plan.direction).toBe('down');
	expect(plan.companion).toBeNull();
	expect([
		...planWeights(plan, {rail: 'r', agent: 'a', companion: 'c'}).keys(),
	]).toEqual(['r', 'a']);
});

async function herdrServer(answer: (line: string) => string | null) {
	const socket = path.join(tempDir('hrpc-'), 'h.sock');
	const lines: string[] = [];
	const server = net.createServer(client => {
		client.setEncoding('utf8');
		client.once('data', (chunk: string) => {
			lines.push(chunk);
			const reply = answer(chunk);
			if (reply === null) client.end();
			else client.end(`${reply}\n`);
		});
	});
	await new Promise<void>(resolve => {
		server.listen(socket, resolve);
	});
	teardown(async () => {
		await new Promise(resolve => {
			server.close(resolve);
		});
	});
	return {socket, lines};
}

test('a herdr request is one line on a connection of its own', async () => {
	const {socket, lines} = await herdrServer(() =>
		JSON.stringify({id: 'ppd', result: {type: 'pane_info', pane: {}}}),
	);
	const rpc = herdrRpc(socket);

	expect(await rpc('pane.focus', {pane_id: 'w1:p1'})).toEqual({
		ok: true,
		value: {type: 'pane_info', pane: {}},
	});
	expect(await rpc('pane.focus', {pane_id: 'w1:p2'})).toMatchObject({ok: true});
	expect(lines.map(line => JSON.parse(line) as unknown)).toEqual([
		{id: 'ppd', method: 'pane.focus', params: {pane_id: 'w1:p1'}},
		{id: 'ppd', method: 'pane.focus', params: {pane_id: 'w1:p2'}},
	]);
});

test('a herdr refusal keeps its code, and no server is server_not_running', async () => {
	const {socket} = await herdrServer(() =>
		JSON.stringify({
			id: 'ppd',
			error: {code: 'pane_not_found', message: 'pane w1:zz not found'},
		}),
	);

	const refused = await herdrRpc(socket)('pane.close', {pane_id: 'w1:zz'});
	expect(!refused.ok && refused.failure.kind).toBe('pane_not_found');
	const absent = await herdrRpc(path.join(tempDir('hrpc-'), 'none.sock'))(
		'workspace.list',
		{},
	);
	expect(!absent.ok && absent.failure.kind).toBe('server_not_running');
	const silent = await herdrServer(() => null);
	const hungUp = await herdrRpc(silent.socket)('workspace.list', {});
	expect(!hungUp.ok && hungUp.failure.transport).toBe('closed');
});
