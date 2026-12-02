import {test, expect} from 'bun:test';
import {PixelSizeReplies} from './pane-frame-size.ts';

function replies() {
	const written: string[] = [];
	const timers: Array<() => void> = [];
	const sizes = new PixelSizeReplies(
		reply => written.push(reply),
		callback => {
			timers.push(callback);
			return () => {
				timers.splice(timers.indexOf(callback), 1);
			};
		},
	);
	return {sizes, written, timers};
}

const pane = () => ({cols: 150, rows: 39});

test('a question asked before the terminal reports its cells is answered once it does', () => {
	const {sizes, written} = replies();
	sizes.answer(pane);
	expect(written).toStrictEqual([]);
	sizes.learn({width: 14, height: 32});
	expect(written).toStrictEqual(['\u001B[4;1248;2100t']);
});

test('a resize keeps the cell size the terminal last reported', () => {
	const {sizes, written} = replies();
	sizes.learn({width: 14, height: 32});
	sizes.learn(undefined);
	sizes.answer(() => ({cols: 100, rows: 20}));
	expect(written).toStrictEqual(['\u001B[4;640;1400t']);
});

test('a terminal that never reports its cells gets an answer when tmux stops waiting', () => {
	const {sizes, written, timers} = replies();
	sizes.answer(pane);
	sizes.answer(pane);
	expect(timers).toHaveLength(1);
	timers[0]!();
	expect(written).toStrictEqual(['\u001B[4;0;0t', '\u001B[4;0;0t']);
});
