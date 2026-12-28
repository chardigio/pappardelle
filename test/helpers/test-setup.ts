// Loaded into every test file (bunfig.toml, preload), after test-guard.ts.
//
// Each test file gets a database of its own: the files share one throwaway
// HOME (scripts/unit-tests.ts).
import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeEach, expect} from 'bun:test';
import {
	closeStateDb,
	setDefaultStateDbPathForTests,
	stateDbPath,
} from '../../source/state-db.ts';
import {stateDirPrefix} from './temp-dir.ts';

// Not an environment variable: a CLI that a test starts under a throwaway
// HOME has to keep its database there, apart from every other test's. The
// status daemon's socket is beside the database, so this moves it too.
const directory = fs.mkdtempSync(stateDirPrefix());
setDefaultStateDbPathForTests(path.join(directory, 'state.db'));
// A preload's afterAll runs after the file's own, so nothing the file still
// closes is removed under it.
afterAll(async () => {
	await closeStateDb(stateDbPath(directory));
	fs.rmSync(directory, {recursive: true, force: true});
});

// Bun starts with SIGPIPE ignored, but removing the last SIGPIPE listener
// restores the default action, which kills the process. Every OpenTUI renderer
// adds one and removes it when destroyed, so a test file that renders would
// leave its worker to die on the next write to a closed pipe, such as
// logger.test.ts's FIFO with no reader. Holding a listener of our own keeps
// SIGPIPE caught for the whole worker.
process.on('SIGPIPE', () => {});

// In a terminal Bun gives its workers FORCE_COLOR=1, and a program a test
// starts would then colour the output the test reads. Bun.spawn without `env`
// still hands on the environment the worker started with.
delete process.env['FORCE_COLOR'];

// Thrown here, the warning fails the test that was running, or the file when
// none was, with the stack of the call that added the listener.
process.on('warning', warning => {
	if (warning.name === 'MaxListenersExceededWarning') throw warning;
});

// A test that asserts nothing passes whatever the code does, as when its only
// expect sits in a branch that did not run.
beforeEach(() => {
	expect.hasAssertions();
});
