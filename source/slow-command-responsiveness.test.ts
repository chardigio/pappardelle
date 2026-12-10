import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {setTestEnv} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {loadBeadsIssuePrefix} from './config.ts';
import {paneCommand} from './proxied-program.ts';
import {readCommitSha, resolveDisplayVersion} from './update-check.ts';

test('what the rail reads from git, ps and bd keeps its timers running while they are slow', async () => {
	const bin = tempDir('pappardelle-slow-commands-');
	for (const command of ['git', 'ps', 'bd'])
		fs.writeFileSync(path.join(bin, command), '#!/bin/sh\nsleep 0.3\n', {
			mode: 0o755,
		});
	setTestEnv('PATH', `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`);
	const repo = tempDir('pappardelle-slow-commands-repo-');
	fs.mkdirSync(path.join(repo, '.beads'));

	const ticksDuring = async (read: () => Promise<unknown>) => {
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		try {
			await read();
		} finally {
			clearInterval(timer);
		}

		return ticks;
	};

	// Each waits 300 ms on its command; a blocking call would leave no ticks.
	for (const read of [
		async () => readCommitSha(repo),
		async () => resolveDisplayVersion(repo, repo),
		async () => paneCommand('zsh', '/dev/pts/0'),
		async () => loadBeadsIssuePrefix(repo),
	])
		expect(await ticksDuring(read)).toBeGreaterThanOrEqual(8);
});
