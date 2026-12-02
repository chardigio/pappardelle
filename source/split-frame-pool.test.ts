import {expect, test} from 'bun:test';
import {
	expiredFrames,
	nextExpiry,
	PARKED_FRAME_EXPIRY_MS,
	PARKED_FRAMES_KEPT,
	shareFrames,
	type ParkedFrame,
} from './split-frame-pool.ts';

const frame = (id: number) => ({paneId: `%${id}`, tty: `/dev/ttys${id}`});
const parked = (id: number, parkedAt: number): ParkedFrame => ({
	...frame(id),
	parkedAt,
});

test('the frames on screen show the new splits first, then the most recently parked', () => {
	const shown = [frame(1), frame(2)];
	const waiting = [parked(7, 300), parked(8, 200), parked(9, 100)];
	expect(shareFrames(shown, waiting, 3)).toStrictEqual({
		using: [frame(1), frame(2), waiting[0]!],
		toPark: [],
		stillParked: [waiting[1]!, waiting[2]!],
	});
	expect(shareFrames(shown, waiting, 1)).toStrictEqual({
		using: [frame(1)],
		toPark: [frame(2)],
		stillParked: waiting,
	});
	expect(shareFrames(shown, waiting, 0).toPark).toStrictEqual(shown);
});

test('a dozen parked frames stay however long unused; the least recently used beyond them expire', () => {
	const now = 10 * PARKED_FRAME_EXPIRY_MS;
	// Most recently parked first: the kept dozen are long unused too.
	const frames = Array.from({length: PARKED_FRAMES_KEPT + 3}, (_, index) =>
		parked(index, index < PARKED_FRAMES_KEPT + 1 ? 0 : now - 1000 * index),
	);
	frames[PARKED_FRAMES_KEPT + 2] = parked(99, now - PARKED_FRAME_EXPIRY_MS);
	expect(expiredFrames(frames, now).map(each => each.paneId)).toStrictEqual([
		`%${PARKED_FRAMES_KEPT}`,
		'%99',
	]);
	expect(expiredFrames(frames.slice(0, PARKED_FRAMES_KEPT), now)).toStrictEqual(
		[],
	);
});

test('the next expiry is when the oldest frame beyond the dozen runs out, if there is one', () => {
	const kept = Array.from({length: PARKED_FRAMES_KEPT}, (_, i) => parked(i, 5));
	expect(nextExpiry(kept)).toBe(null);
	expect(nextExpiry([...kept, parked(20, 900), parked(21, 400)])).toBe(
		400 + PARKED_FRAME_EXPIRY_MS,
	);
});
