import {Buffer} from 'node:buffer';
import {setSystemTime, test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {openBareStateDb} from '../test/helpers/state-db.ts';
import {closeStateDb} from './state-db.ts';
import {
	onStateDbChange,
	ringStateBell,
	stateBellPath,
} from './state-db-watch.ts';

const run = promisify(execFile);
const moduleUrl = (name: string) =>
	JSON.stringify(new URL(name, import.meta.url).href);

async function fixture() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-state-watch-'));
	const dbPath = path.join(dir, 'state.db');
	const state = await openBareStateDb(dbPath);
	state.db.run('CREATE TABLE marks (name TEXT PRIMARY KEY) STRICT');
	teardown(async () => {
		await closeStateDb(dbPath);
		fs.rmSync(dir, {recursive: true, force: true});
	});
	return {dbPath, state};
}

async function changed(dbPath: string, ms: number): Promise<boolean> {
	return new Promise(resolve => {
		const timer = setTimeout(() => {
			finish(false);
		}, ms);
		const stop = onStateDbChange(dbPath, () => {
			finish(true);
		});
		function finish(seen: boolean) {
			clearTimeout(timer);
			stop();
			resolve(seen);
		}
	});
}

test("another process's write reaches a listener well inside the poll interval", async () => {
	const {dbPath} = await fixture();
	const seen = changed(dbPath, 1500);
	await run(process.execPath, [
		'--input-type=module',
		'-e',
		`import {openStateDb, prepareConnection} from ${moduleUrl('state-db.ts')};
		await prepareConnection(${JSON.stringify(dbPath)}, async () => {});
		const state = openStateDb(${JSON.stringify(dbPath)});
		await state.write(() => state.db.run("INSERT INTO marks VALUES ('child')"));`,
	]);
	expect(await seen).toBe(true);
});

test("this process's own write reaches its listeners", async () => {
	const {dbPath, state} = await fixture();
	// Past the 2-second fallback poll: macOS can report the bell later.
	const seen = changed(dbPath, 3000);
	await state.write(() => state.db.run("INSERT INTO marks VALUES ('own')"));
	expect(await seen).toBe(true);
});

test('a commit that rang no bell is still found by the poll', async () => {
	const {dbPath} = await fixture();
	const seen = changed(dbPath, 4000);
	await run(process.execPath, [
		'--input-type=module',
		'-e',
		`import {Database} from 'bun:sqlite';
		new Database(${JSON.stringify(dbPath)}).run("INSERT INTO marks VALUES ('quiet')");`,
	]);
	expect(await seen).toBe(true);
});

test('a transaction that changes no rows rings nothing', async () => {
	const {dbPath, state} = await fixture();
	const seen = changed(dbPath, 300);
	await state.write(() =>
		state.db.run("DELETE FROM marks WHERE name = 'absent'"),
	);
	expect(await seen).toBe(false);
});

test('a process that exits while its bell is being written still rings', async () => {
	const {dbPath} = await fixture();
	const bell = stateBellPath(dbPath);
	// A bell nobody reads yet holds the write open until this test reads it.
	await run('mkfifo', [bell]);
	const child = Bun.spawn(
		[
			process.execPath,
			'--input-type=module',
			'-e',
			`import {openStateDb, prepareConnection} from ${moduleUrl('state-db.ts')};
			await prepareConnection(${JSON.stringify(dbPath)}, async () => {});
			const state = openStateDb(${JSON.stringify(dbPath)});
			state.tryWrite(() => state.db.run("INSERT INTO marks VALUES ('quick')"));
			await Bun.sleep(50);
			process.exit(0);`,
		],
		{stdout: 'ignore'},
	);
	await Bun.sleep(300);
	const reader = fs.openSync(
		bell,
		// eslint-disable-next-line no-bitwise -- Open flags.
		fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
	);
	teardown(() => {
		fs.closeSync(reader);
	});
	await child.exited;
	const buffer = Buffer.alloc(64);
	let read = 0;
	try {
		read = fs.readSync(reader, buffer);
	} catch {}
	expect(buffer.subarray(0, read).toString()).toMatch(/^\d+\n/);
});

test('a commit made while the bell is being rung rings it again after', async () => {
	const {dbPath} = await fixture();
	teardown(() => {
		setSystemTime();
	});
	setSystemTime(new Date(1000));
	ringStateBell(dbPath);
	setSystemTime(new Date(2000));
	ringStateBell(dbPath);
	await Bun.sleep(50);
	expect(fs.readFileSync(stateBellPath(dbPath), 'utf8')).toBe('2000\n');
});

test('a watch makes no directory for a database whose directory has gone', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-state-unwatched-'));
	fs.rmSync(dir, {recursive: true});
	teardown(() => {
		fs.rmSync(dir, {recursive: true, force: true});
	});

	onStateDbChange(path.join(dir, 'state.db'), () => {})();
	await Bun.sleep(50);

	expect(fs.existsSync(dir)).toBe(false);
});

test('a bell is not rung into a directory that has gone', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-state-gone-'));
	fs.rmSync(dir, {recursive: true});
	ringStateBell(path.join(dir, 'state.db'));
	await Bun.sleep(50);
	expect(fs.existsSync(dir)).toBe(false);
});
