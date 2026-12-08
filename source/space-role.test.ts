import {expect, test} from 'bun:test';
import {spaceRole} from './space-role.ts';

test('main is the sous-chef only while sous-chef mode is on', () => {
	const alone = {lineCook: false, parent: null};
	expect(spaceRole('main', true, alone)).toBe('sous-chef');
	expect(spaceRole('main', false, alone)).toBe('worker');
	expect(spaceRole('STA-1', true, alone)).toBe('worker');
});

test('a marked space is a line cook, and a space with an open parent its child', () => {
	expect(spaceRole('STA-1', true, {lineCook: true, parent: null})).toBe(
		'line-cook',
	);
	expect(spaceRole('STA-2', true, {lineCook: false, parent: 'STA-1'})).toBe(
		'child',
	);
	// Sous-chef mode decides neither: any space may run a station.
	expect(spaceRole('STA-1', false, {lineCook: true, parent: null})).toBe(
		'line-cook',
	);
	expect(spaceRole('STA-2', false, {lineCook: false, parent: 'STA-1'})).toBe(
		'child',
	);
});

test('the line-cook mark comes before a parent', () => {
	expect(spaceRole('STA-2', true, {lineCook: true, parent: 'STA-1'})).toBe(
		'line-cook',
	);
});
