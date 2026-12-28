import {
	setTimeout as delay,
	setImmediate as nextTurn,
} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {unreachable} from '../test/helpers/unreachable.ts';
import {
	PaneLayoutTask,
	syncTerminalDimensions,
	type PaneDimensions,
} from './pane-layout-task.ts';
import {LatestTask} from './latest-task.ts';

test('resize requests during unzoom do not keep confirmed rail geometry hidden', async () => {
	const releases: Array<() => void> = [];
	const ready: number[] = [];
	const task = new PaneLayoutTask({
		queue: new LatestTask(),
		terminalSize: () => ({cols: 30, rows: 50}),
		async apply() {
			await new Promise<void>(resolve => {
				releases.push(resolve);
			});
			return {cols: 30, rows: 50};
		},
		onReady(_zoomed, _dimensions, revision) {
			ready.push(revision);
		},
		onError(error) {
			throw error;
		},
	});
	const closing = task.request(false, 2);
	await nextTurn();
	const resize = task.request(false, 2, true);
	releases[0]!();
	await nextTurn();
	expect(ready).toStrictEqual([2]);
	expect(releases.length).toBe(2);
	releases[1]!();
	await Promise.all([closing, resize]);
	expect(ready).toStrictEqual([2, 2]);
});

test('a real size change during layout keeps stale geometry from settling the dialog', async () => {
	const releases: Array<() => void> = [];
	const ready: number[] = [];
	let columns = 200;
	const task = new PaneLayoutTask({
		queue: new LatestTask(),
		terminalSize: () => ({cols: columns, rows: 50}),
		async apply() {
			const cols = columns;
			await new Promise<void>(resolve => {
				releases.push(resolve);
			});
			return {cols, rows: 50};
		},
		onReady(_zoomed, dimensions) {
			ready.push(dimensions.cols);
		},
		onError(error) {
			throw error;
		},
	});
	const first = task.request(true, 1);
	await nextTurn();
	columns = 160;
	const resize = task.request(true, 1, true);
	releases[0]!();
	await nextTurn();
	expect(ready).toStrictEqual([]);
	releases[1]!();
	await Promise.all([first, resize]);
	expect(ready).toStrictEqual([160]);
});

test('a matching resize does not hide a pending workspace-state change', async () => {
	const releases: Array<() => void> = [];
	const ready: number[] = [];
	const task = new PaneLayoutTask({
		queue: new LatestTask(),
		terminalSize: () => ({cols: 80, rows: 8}),
		async apply() {
			await new Promise<void>(resolve => {
				releases.push(resolve);
			});
			return {cols: 80, rows: 8};
		},
		onReady(_zoomed, dimensions) {
			ready.push(dimensions.rows);
		},
		onError(error) {
			throw error;
		},
	});
	const first = task.request(false, 0);
	await nextTurn();
	const changed = task.request(false, 0);
	const resize = task.request(false, 0, true);
	releases[0]!();
	await nextTurn();
	expect(ready).toStrictEqual([]);
	releases[1]!();
	await Promise.all([first, changed, resize]);
	expect(ready).toStrictEqual([8]);
});

test('rapid dialog changes coalesce and only the final geometry becomes ready', async () => {
	const queue = new LatestTask();
	const applies: Array<{
		zoomed: boolean;
		finish: (dimensions: PaneDimensions) => void;
	}> = [];
	const ready: boolean[] = [];
	const tasks = new PaneLayoutTask({
		queue,
		terminalSize: () => ({cols: 200, rows: 50}),
		async apply(zoomed) {
			const {promise, resolve} = Promise.withResolvers<PaneDimensions>();
			applies.push({zoomed, finish: resolve});
			return promise;
		},
		onReady(zoomed) {
			ready.push(zoomed);
		},
		onError(error) {
			throw error;
		},
	});
	const opening = tasks.request(true);
	await nextTurn();
	expect(applies.map(apply => apply.zoomed)).toStrictEqual([true]);

	let settled = false;
	const all = Promise.all([
		opening,
		tasks.request(false),
		tasks.request(true),
		tasks.request(false),
	]).then(() => {
		settled = true;
	});
	applies[0]!.finish({cols: 200, rows: 50});
	await nextTurn();
	expect(applies.map(apply => apply.zoomed)).toStrictEqual([true, false]);
	expect(ready, 'superseded geometry never becomes ready').toStrictEqual([]);
	expect(settled).toBe(false);

	applies[1]!.finish({cols: 40, rows: 50});
	await all;
	expect(ready).toStrictEqual([false]);
	expect(applies.length).toBe(2);
});

test('reconstruction is serialized with attachment and cannot publish readiness after stop', async () => {
	const queue = new LatestTask();
	const events: string[] = [];
	let paneId = 'old';
	const tasks = new PaneLayoutTask({
		queue,
		terminalSize: () => ({cols: 200, rows: 50}),
		async apply() {
			events.push('rebuild');
			await delay(20);
			paneId = 'new';
			return {cols: 40, rows: 50};
		},
		onReady() {
			events.push('ready');
		},
		onError(error) {
			throw error;
		},
	});
	const first = queue.run(async () => {
		events.push('attach old');
		await delay(20);
		events.push('attached old');
	});
	const layout = tasks.request(false);
	await nextTurn();
	const next = queue.run(async () => {
		events.push(`attach ${paneId}`);
	});
	await Promise.all([first, layout, next]);
	expect(events).toStrictEqual([
		'attach old',
		'attached old',
		'rebuild',
		'ready',
		'attach new',
	]);
	const stopped = tasks.request(true);
	await nextTurn();
	tasks.stop();
	await stopped;
	expect(events.filter(event => event === 'ready').length).toBe(1);
});

test('confirmed geometry reaches stdout resize listeners before dialog readiness', () => {
	const seen: number[] = [];
	const stream = {
		rows: 30,
		columns: 40,
		emit() {
			seen.push(this.columns);
			return true;
		},
	};
	syncTerminalDimensions(stream, {rows: 50, cols: 200});
	expect(seen).toStrictEqual([200]);
	syncTerminalDimensions(stream, {rows: 50, cols: 200});
	expect(seen).toStrictEqual([200]);
});

test('reopening during an unzoom gets fresh readiness even though the desired boolean repeats', async () => {
	const revisions: number[] = [];
	const task = new PaneLayoutTask({
		queue: new LatestTask(),
		terminalSize: () => ({cols: 200, rows: 50}),
		async apply() {
			await delay(15);
			return {rows: 50, cols: 200};
		},
		onReady(_zoomed, _dimensions, revision) {
			revisions.push(revision);
		},
		onError(error) {
			throw error;
		},
	});
	await task.request(true, 1);
	const closing = task.request(false, 2);
	await nextTurn();
	const reopening = task.request(true, 3);
	expect(revisions).toStrictEqual([1]);
	await Promise.all([closing, reopening]);
	expect(revisions).toStrictEqual([1, 3]);
});

test('a request made while the queued rebuild waits behind an attachment is covered by that rebuild', async () => {
	const queue = new LatestTask();
	const calls: boolean[] = [];
	const task = new PaneLayoutTask({
		queue,
		terminalSize: () => ({cols: 200, rows: 50}),
		async apply(zoomed) {
			calls.push(zoomed);
			return {rows: 50, cols: 200};
		},
		onReady() {},
		onError(error) {
			throw error;
		},
	});
	const attachment = Promise.withResolvers<void>();
	const attaching = queue.run(async () => attachment.promise);
	const first = task.request(true);
	await nextTurn();
	const second = task.request(false);
	attachment.resolve();
	await Promise.all([attaching, first, second]);
	expect(calls).toStrictEqual([false]);
});

test('a failed layout apply still reports its revision so the UI can settle', async () => {
	const queue = new LatestTask();
	const failures: Array<{message: string; revision: number}> = [];
	const tasks = new PaneLayoutTask({
		queue,
		terminalSize: () => ({cols: 200, rows: 50}),
		async apply() {
			throw new Error('zoom timed out');
		},
		onReady() {
			unreachable('a failed apply must not report readiness');
		},
		onError(error, revision) {
			failures.push({message: (error as Error).message, revision});
		},
	});
	await tasks.request(true, 3);
	expect(failures).toStrictEqual([{message: 'zoom timed out', revision: 3}]);
});
test('a size that arrives while a layout runs wins over the older one the layout read', async () => {
	const layout = Promise.withResolvers<void>();
	const drawn: number[] = [];
	let columns = 41;
	const task = new PaneLayoutTask({
		queue: new LatestTask(),
		terminalSize: () => ({cols: columns, rows: 50}),
		async apply() {
			const cols = columns;
			await layout.promise;
			return {cols, rows: 50};
		},
		onReady(_zoomed, dimensions) {
			drawn.push(dimensions.cols);
		},
		onError(error) {
			throw error;
		},
	});
	const first = task.request(false, 0, true);
	await nextTurn();
	columns = 58;
	layout.resolve();
	await first;
	expect(drawn).toStrictEqual([58]);
});
