import {Database} from 'bun:sqlite';
import {expect, test} from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openBareStateDb} from '../test/helpers/state-db.ts';
import {teardown} from '../test/helpers/teardown.ts';
import type {SpacePrLink} from './space-state.ts';
import {createStateDaos} from './state-daos.ts';
import {closeStateDb, openStateDb} from './state-db.ts';
import {importAutomationRecords} from './state-import.ts';
import {prepareStateDb, type StatePlace} from './state-prepare.ts';

const PREPARE_SCRIPT = path.join(import.meta.dir, 'state-prepare.ts');
const STATE_DB_SCRIPT = path.join(import.meta.dir, 'state-db.ts');

/** A state directory as a build that kept its state in files left it. */
function fileHome(): string {
	const stateDir = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'papp-import-')),
	);
	teardown(async () => {
		await closeStateDb(path.join(stateDir, 'state.db'));
		fs.rmSync(stateDir, {recursive: true, force: true});
	});
	return stateDir;
}

function write(stateDir: string, file: string, content: unknown): string {
	const target = path.join(stateDir, file);
	fs.mkdirSync(path.dirname(target), {recursive: true});
	fs.writeFileSync(
		target,
		typeof content === 'string' ? content : JSON.stringify(content),
	);
	return target;
}

function place(stateDir: string): StatePlace {
	return {
		stateDir,
		home: stateDir,
		mainRoot() {
			throw new Error('not in a checkout');
		},
	};
}

/** The stores of a process that prepared the database at `stateDir`. */
async function daos(stateDir: string, repo: string) {
	await prepareStateDb(place(stateDir));
	return createStateDaos({repo, ...place(stateDir)});
}

function writeRepo(stateDir: string, repo: string, key: string): string[] {
	const at = (file: string) => path.join('repos', repo, file);
	return [
		write(stateDir, at('open-spaces.json'), [key]),
		write(stateDir, at('watchlist-spawns.json'), {
			[`${key}-next`]: {source: 'watch', ownerPid: 1},
		}),
		write(stateDir, at(`space-state/${key}.json`), {
			profile: 'dev',
			issueTitle: `Title of ${key}`,
		}),
		write(stateDir, at(`space-state/${key}.agent-sessions.json`), {
			claude: {session_id: `${key}-session`, pid: 7, started: 'Mon'},
		}),
		write(stateDir, at(`issue-meta/${key}.json`), {
			created_by_pappardelle: true,
			created_at: '2026-01-01T00:00:00Z',
		}),
		write(stateDir, at(`schedules/job-${key}.json`), {
			kind: 'at',
			id: `job-${key}`,
			key,
			at: '2026-12-01T00:00:00.000Z',
			message: 'wake up',
			arm: 1,
			deferReason: 'prompt',
			deferCount: 2,
		}),
		write(stateDir, at(`queued/${encodeURIComponent(key)}.txt`), 'queued'),
		write(stateDir, at(`holds/hold-${key}.json`), {
			id: `hold-${key}`,
			key,
			tool: 'Bash',
			command: 'rm -rf /',
			filePath: null,
			cwd: null,
			approvable: false,
			reason: 'hard stop',
			state: 'open',
			createdAt: '2026-01-01T00:00:00Z',
			resolvedAt: null,
		}),
		write(stateDir, at('companion-widths.json'), {[key]: 60}),
		write(stateDir, at('state-colors.json'), {Done: '#00ff00'}),
	];
}

test('state two repos kept in files is in the database after the first open, and the files are gone', async () => {
	const stateDir = fileHome();
	const files = [
		...writeRepo(stateDir, 'one', 'ONE-1'),
		...writeRepo(stateDir, 'two', 'TWO-1'),
		write(stateDir, 'update-check.json', {
			checkedAt: 5,
			latestVersion: '9.9.9',
		}),
	];

	for (const [repo, key] of [
		['one', 'ONE-1'],
		['two', 'TWO-1'],
	] as const) {
		const stores = await daos(stateDir, repo);
		expect(stores.registry.openSpaces()).toEqual([key]);
		expect(stores.spaceIdentities.get(key)).toMatchObject({
			kind: 'identity',
			identity: {
				key,
				worktreePath: path.join(stateDir, '.worktrees', repo, key),
			},
		});
		expect(stores.spaceState.read(key)).toMatchObject({
			profile: 'dev',
			issueTitle: `Title of ${key}`,
		});
		expect(stores.agentSessions.read(key, 'claude')).toBe(`${key}-session`);
		expect(stores.issueMeta.read(key)).toEqual({
			createdByPappardelle: true,
			createdAt: '2026-01-01T00:00:00Z',
		});
		expect(stores.schedules.list()).toEqual([
			{
				kind: 'at',
				id: `job-${key}`,
				key,
				at: '2026-12-01T00:00:00.000Z',
				message: 'wake up',
				arm: 1,
				deferReason: 'prompt',
				deferCount: 2,
			},
		]);
		expect(stores.schedules.queued(key)).toBe('queued');
		expect(stores.holds.list().map(hold => hold.id)).toEqual([`hold-${key}`]);
		expect(stores.companionWidths.get(key)).toBe(60);
		expect(stores.stateColors.load()).toEqual({Done: '#00ff00'});
		expect(stores.updateCheck.read()).toEqual({
			checkedAt: 5,
			latestVersion: '9.9.9',
		});
	}

	expect(files.filter(file => fs.existsSync(file))).toEqual([]);
	// A build from before reads an empty json_sync with no files as in sync,
	// so going back to one leaves the rows alone.
	const {db} = openStateDb(path.join(stateDir, 'state.db'));
	expect(
		db
			.query<{rows: number}, []>('SELECT COUNT(*) AS rows FROM json_sync')
			.get(),
	).toEqual({rows: 0});
});

test('a file a write through the database recorded is not imported again, and is deleted', async () => {
	const stateDir = fileHome();
	const dbPath = path.join(stateDir, 'state.db');
	const file = write(stateDir, 'repos/repo/space-state/A-1.json', {
		profile: 'from-the-file',
	});
	// As a flag-on build left it: the row holds a later write than the file
	// it last recorded, which a read of that build would not have replaced.
	const signature = fs.statSync(file, {bigint: true});
	const raw = await openBareStateDb(dbPath);
	raw.db
		.query(
			`INSERT INTO json_sync (path, ino, size, mtime_ns, malformed) VALUES (?, ?, ?, ?, 0)`,
		)
		.run(
			file,
			String(signature.ino),
			Number(signature.size),
			String(signature.mtimeNs),
		);
	raw.db
		.query(`INSERT INTO space_state (repo, key, profile) VALUES (?, ?, ?)`)
		.run('repo', 'A-1', 'from-the-rows');
	await closeStateDb(dbPath);

	const reopened = await daos(stateDir, 'repo');
	expect(reopened.spaceState.read('A-1')?.profile).toBe('from-the-rows');
	expect(fs.existsSync(file)).toBe(false);
});

/** Record `file` in json_sync as a flag-on build that found it malformed did. */
async function recordMalformed(dbPath: string, file: string): Promise<void> {
	const signature = fs.statSync(file, {bigint: true});
	const raw = await openBareStateDb(dbPath);
	raw.db
		.query(
			`INSERT INTO json_sync (path, ino, size, mtime_ns, malformed) VALUES (?, ?, ?, ?, 1)`,
		)
		.run(
			file,
			String(signature.ino),
			Number(signature.size),
			String(signature.mtimeNs),
		);
	await closeStateDb(dbPath);
}

test('a file a write recorded as malformed goes through the import like any other', async () => {
	const stateDir = fileHome();
	const dbPath = path.join(stateDir, 'state.db');
	const spaceState = write(
		stateDir,
		'repos/repo/space-state/A-1.json',
		'{"pro',
	);
	await recordMalformed(dbPath, spaceState);

	const reopened = await daos(stateDir, 'repo');
	expect(reopened.spaceState.read('A-1')).toBeNull();
	expect(fs.existsSync(spaceState)).toBe(true);

	const other = fileHome();
	const otherDb = path.join(other, 'state.db');
	const registry = write(other, 'repos/repo/open-spaces.json', '["A-1"');
	await recordMalformed(otherDb, registry);

	const otherStores = await daos(other, 'repo');
	expect(() => otherStores.registry.openSpaces()).toThrow('open-spaces.json');
	expect(fs.existsSync(registry)).toBe(true);
});

test('a stored record whose file a process without the database removed stays removed', async () => {
	const stateDir = fileHome();
	const dbPath = path.join(stateDir, 'state.db');
	const jobFile = path.join(stateDir, 'repos/repo/schedules/fired.json');
	const raw = await openBareStateDb(dbPath);
	raw.db
		.query(
			`INSERT INTO json_sync (path, ino, size, mtime_ns, malformed) VALUES (?, '1', 1, '1', 0)`,
		)
		.run(jobFile);
	raw.db
		.query(
			`INSERT INTO schedules (repo, id, kind, key, at, message, arm) VALUES ('repo', 'fired', 'at', 'A-1', '2026-01-01T00:00:00.000Z', 'hi', 1)`,
		)
		.run();
	await closeStateDb(dbPath);

	const reopened = await daos(stateDir, 'repo');
	expect(reopened.schedules.list()).toEqual([]);
});

test('a file that is not state, or cannot be read, is kept, and the rest is imported', async () => {
	const stateDir = fileHome();
	const broken = write(stateDir, 'repos/repo/space-state/A-1.json', '{"pro');
	const marker = write(stateDir, 'repos/repo/tui.json', {pid: 'x'});
	const list = write(stateDir, 'repos/repo/space-state/A-3.json', []);
	const check = write(stateDir, 'update-check.json', {checkedAt: 'soon'});
	const unreadable = path.join(stateDir, 'repos/repo/space-state/A-2.json');
	fs.mkdirSync(unreadable, {recursive: true});
	const sessions = write(
		stateDir,
		'repos/repo/space-state/A-1.agent-sessions.json',
		{claude: {session_id: 'kept', pid: 7, started: 'Mon'}},
	);

	const stores = await daos(stateDir, 'repo');
	expect(stores.spaceState.read('A-1')).toBeNull();
	expect(stores.agentSessions.read('A-1', 'claude')).toBe('kept');
	expect(
		[broken, marker, unreadable, list, check].map(file => fs.existsSync(file)),
	).toEqual([true, true, true, true, true]);
	expect(fs.existsSync(sessions)).toBe(false);
});

const link = (rest: Partial<SpacePrLink> = {}): SpacePrLink => ({
	host: 'github.com',
	project: 'user/repo',
	localBranch: 'STA-1',
	remoteBranch: 'published',
	url: 'https://github.com/user/repo/pull/1',
	number: 1,
	...rest,
});

test('a space-state file loses each value that is not what its field holds, and keeps the rest', async () => {
	const stateDir = fileHome();
	const valid = {
		prLinks: [link(), link({localBranch: 'STA-2', number: 2})],
		pipeline: null,
		unresolvedCommentCount: 2,
		prNumber: 9,
		hasConflict: true,
		recap: {customTitle: 'Title', lastPrompt: 'Prompt'},
		updatedAt: '2026-01-02T03:04:05.678Z',
		profile: 'codex',
		issueTitle: 'Fix the rail',
		agentProfile: {name: 'codex-high', isClaude: false},
	};
	write(stateDir, 'repos/repo/space-state/VALID.json', valid);
	const {number: _number, ...incompleteLink} = link({localBranch: 'STA-3'});
	write(stateDir, 'repos/repo/space-state/MIXED.json', {
		prLinks: [link(), incompleteLink, 'not a link'],
		pipeline: 'purple',
		unresolvedCommentCount: null,
		prNumber: '9',
		hasConflict: 'yes',
		recap: {customTitle: 5, lastPrompt: 'Prompt', lastAssistantExcerpt: []},
		updatedAt: 7,
		profile: 'codex',
		issueTitle: 12,
		agentProfile: {name: 'codex'},
	});
	write(stateDir, 'repos/repo/space-state/NONE.json', {
		prLinks: 'none',
		recap: 'none',
	});
	const notState = ['[]', '"profile"', 'null'].map((content, index) =>
		write(stateDir, `repos/repo/space-state/NOT-${index}.json`, content),
	);

	const {spaceState} = await daos(stateDir, 'repo');
	expect(spaceState.read('VALID')).toStrictEqual(valid);
	expect(spaceState.read('MIXED')).toStrictEqual({
		prLinks: [link()],
		recap: {lastPrompt: 'Prompt'},
		profile: 'codex',
	});
	expect(spaceState.read('NONE')).toStrictEqual({});
	expect(notState.map(file => fs.existsSync(file))).toEqual([true, true, true]);
	expect(['NOT-0', 'NOT-1', 'NOT-2'].map(key => spaceState.read(key))).toEqual([
		null,
		null,
		null,
	]);
});

// The reaper ends the sessions of every space the registry does not list, so
// a registry file the import could not read must not become an empty list.
test('a registry file that is not a registry stops the import until it is fixed', async () => {
	const stateDir = fileHome();
	const registry = write(stateDir, 'repos/repo/open-spaces.json', '["A-1"');

	const stores = await daos(stateDir, 'repo');
	expect(() => stores.registry.openSpaces()).toThrow('open-spaces.json');
	expect(fs.existsSync(registry)).toBe(true);

	fs.writeFileSync(registry, '["A-1"]');
	const reopened = await daos(stateDir, 'repo');
	expect(reopened.registry.openSpaces()).toEqual(['A-1']);
});

test('a highlight request, hook statuses and program status snapshots left in files are deleted, not imported', async () => {
	const stateDir = fileHome();
	const target = write(stateDir, 'repos/repo/highlight-target', 'A-1\tfocus\n');
	const snapshot = `program-status/repo/A-1--${'a'.repeat(32)}.json`;
	const lease = write(stateDir, `${snapshot}.lease`, '');
	const left = [
		write(stateDir, 'claude-status/repo-A-1.json', {status: 'working'}),
		write(stateDir, 'pr-link.stamp', ''),
		write(stateDir, snapshot, {version: 1}),
	];

	const reopened = await daos(stateDir, 'repo');
	expect(reopened.registry.openSpaces()).toEqual([]);
	expect(
		openStateDb(path.join(stateDir, 'state.db'))
			.db.query<
				{requests: number},
				[]
			>('SELECT COUNT(*) AS requests FROM highlight_targets')
			.get(),
	).toEqual({requests: 0});
	expect([target, ...left].filter(file => fs.existsSync(file))).toEqual([]);
	expect(fs.existsSync(path.join(stateDir, 'claude-status'))).toBe(false);
	expect(fs.existsSync(lease)).toBe(true);
});

// A status monitor started by an older build follows this file, and with the
// flag off writes snapshot files nothing reads now.
test('the import tells status monitors from an older build to use the status daemon', async () => {
	const stateDir = fileHome();
	write(stateDir, 'state-flag.json', {sqliteState: false});

	const reopened = await daos(stateDir, 'repo');
	expect(reopened.registry.openSpaces()).toEqual([]);
	expect(
		JSON.parse(fs.readFileSync(path.join(stateDir, 'state-flag.json'), 'utf8')),
	).toEqual({sqliteState: true, db: path.join(stateDir, 'state.db')});
});

test('a file written after the import is never read', async () => {
	const stateDir = fileHome();
	const stores = await daos(stateDir, 'repo');
	expect(stores.registry.openSpaces()).toEqual([]);
	const late = write(stateDir, 'repos/repo/open-spaces.json', ['LATE-1']);
	await closeStateDb(path.join(stateDir, 'state.db'));

	const reopened = await daos(stateDir, 'repo');
	expect(reopened.registry.openSpaces()).toEqual([]);
	expect(fs.existsSync(late)).toBe(true);
});

test('a database moved away from the state directory imports and deletes none of its files', async () => {
	const stateDir = fileHome();
	const elsewhere = fileHome();
	const registry = write(stateDir, 'repos/repo/open-spaces.json', ['A-1']);
	await prepareStateDb({
		...place(stateDir),
		dbPath: path.join(elsewhere, 'state.db'),
	});

	const reopened = await daos(elsewhere, 'repo');
	expect(reopened.registry.openSpaces()).toEqual([]);
	expect(fs.existsSync(registry)).toBe(true);
	await closeStateDb(path.join(elsewhere, 'state.db'));
});

test('processes that open a database with files to import at once import them once', async () => {
	const stateDir = fileHome();
	const keys = Array.from({length: 40}, (_, index) => `A-${index}`);
	write(stateDir, 'repos/repo/open-spaces.json', keys);
	for (const key of keys)
		write(stateDir, `repos/repo/space-state/${key}.json`, {profile: key});

	const opener = `
		const {prepareStateDb} = await import(${JSON.stringify(PREPARE_SCRIPT)});
		const {openStateDb} = await import(${JSON.stringify(STATE_DB_SCRIPT)});
		const dir = ${JSON.stringify(stateDir)};
		await prepareStateDb({
			stateDir: dir, home: dir, mainRoot() { throw new Error('none'); },
		});
		const state = openStateDb(dir + '/state.db');
		const {rows} = state.db.query("SELECT COUNT(*) AS rows FROM space_state WHERE repo = 'repo'").get();
		console.log(rows);
	`;
	const runs = await Promise.all(
		Array.from({length: 4}, async () => {
			const child = Bun.spawn([process.execPath, '-e', opener], {
				stdout: 'pipe',
				stderr: 'pipe',
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			return {exitCode, stdout: stdout.trim(), stderr};
		}),
	);

	expect(runs).toEqual(
		runs.map(run => ({...run, exitCode: 0, stdout: String(keys.length)})),
	);
	const reopened = await daos(stateDir, 'repo');
	expect(reopened.registry.openSpaces()).toEqual(keys);
	// Each import marks itself done, so one mark means one import.
	expect(
		openStateDb(path.join(stateDir, 'state.db'))
			.db.query<
				{marks: number},
				[]
			>('SELECT COUNT(*) AS marks FROM json_import')
			.get(),
	).toEqual({marks: 1});
});

test('an import that cannot take the write lock fails the open instead of serving rows that may be behind the files', async () => {
	const stateDir = fileHome();
	const dbPath = path.join(stateDir, 'state.db');
	write(stateDir, 'repos/repo/open-spaces.json', ['A-1']);
	await openBareStateDb(dbPath);
	await closeStateDb(dbPath);
	const holder = new Database(dbPath);
	holder.run('BEGIN IMMEDIATE');
	teardown(() => {
		holder.run('ROLLBACK');
		holder.close();
	});

	expect(await prepareStateDb(place(stateDir))).toMatchObject({
		kind: 'failed',
	});
	const stores = await daos(stateDir, 'repo');
	expect(() => stores.registry.openSpaces()).toThrow();
});

/** What the automations child of an older build kept in files. */
function writeAutomationFiles(stateDir: string, lastRun: number): string[] {
	const at = (file: string) => path.join('repos', 'repo', file);
	return [
		write(stateDir, at('automations.json'), {
			'reviewer/poll': lastRun,
			'reviewer/odd': 'soon',
		}),
		write(stateDir, at('automation-failures.json'), {
			'reviewer/poll': 'exit 2: glab: 401',
		}),
		write(stateDir, at('automation-groups.json'), {
			71: {key: 'reviewer/inbox', started: 'Mon'},
			72: {key: 'reviewer/feed'},
		}),
	];
}

test("an older build's automation records stay in their files until the automations child asks, also once the rest was imported", async () => {
	const stateDir = fileHome();
	const dbPath = path.join(stateDir, 'state.db');
	const files = writeAutomationFiles(stateDir, 5);
	const present = () => files.filter(file => fs.existsSync(file));
	// Any process opens the database, while the older child may still write.
	const {automationRecords: records} = await daos(stateDir, 'repo');
	expect(present()).toEqual(files);
	expect([...records.lastRuns.read()]).toEqual([]);

	await importAutomationRecords(openStateDb(dbPath), stateDir, 'repo');
	expect(present()).toEqual([]);
	expect([...records.lastRuns.read()]).toEqual([['reviewer/poll', 5]]);
	expect([...records.failures.read()]).toEqual([
		['reviewer/poll', 'exit 2: glab: 401'],
	]);
	expect([...records.scriptGroups.read()]).toEqual([
		[71, {key: 'reviewer/inbox', started: 'Mon'}],
	]);
});

test('automation files left again, by a crash or an older build, win over the rows, but drop no script group', async () => {
	const stateDir = fileHome();
	const dbPath = path.join(stateDir, 'state.db');
	const {automationRecords: records} = await daos(stateDir, 'repo');
	await records.lastRuns.save(
		new Map([
			['reviewer/poll', 5],
			['reviewer/gone', 5],
		]),
	);
	await records.failures.save(new Map([['reviewer/fixed', 'exit 1']]));
	await records.scriptGroups.save(
		new Map([[70, {key: 'reviewer/inbox', started: 'Sun'}]]),
	);
	for (let times = 0; times < 2; times++) {
		writeAutomationFiles(stateDir, 9);
		await importAutomationRecords(openStateDb(dbPath), stateDir, 'repo');
		expect([...records.lastRuns.read()]).toEqual([['reviewer/poll', 9]]);
		expect([...records.failures.read().keys()]).toEqual(['reviewer/poll']);
		expect([...records.scriptGroups.read().keys()]).toEqual([70, 71]);
	}

	// With no files, the rows are what the last child of this build stored.
	await importAutomationRecords(openStateDb(dbPath), stateDir, 'repo');
	expect([...records.lastRuns.read()]).toEqual([['reviewer/poll', 9]]);
});

test('an automation file that is not one is kept, and the others are imported', async () => {
	const stateDir = fileHome();
	const [lastRuns, failures, groups] = writeAutomationFiles(stateDir, 5);
	fs.writeFileSync(failures!, '[]');
	const {automationRecords: records} = await daos(stateDir, 'repo');
	await importAutomationRecords(
		openStateDb(path.join(stateDir, 'state.db')),
		stateDir,
		'repo',
	);
	expect(
		[lastRuns!, failures!, groups!].map(file => fs.existsSync(file)),
	).toEqual([false, true, false]);
	expect(records.failures.read().size).toBe(0);
	expect(records.scriptGroups.read().size).toBe(1);
});

test('a database moved away from the state directory leaves its automation files', async () => {
	const stateDir = fileHome();
	const elsewhere = fileHome();
	const files = writeAutomationFiles(stateDir, 5);
	const {automationRecords: records} = await daos(elsewhere, 'repo');
	await importAutomationRecords(
		openStateDb(path.join(elsewhere, 'state.db')),
		stateDir,
		'repo',
	);
	expect(files.every(file => fs.existsSync(file))).toBe(true);
	expect(records.lastRuns.read().size).toBe(0);
});
