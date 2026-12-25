import path from 'node:path';
import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {
	openBareStateDb,
	SPACE_PARENTS_BEFORE_PARTNERS,
} from '../test/helpers/state-db.ts';
import {testState} from '../test/helpers/state.ts';
import {storeTest} from '../test/helpers/store-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {until} from '../test/helpers/wait.ts';
import {createStateDaos} from './state-daos.ts';
import {closeStateDb} from './state-db.ts';
import {readStations, SqliteSpaceParentDao} from './space-parents-sqlite.ts';
import {SqliteSpaceStateDao} from './space-state-sqlite.ts';
import type {SpaceParent} from './space-parents.ts';

const link = (
	rest: Partial<{key: string; parent: string; baseBranch: string}> = {},
): SpaceParent => ({
	key: 'STA-2',
	parent: 'STA-1',
	kind: 'space',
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

storeTest('recording a child again keeps its first parent', async s => {
	const {spaceParents} = s.daos;
	await spaceParents.record(link());
	await spaceParents.record(link({parent: 'STA-9', baseBranch: 'other'}));
	expect(spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [link()],
	});
});

storeTest(
	'a move replaces the parent, from a space to a partner and back',
	async s => {
		const {spaceParents} = s.daos;
		const partner: SpaceParent = {key: 'STA-2', parent: 'ops', kind: 'partner'};
		await spaceParents.record(link());
		expect(await spaceParents.replace(partner)).toStrictEqual({
			kind: 'written',
			stationChefCleared: false,
		});
		expect(spaceParents.list()).toStrictEqual({
			kind: 'parents',
			parents: [partner],
		});
		const back = link({parent: 'STA-3', baseBranch: 'sd-epic'});
		await spaceParents.replace(back);
		expect(spaceParents.list()).toStrictEqual({
			kind: 'parents',
			parents: [back],
		});
	},
);

storeTest(
	'an idow rerun recording the first parent never undoes a move',
	async s => {
		const {spaceParents} = s.daos;
		await spaceParents.record(link());
		const moved = link({parent: 'STA-3', baseBranch: 'sd-epic'});
		await spaceParents.replace(moved);
		await spaceParents.record(link());
		expect(spaceParents.list()).toStrictEqual({
			kind: 'parents',
			parents: [moved],
		});
	},
);

test('adopting a space takes its station-chef mark off, as a space state write', async () => {
	let now = new Date('2026-01-01T00:00:00Z');
	const {daos} = await testState({clock: () => now});
	const {spaceParents, spaceState} = daos;
	await spaceState.write('STA-2', {stationChef: true});
	now = new Date('2026-01-02T00:00:00Z');
	expect(await spaceParents.replace(link())).toStrictEqual({
		kind: 'written',
		stationChefCleared: true,
	});
	expect(spaceState.lookup('STA-2')).toMatchObject({
		kind: 'state',
		state: {updatedAt: now.toISOString()},
	});
	const state = spaceState.lookup('STA-2');
	expect(state.kind === 'state' && state.state.stationChef).toBeFalsy();
});

storeTest(
	'a write that would make a parent a child, or a child a parent, is refused',
	async s => {
		const {spaceParents} = s.daos;
		await spaceParents.record(link());
		const underChild = link({key: 'STA-5', parent: 'STA-2'});
		const parentUnder = link({key: 'STA-1', parent: 'STA-7'});
		for (const write of [
			spaceParents.record.bind(spaceParents),
			spaceParents.replace.bind(spaceParents),
		]) {
			expect(await write(underChild)).toStrictEqual({
				kind: 'refused',
				reason: 'parent-is-child',
			});
			expect(await write(parentUnder)).toStrictEqual({
				kind: 'refused',
				reason: 'child-is-parent',
			});
		}

		expect(spaceParents.list()).toStrictEqual({
			kind: 'parents',
			parents: [link()],
		});
	},
);

storeTest("detaching removes that child's link only, in this repo", async s => {
	const {spaceParents} = s.daos;
	const other = createStateDaos({repo: 'other', stateDir: s.stateDir});
	await spaceParents.record(link());
	await spaceParents.record(link({key: 'STA-3'}));
	await other.spaceParents.record(link());
	await spaceParents.remove('STA-2');
	expect(spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [link({key: 'STA-3'})],
	});
	expect(other.spaceParents.list()).toStrictEqual({
		kind: 'parents',
		parents: [link()],
	});
});

storeTest(
	"a watch hears a child's parent change, and not a write to other state",
	async s => {
		const {spaceParents, spaceState} = s.daos;
		await spaceParents.record(link());
		let heard = 0;
		teardown(
			spaceParents.watch(() => {
				heard++;
			}),
		);
		await spaceState.write('STA-2', {issueTitle: 'Other state'});
		await Bun.sleep(300);
		expect(heard).toBe(0);
		await spaceParents.replace(link({parent: 'STA-3'}));
		await until(() => heard === 1, {timeoutMs: 1000});
		await spaceParents.remove('STA-2');
		await until(() => heard === 2, {timeoutMs: 1000});
	},
);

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

storeTest(
	"a partner agent's child is kept with no branch to start from",
	async s => {
		const {spaceParents} = s.daos;
		const partner: SpaceParent = {key: 'STA-4', parent: 'ops', kind: 'partner'};
		await spaceParents.record(link());
		await spaceParents.record(partner);
		expect(spaceParents.list()).toStrictEqual({
			kind: 'parents',
			parents: [link(), partner],
		});
	},
);

test("a link stored before a partner agent could be a parent is a space's, on its branch", async () => {
	const dbPath = path.join(tempDir('parents-migrate-'), 'state.sqlite');
	const raw = new Database(dbPath, {create: true});
	raw.run(SPACE_PARENTS_BEFORE_PARTNERS);
	raw.run(
		`INSERT INTO space_parents (repo, key, parent_key, base_branch)
		VALUES ('repo', 'STA-2', 'STA-1', 'sd-epic')`,
	);
	// The migrations that follow rename space_state's line_cook column.
	raw.run('CREATE TABLE space_state (repo TEXT, key TEXT, line_cook INTEGER)');
	raw.run('PRAGMA user_version = 19');
	raw.close();

	const stateDb = await openBareStateDb(dbPath);
	teardown(async () => {
		await closeStateDb(dbPath);
	});
	const store = new SqliteSpaceParentDao(
		() => stateDb,
		'repo',
		new SqliteSpaceStateDao(
			() => stateDb,
			'repo',
			() => new Date(),
		),
	);
	expect(store.list()).toStrictEqual({
		kind: 'parents',
		parents: [link({baseBranch: 'sd-epic'})],
	});
	await rejectionOf(store.record(link({key: 'main'})));
});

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
