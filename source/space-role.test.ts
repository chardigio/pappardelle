import {expect, test} from 'bun:test';
import {spaceRole} from './space-role.ts';

test('main is the sous-chef only while sous-chef mode is on', () => {
	const alone = {stationChef: false, parent: null};
	expect(spaceRole('main', true, alone)).toBe('sous-chef');
	expect(spaceRole('main', false, alone)).toBe('worker');
	expect(spaceRole('STA-1', true, alone)).toBe('worker');
});

test('a marked space is a station chef, and a space with an open parent its child', () => {
	expect(spaceRole('STA-1', true, {stationChef: true, parent: null})).toBe(
		'station-chef',
	);
	expect(spaceRole('STA-2', true, {stationChef: false, parent: 'STA-1'})).toBe(
		'child',
	);
	// Sous-chef mode decides neither: any space may run a station.
	expect(spaceRole('STA-1', false, {stationChef: true, parent: null})).toBe(
		'station-chef',
	);
	expect(spaceRole('STA-2', false, {stationChef: false, parent: 'STA-1'})).toBe(
		'child',
	);
});

test('the station-chef mark comes before a parent', () => {
	expect(spaceRole('STA-2', true, {stationChef: true, parent: 'STA-1'})).toBe(
		'station-chef',
	);
});
