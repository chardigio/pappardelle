import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, expect, test} from 'bun:test';
import {testState, type TestState} from '../test/helpers/state.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {INNER_SOCKET} from './state-env.ts';
import {newSpaceIdentity} from './space-identity.ts';
import {lookUpWorktree} from './tmux.ts';

const stateTeardowns: Array<() => unknown> = [];
let state: TestState;
beforeAll(async () => {
	state = await testState({cleanup: fn => stateTeardowns.push(fn)});
});
afterAll(async () => {
	for (const step of stateTeardowns.reverse()) await step();
});

async function storedAt(key: string, worktreePath: string): Promise<void> {
	await state.daos.spaceIdentities.record(
		newSpaceIdentity({
			repo: state.repo,
			key,
			worktreePath,
			socket: INNER_SOCKET,
		}),
	);
}

test('a stored worktree that is a directory is found', async () => {
	const worktree = tempDir('worktree-');
	await storedAt('WT-1', worktree);
	expect(
		await lookUpWorktree(state.daos.spaceIdentities, 'WT-1'),
	).toStrictEqual({
		kind: 'found',
		path: worktree,
	});
});

test('a space with no stored worktree, or one no directory is at, has none', async () => {
	const dir = tempDir('worktree-');
	const file = path.join(dir, 'file');
	fs.writeFileSync(file, '');
	await storedAt('WT-2', path.join(dir, 'removed'));
	await storedAt('WT-3', file);
	await storedAt('WT-4', path.join(file, 'under-a-file'));
	for (const key of ['WT-NONE', 'WT-2', 'WT-3', 'WT-4'])
		expect(
			await lookUpWorktree(state.daos.spaceIdentities, key),
			key,
		).toStrictEqual({kind: 'gone'});
});

// Root stats a path whatever its parent's mode.
test.skipIf(process.getuid?.() === 0)(
	'a worktree that cannot be checked is unreadable, not gone',
	async () => {
		const parent = tempDir('worktree-');
		fs.mkdirSync(path.join(parent, 'WT-5'));
		fs.chmodSync(parent, 0o000);
		teardown(() => {
			fs.chmodSync(parent, 0o700);
		});
		await storedAt('WT-5', path.join(parent, 'WT-5'));
		const lookup = await lookUpWorktree(state.daos.spaceIdentities, 'WT-5');
		expect(lookup.kind).toBe('unreadable');
	},
);

test('a space whose stored worktree cannot be read is unreadable, not gone', async () => {
	const error = new Error('locked');
	expect(
		await lookUpWorktree({get: () => ({kind: 'unreadable', error})}, 'WT-6'),
	).toStrictEqual({kind: 'unreadable', error});
});
