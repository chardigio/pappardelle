import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, test} from 'bun:test';
import {startIsolatedRex} from '../../test/helpers/isolated-rex.ts';
import {testState} from '../../test/helpers/state.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {TEST_REAL_REX} from '../../test/helpers/test-run-env.ts';
import {until, watcherReady} from '../../test/helpers/wait.ts';
import {highlightShellCommand, type HighlightRequest} from '../highlight.ts';
import {stateDbPath} from '../state-db.ts';
import {
	bindRexSousChefKey,
	renderHelperLua,
	tmuxKeyToRexBind,
	updateInitLuaContent,
} from './sous-chef-key.ts';

describe('tmuxKeyToRexBind', () => {
	test('maps tmux modifier and named key specs to canonical Rex bindings', () => {
		expect(tmuxKeyToRexBind('M-s')).toBe('alt+s');
		expect(tmuxKeyToRexBind('C-g')).toBe('ctrl+g');
		expect(tmuxKeyToRexBind('C-M-s')).toBe('ctrl+alt+s');
		expect(tmuxKeyToRexBind('M-S')).toBe('alt+shift+s');
		expect(tmuxKeyToRexBind('M-S-s')).toBe('alt+shift+s');
		expect(tmuxKeyToRexBind('S-F1')).toBe('shift+f1');
		expect(tmuxKeyToRexBind('F12')).toBe('f12');
		expect(tmuxKeyToRexBind('M-Escape')).toBe('alt+esc');
		expect(tmuxKeyToRexBind('M-Space')).toBe('alt+space');
		expect(tmuxKeyToRexBind('M-PPage')).toBe('alt+pageup');
		expect(tmuxKeyToRexBind('M-NPage')).toBe('alt+pagedown');
		expect(tmuxKeyToRexBind('BTab')).toBe('shift+tab');
		expect(tmuxKeyToRexBind('M--')).toBe('alt+-');
	});

	test('returns null for keys that cannot be represented as a Rex binding', () => {
		expect(tmuxKeyToRexBind('')).toBeNull();
		expect(tmuxKeyToRexBind('not-a-key')).toBeNull();
		expect(tmuxKeyToRexBind('M-!')).toBeNull();
	});
});

describe('updateInitLuaContent', () => {
	const helper = '/tmp/rex/pappardelle-sous-chef-keys.lua';

	test('creates, updates in place, and cleanly removes the fenced loader block', () => {
		const created = updateInitLuaContent(null, helper, 'aaaa1111bbbb');
		expect(created).toBe(
			`-- pappardelle-sous-chef-keys:start aaaa1111bbbb\npcall(dofile, "${helper}")\n-- pappardelle-sous-chef-keys:end\n`,
		);

		const updated = updateInitLuaContent(created, helper, 'cccc2222dddd');
		expect(updated).toBe(
			`-- pappardelle-sous-chef-keys:start cccc2222dddd\npcall(dofile, "${helper}")\n-- pappardelle-sous-chef-keys:end\n`,
		);

		const removed = updateInitLuaContent(updated, helper, null);
		expect(removed).toBe('');
	});

	test('preserves existing user config untouched across bind, update, and remove', () => {
		const userConfig = 'rex.bind("ctrl+t", "tab.new")\n';
		const withBlock = updateInitLuaContent(userConfig, helper, '111122223333');
		expect(withBlock).toContain(userConfig);
		expect(withBlock).toContain(
			'-- pappardelle-sous-chef-keys:start 111122223333',
		);

		const updated = updateInitLuaContent(withBlock, helper, '444455556666');
		expect(updated).toContain(userConfig);
		expect(updated?.match(/pappardelle-sous-chef-keys:start/g)).toHaveLength(1);

		const restored = updateInitLuaContent(updated, helper, null);
		expect(restored).toBe(userConfig);
	});
});

describe('renderHelperLua', () => {
	test('groups multiple sessions sharing a key under one rex.bind handler', () => {
		const lua = renderHelperLua({
			'session:a': {key: 'alt+s', command: 'echo a'},
			'session:b': {key: 'alt+s', command: 'echo b'},
		});
		expect(lua).toContain('["alt+s"] = {');
		expect(lua).toContain('["session:a"] = "echo a",');
		expect(lua).toContain('["session:b"] = "echo b",');
		expect(lua).toContain('if not cmd then return false end');
	});
});

function optionKey(letter: string) {
	return {
		key: `key_${letter}`,
		mods: 'alt',
		consumed_mods: 'alt',
		text: letter === 's' ? 'ß' : '',
		unshifted_codepoint: letter.codePointAt(0) ?? 0,
		composing: false,
		action: 'press',
	};
}

describe.if(Boolean(process.env[TEST_REAL_REX]))(
	'Rex sous-chef key against an isolated Rex server',
	() => {
		test('binds Option+s in Pappardelle sessions, passes through elsewhere, rebinds, and clears', async () => {
			const rex = await startIsolatedRex();

			const s1 = await rex.client.call<{session_id: string}>('session.create', {
				name: 'pappardelle-a',
			});
			const s2 = await rex.client.call<{session_id: string}>('session.create', {
				name: 'user-shell',
			});
			expect(s1.ok && s2.ok).toBe(true);
			if (!s1.ok || !s2.ok) return;

			const pappaId = s1.value.session_id;
			const otherId = s2.value.session_id;

			// Watch highlight requests in a real state DB to verify the bound command end-to-end.
			const repoName = 'rex-sous-chef-fixture';
			const state = testState({
				repo: repoName,
				stateDir: path.join(rex.dir, '.pappardelle'),
			});
			const requests: HighlightRequest[] = [];
			teardown(state.daos.highlight.watch(made => requests.push(made)));
			await watcherReady();

			const command = highlightShellCommand(
				repoName,
				stateDbPath(state.stateDir),
				{issueKey: 'main', focus: true},
			);

			// Seed existing user config in init.lua so we also verify preservation.
			const userLine = 'local user_marker = true\n';
			fs.writeFileSync(rex.configPath, userLine, 'utf8');

			const bound = await bindRexSousChefKey(
				pappaId,
				'M-s',
				command,
				rex.client,
			);
			expect(bound).toStrictEqual({kind: 'bound'});

			// Pressing Option+s in Pappardelle's session fires the highlight command.
			const inPappa = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: pappaId, key: optionKey('s')},
				{sessionId: pappaId},
			);
			expect(inPappa).toStrictEqual({ok: true, value: {handled: true}});
			await until(() => requests.length === 1, {
				what: 'highlight request from Option+s in Rex',
			});
			expect(requests[0]).toStrictEqual({issueKey: 'main', focus: true});

			// Pressing Option+s in any other Rex session passes straight through.
			const inOther = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: otherId, key: optionKey('s')},
				{sessionId: otherId},
			);
			expect(inOther).toStrictEqual({ok: true, value: {handled: false}});
			expect(requests).toHaveLength(1);

			// Rebinding to M-j unbinds M-s and activates M-j.
			const rebound = await bindRexSousChefKey(
				pappaId,
				'M-j',
				command,
				rex.client,
			);
			expect(rebound).toStrictEqual({kind: 'bound'});

			const oldKey = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: pappaId, key: optionKey('s')},
				{sessionId: pappaId},
			);
			expect(oldKey).toStrictEqual({ok: true, value: {handled: false}});

			const newKey = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: pappaId, key: optionKey('j')},
				{sessionId: pappaId},
			);
			expect(newKey).toStrictEqual({ok: true, value: {handled: true}});
			await until(() => requests.length === 2, {
				what: 'highlight request from rebound Option+j in Rex',
			});

			// Clearing unbinds the key and restores init.lua to the user's original lines.
			const cleared = await bindRexSousChefKey(pappaId, null, '', rex.client);
			expect(cleared).toStrictEqual({kind: 'cleared'});
			expect(fs.readFileSync(rex.configPath, 'utf8')).toBe(userLine);

			const afterClear = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: pappaId, key: optionKey('j')},
				{sessionId: pappaId},
			);
			expect(afterClear).toStrictEqual({ok: true, value: {handled: false}});
		});

		test('supports two concurrent Pappardelle sessions sharing M-s and cleans up independently', async () => {
			const rex = await startIsolatedRex();

			const s1 = await rex.client.call<{session_id: string}>('session.create', {
				name: 'pappardelle-one',
			});
			const s2 = await rex.client.call<{session_id: string}>('session.create', {
				name: 'pappardelle-two',
			});
			expect(s1.ok && s2.ok).toBe(true);
			if (!s1.ok || !s2.ok) return;

			const id1 = s1.value.session_id;
			const id2 = s2.value.session_id;
			const marker1 = path.join(rex.dir, 'hit1');
			const marker2 = path.join(rex.dir, 'hit2');

			expect(
				await bindRexSousChefKey(id1, 'M-s', `touch "${marker1}"`, rex.client),
			).toStrictEqual({kind: 'bound'});
			expect(
				await bindRexSousChefKey(id2, 'M-s', `touch "${marker2}"`, rex.client),
			).toStrictEqual({kind: 'bound'});

			const r1 = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: id1, key: optionKey('s')},
				{sessionId: id1},
			);
			expect(r1).toStrictEqual({ok: true, value: {handled: true}});
			expect(fs.existsSync(marker1)).toBe(true);
			expect(fs.existsSync(marker2)).toBe(false);

			// Clearing session 1 leaves session 2's binding intact.
			expect(await bindRexSousChefKey(id1, null, '', rex.client)).toStrictEqual(
				{
					kind: 'cleared',
				},
			);

			const r1After = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: id1, key: optionKey('s')},
				{sessionId: id1},
			);
			expect(r1After).toStrictEqual({ok: true, value: {handled: false}});

			const r2 = await rex.client.call<{handled: boolean}>(
				'client.key',
				{session_id: id2, key: optionKey('s')},
				{sessionId: id2},
			);
			expect(r2).toStrictEqual({ok: true, value: {handled: true}});
			expect(fs.existsSync(marker2)).toBe(true);
		});
	},
);
