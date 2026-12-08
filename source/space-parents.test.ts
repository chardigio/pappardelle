import {expect} from 'bun:test';
import {storeTest} from '../test/helpers/store-test.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {createStateDaos} from './state-daos.ts';
import {readStations} from './space-parents-sqlite.ts';
import type {SpaceParent} from './space-parents.ts';

const link = (rest: Partial<SpaceParent> = {}): SpaceParent => ({
	key: 'STA-2',
	parent: 'STA-1',
	baseBranch: 'STA-1',
	...rest,
});

storeTest("a child's parent is kept after both spaces close", async s => {
	const {registry, spaceParents} = s.daos;
	await registry.add('STA-1');
	await registry.add('STA-2');
	await spaceParents.record(link());
	await registry.remove('STA-2');
	await registry.remove('STA-1');
	expect(spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [link()],
	});
});

storeTest('a child recorded again keeps its first parent', async s => {
	const {spaceParents} = s.daos;
	await spaceParents.record(link());
	await spaceParents.record(link({parent: 'STA-9', baseBranch: 'other'}));
	expect(spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [link()],
	});
});

storeTest(
	'main is never a child or a parent, and a space is never its own parent',
	async s => {
		const {spaceParents} = s.daos;
		for (const refused of [
			link({key: 'main'}),
			link({parent: 'main'}),
			link({key: 'STA-1'}),
		])
			await rejectionOf(spaceParents.record(refused));
		expect(spaceParents.list()).toStrictEqual({kind: 'parents', parents: []});
	},
);

storeTest("one repo's children are not another's", async s => {
	await s.daos.spaceParents.record(link());
	const other = createStateDaos({repo: 'other', stateDir: s.stateDir});
	expect(other.spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [],
	});
});

storeTest(
	'stations tell open spaces from starting ones, and leave out a closing one',
	async s => {
		const {registry, spaceParents} = s.daos;
		await registry.add('STA-1');
		await registry.reserveStart('STA-2', process.pid);
		await registry.add('STA-3');
		await registry.markClosing('STA-3');
		await spaceParents.record(link());
		await spaceParents.record(link({key: 'STA-3'}));
		expect(readStations(s.daos)).toStrictEqual({
			kind: 'stations',
			stations: {
				open: new Set(['STA-1']),
				starting: new Set(['STA-2']),
				parents: new Map([
					['STA-2', link()],
					['STA-3', link({key: 'STA-3'})],
				]),
			},
		});
	},
);

storeTest('stations that cannot be read are never empty ones', s => {
	const error = new Error('database is locked');
	expect(
		readStations({
			registry: s.daos.registry,
			spaceParents: {list: () => ({kind: 'unreadable', error})},
		}),
	).toStrictEqual({kind: 'unreadable', error});
	expect(
		readStations({
			registry: {
				protectedSpaces: () => ({ok: false, error}),
				phase: s.daos.registry.phase.bind(s.daos.registry),
			},
			spaceParents: s.daos.spaceParents,
		}),
	).toStrictEqual({kind: 'unreadable', error});
});
