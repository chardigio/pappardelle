import {expect, test} from 'bun:test';
import {restartBackoff} from './restart-backoff.ts';

test('quick exits double the wait up to the cap, and a healthy run resets it', () => {
	const backoff = restartBackoff({
		initialMs: 1000,
		maxMs: 5000,
		resetAfterMs: 60_000,
	});
	expect([0, 0, 0, 0, 0].map(ran => backoff.delay(ran))).toEqual([
		1000, 2000, 4000, 5000, 5000,
	]);
	expect(backoff.delay(60_000)).toBe(1000);
	expect(backoff.delay(0)).toBe(2000);
});
