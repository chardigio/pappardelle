// A resumable pane's launch under Rex when a file lock it needs is held by
// another process.

import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	holdLockInParent,
	shortLockWaits,
} from '../../test/helpers/held-lock.ts';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {testState} from '../../test/helpers/state.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import type {SpaceRef} from '../backend-port.ts';
import type {ResumePane, ResumeState} from '../program-resume.ts';
import {ResumePanes} from '../resume-panes.ts';
import {tokenHash} from '../resume-records-sqlite.ts';
import {listBlocks, resolveRepoSession} from './blocks.ts';
import {rexCliClient} from './client.ts';
import {createResumableBlock, withPaneLock} from './resume.ts';

const realTest = process.env[TEST_REAL_REX] ? test : test.skip;
const space: SpaceRef = {repo: 'r', key: 'K-1'};
const agent: ResumePane = {kind: 'agent'};

test('a pane whose launch lock another process holds is not started, and the failure names the lock', async () => {
	const dir = tempDir('rex-pane-lock-');
	const server = `unix://${path.join(dir, 'server.sock')}`;
	await holdLockInParent(path.join(dir, 'rex-pane-r-K-1-agent'));
	shortLockWaits();
	let ran = false;

	const outcome = await withPaneLock(
		{server, sessionId: null, blockId: null},
		rexCliClient({stateDb: '/unused/state.db', server, env: process.env}),
		space.repo,
		space.key,
		agent,
		async () => {
			ran = true;
			return {kind: 'started'} as const;
		},
	);

	expect(outcome).toEqual({
		kind: 'failed',
		reason: `Cannot start K-1's agent pane: another process holds ${path.join(dir, 'rex-pane-r-K-1-agent.lock')}`,
	});
	expect(ran).toBe(false);
});

// A show whose selection moved on stops waiting, so the next show starts at
// once instead of after the whole wait.
test('a pane launch waiting for its lock stops once its show is cancelled', async () => {
	const dir = tempDir('rex-pane-lock-');
	const server = `unix://${path.join(dir, 'server.sock')}`;
	await holdLockInParent(path.join(dir, 'rex-pane-r-K-1-agent'));
	const controller = new AbortController();
	setTimeout(() => {
		controller.abort();
	}, 50);
	let ran = false;

	const outcome = await withPaneLock(
		{server, sessionId: null, blockId: null},
		rexCliClient({stateDb: '/unused/state.db', server, env: process.env}),
		space.repo,
		space.key,
		agent,
		async () => {
			ran = true;
			return {kind: 'started'} as const;
		},
		controller.signal,
	);

	expect(outcome).toEqual({
		kind: 'failed',
		reason: `Cannot start K-1's agent pane: stopped waiting for ${path.join(dir, 'rex-pane-r-K-1-agent.lock')}`,
	});
	expect(ran).toBe(false);
});

realTest(
	'a block whose metadata cannot be written is closed, and the pane keeps its record for the next launch',
	async () => {
		const rex = await startIsolatedRex();
		const place = {server: rex.server, sessionId: null, blockId: null};
		const session = await resolveRepoSession(space.repo, place, rex.client, {
			create: true,
		});
		if (!session.ok || session.value.kind !== 'session')
			throw new Error('no session created');
		const {sessionId} = session.value;
		const {daos} = await testState();
		const cwd = tempDir('rex-pane-meta-');
		const kept: ResumeState = {
			records: [
				{
					pid: 1,
					started: 'a',
					uid: process.getuid!(),
					depth: 1,
					time: 1,
					argv: ['sleep', '30'],
					cwd,
					cwdSource: 'report',
				},
			],
			times: {},
		};
		await daos.resumeRecords.commitLaunch(space.key, agent, tokenHash('old'));
		await daos.resumeRecords.save(space.key, agent, tokenHash('old'), kept);
		await holdLockInParent(
			path.join(path.dirname(rex.socket), 'pappardelle-blocks.json'),
		);
		shortLockWaits();

		const outcome = await createResumableBlock(
			rex.client,
			new ResumePanes(daos),
			{space, pane: agent, sessionId, place},
			{
				label: 'agent · K-1',
				meta: {kind: 'agent', repo: space.repo, key: space.key},
				launch: {command: 'sleep 30', reportExit: false, cwd, env: {}},
				restore: true,
			},
		);

		expect(outcome.kind === 'failed' && outcome.reason).toStartWith(
			"Closed K-1's new agent pane block: another process holds",
		);
		const blocks = await listBlocks(sessionId, rex.client);
		expect(blocks.ok && blocks.value).toEqual([]);
		expect(daos.resumeRecords.read(space.key, agent)).toEqual(kept);
	},
	30_000,
);
