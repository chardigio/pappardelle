import path from 'node:path';
import {expect, test} from 'bun:test';
import {holdLockInParent} from '../../test/helpers/held-lock.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {resetLockTimingForTests, setLockTimingForTests} from '../file-lock.ts';
import {setBlockMeta} from './block-meta.ts';
import {rexCliClient} from './client.ts';

test('block metadata another process holds the lock on is not written, and the file keeps what others wrote', async () => {
	const dir = tempDir('rex-block-meta-');
	const server = `unix://${path.join(dir, 'server.sock')}`;
	const client = rexCliClient({server, env: process.env});
	const metaFile = path.join(dir, 'pappardelle-blocks.json');
	const before = JSON.stringify({b1: {kind: 'agent', repo: 'r', key: 'K-1'}});
	await Bun.write(metaFile, before);
	await holdLockInParent(metaFile);
	setLockTimingForTests({timeoutMs: 50, retryMs: 5});
	teardown(resetLockTimingForTests);

	const written = await setBlockMeta(
		{server, sessionId: null, blockId: null},
		client,
		'b2',
		{kind: 'agent', repo: 'r', key: 'K-2'},
	);

	expect(written).toEqual({
		kind: 'not-written',
		reason: `another process holds ${metaFile}.lock`,
	});
	expect(await Bun.file(metaFile).text()).toBe(before);
});
