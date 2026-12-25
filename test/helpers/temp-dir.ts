import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {teardown, type Cleanup} from './teardown.ts';

/**
 * Names the test file, so a directory the run's leak check finds left behind
 * says which file made it, even when late work made it again after removal.
 * Cut short, as the status socket inside must stay under the unix socket
 * path limit.
 */
export function stateDirPrefix(): string {
	const file = path.basename(Bun.main, '.test.ts').slice(0, 24);
	return path.join(os.tmpdir(), `papp-test-state-${file}-`);
}

/**
 * Resolved through symlinks, since on macOS the temp dir is reached through
 * one and paths a subprocess reports back come out resolved.
 *
 * Removed when the test ends, or by `cleanup` for a directory a file shares.
 */
export function tempDir(prefix: string, cleanup: Cleanup = teardown): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
	cleanup(() => {
		// A daemon or child a test started can still be writing as it ends.
		fs.rmSync(dir, {
			recursive: true,
			force: true,
			maxRetries: 10,
			retryDelay: 50,
		});
	});
	return dir;
}
