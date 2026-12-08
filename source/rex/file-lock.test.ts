import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {withFileLock} from './file-lock.ts';

test('callers in one process never overlap, even once a held lock is given up on', async () => {
	const target = path.join(tempDir('rex-file-lock-'), 'blocks.json');
	// Left by a process that is gone, and not yet old enough to be taken over.
	await mkdir(`${target}.lock`);
	let inside = 0;
	let most = 0;
	const update = async () =>
		withFileLock(target, async () => {
			inside++;
			most = Math.max(most, inside);
			await Bun.sleep(150);
			inside--;
		});
	await Promise.all([update(), update()]);
	expect(most).toBe(1);
}, 10_000);
