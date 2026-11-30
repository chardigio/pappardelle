import {test, expect} from 'bun:test';
import {toHerdrRatio} from './layout.ts';

// herdr's `pane split --ratio X` keeps X of the space in the pane being split
// and gives the new pane the rest. Pappardelle's layout maths speaks in the
// new pane's share, so the conversion flips it.
test('toHerdrRatio flips a new pane share into the target share', () => {
	expect(toHerdrRatio(0.3)).toBe(0.7);
	expect(toHerdrRatio(0.7)).toBe(0.3);
	expect(toHerdrRatio(0.5)).toBe(0.5);
});

test('toHerdrRatio clamps so neither pane collapses', () => {
	expect(toHerdrRatio(0) === 1).toBe(false);
	expect(toHerdrRatio(0) >= 0.05).toBe(true);
	expect(toHerdrRatio(1) <= 0.95).toBe(true);
	expect(toHerdrRatio(-5) <= 1).toBe(true);
	expect(toHerdrRatio(5) >= 0).toBe(true);
});

// The real case this exists for: a 120-column tab with a 36-column rail.
test('toHerdrRatio leaves the rail its own share of the tab', () => {
	// The agent band is 84 of 120 columns, so the rail keeps 0.3.
	expect(toHerdrRatio(84 / 120)).toBe(0.3);
});
