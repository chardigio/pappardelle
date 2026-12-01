import {expect, test} from 'bun:test';
import {sousChefKeyNotice} from './sous-chef-notice.ts';

test('a sous-chef key the backend cannot bind is named, with the way to the sous-chef', () => {
	expect(sousChefKeyNotice({kind: 'unsupported'}, 'C-s')).toBe(
		'sous_chef.key (C-s) works only with backend: tmux. Select the main row to reach the sous-chef.',
	);
});

test('nothing is said when the key is bound or turned off', () => {
	expect(sousChefKeyNotice({kind: 'bound'}, 'C-s')).toBeNull();
	expect(sousChefKeyNotice({kind: 'unsupported'}, null)).toBeNull();
});
