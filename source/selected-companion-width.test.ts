import {test, expect} from 'bun:test';
import {SelectedCompanionWidth} from './selected-companion-width.ts';

test('a drag on a space with no width of its own is laid out at the dragged width', () => {
	const width = new SelectedCompanionWidth();
	width.select('main', null);
	width.dragged('main', 100, 'main');
	expect(width.width).toBe(100);
});

test('a drag replaces the width stored for the selected space', () => {
	const width = new SelectedCompanionWidth();
	width.select('STA-1', 90);
	width.dragged('STA-1', 110, 'STA-1');
	expect(width.width).toBe(110);
	expect(width.select('STA-1', 110)).toBe(false);
});

test('a drag on a space the selection left does not size the selected one', () => {
	const width = new SelectedCompanionWidth();
	width.select('STA-2', null);
	width.dragged('STA-1', 110, 'STA-2');
	expect(width.width).toBeNull();
});

test('selecting a space lays it out once for its stored width', () => {
	const width = new SelectedCompanionWidth();
	expect(width.select('STA-1', 90)).toBe(true);
	expect(width.select('STA-1', 90)).toBe(false);
	expect(width.select('STA-2', null)).toBe(true);
	expect(width.width).toBeNull();
});
