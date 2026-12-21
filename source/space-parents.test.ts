import path from 'node:path';
import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import {
	openBareStateDb,
	SPACE_PARENTS_BEFORE_PARTNERS,
} from '../test/helpers/state-db.ts';
import {storeTest} from '../test/helpers/store-test.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {createStateDaos} from './state-daos.ts';
import {closeStateDb} from './state-db.ts';
import {readStations, SqliteSpaceParentDao} from './space-parents-sqlite.ts';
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
	const store = new SqliteSpaceParentDao(() => stateDb, 'repo');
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
