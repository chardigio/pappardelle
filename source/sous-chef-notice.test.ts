import {expect, test} from 'bun:test';
import {ROW_PADDING_CELLS} from './components/SpaceListItem.tsx';
import {sousChefKeyNotice} from './sous-chef-notice.ts';

// An 80-column rail less its frame's borders and the row's padding.
const RAIL_HEADER_COLUMNS = 80 - 2 - 2 * ROW_PADDING_CELLS;

test('a sous-chef key the backend cannot bind is named, with the way to the sous-chef', () => {
	const notice = sousChefKeyNotice({kind: 'unsupported'}, 'C-s', true);
	expect(notice?.header).toContain('C-s');
	expect(notice?.detail).toContain('sous_chef.key: false');
});

test('the notice fits the header of an 80-column rail', () => {
	const notice = sousChefKeyNotice({kind: 'unsupported'}, 'M-S-F12', true);
	expect(notice!.header.length).toBeLessThanOrEqual(RAIL_HEADER_COLUMNS);
});

test('nothing is said when the key is bound, turned off, or there is no sous-chef', () => {
	expect(sousChefKeyNotice({kind: 'bound'}, 'C-s', true)).toBeNull();
	expect(sousChefKeyNotice({kind: 'unsupported'}, null, true)).toBeNull();
	expect(sousChefKeyNotice({kind: 'unsupported'}, 'M-s', false)).toBeNull();
});
