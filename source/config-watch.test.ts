import {test, expect} from 'bun:test';
import type {FSWatcher} from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {until} from '../test/helpers/wait.ts';
import {watchConfigFiles, type WatchDeps} from './config-watch.ts';

function fakeDeps() {
	const timeouts = new Map<number, () => void>();
	const intervals = new Map<number, () => void>();
	const watchers = new Map<string, {onEvent: () => void; closed: boolean}>();
	const watchCalls: string[] = [];
	let next = 0;
	const deps: WatchDeps = {
		timers: {
			setTimeout(callback) {
				timeouts.set(++next, callback);
				return next;
			},
			clearTimeout(handle) {
				timeouts.delete(handle as number);
			},
			setInterval(callback) {
				intervals.set(++next, callback);
				return next;
			},
			clearInterval(handle) {
				intervals.delete(handle as number);
			},
		},
		watchDirectory(directory, onEvent) {
			watchCalls.push(directory);
			const entry = {onEvent, closed: false};
			watchers.set(directory, entry);
			return {
				close() {
					entry.closed = true;
				},
				on() {
					return this;
				},
			} as unknown as FSWatcher;
		},
	};
	return {
		deps,
		watchers,
		watchCalls,
		/** An fs event in `directory`, then the burst window running out. */
		event(directory: string, times = 1) {
			for (let i = 0; i < times; i++) watchers.get(directory)?.onEvent();
			for (const [id, callback] of timeouts) {
				timeouts.delete(id);
				callback();
			}
		},
		poll() {
			for (const callback of intervals.values()) callback();
		},
		pending: () => timeouts.size + intervals.size,
	};
}

const watchedDir = () => tempDir('pappardelle-watch-');

/**
 * Waits for `done`, then gives a change that should not be reported a moment
 * to be. The check stats files, which no fake timer can stand in for.
 */
async function settle(done: () => boolean) {
	await until(done, {what: done.toString()});
	await Bun.sleep(30);
}

async function started(candidates: () => string[]) {
	const fake = fakeDeps();
	let changes = 0;
	const stop = watchConfigFiles(
		candidates,
		() => {
			changes++;
		},
		fake.deps,
	);
	teardown(stop);
	await settle(() => changes > 0);
	return {fake, stop, changes: () => changes};
}

test('the watch reports once when it starts', async () => {
	const dir = watchedDir();
	const {changes} = await started(() => [path.join(dir, '.pappardelle.yml')]);
	expect(changes()).toBe(1);
});

test('a burst of events from one save reports the change once', async () => {
	const dir = watchedDir();
	const file = path.join(dir, '.pappardelle.yml');
	const {fake, changes} = await started(() => [file]);
	fs.writeFileSync(file, 'version: 1\n');
	fake.event(dir, 3);
	await settle(() => changes() > 1);
	expect(changes()).toBe(2);
});

test('a write next to the config that leaves it alone reports nothing', async () => {
	const dir = watchedDir();
	fs.writeFileSync(path.join(dir, '.pappardelle.yml'), 'version: 1\n');
	const {fake, changes} = await started(() => [
		path.join(dir, '.pappardelle.yml'),
	]);
	fs.writeFileSync(path.join(dir, 'state.db.bell'), `${Date.now()}\n`);
	fake.event(dir);
	await settle(() => true);
	expect(changes()).toBe(1);
});

test('a symlinked layer edited at its target is reported through the target directory', async () => {
	const home = watchedDir();
	const source = watchedDir();
	const target = path.join(source, 'dot_pappardelle.yml');
	fs.writeFileSync(target, 'version: 1\n');
	const link = path.join(home, '.pappardelle.yml');
	fs.symlinkSync(target, link);
	const {fake, changes} = await started(() => [link]);
	expect(fake.watchCalls).toContain(source);
	fs.writeFileSync(target, 'version: 1\nteam_prefix: ABC\n');
	fake.event(source);
	await settle(() => changes() > 1);
	expect(changes()).toBe(2);
});

test('a layer created after the watch started is found by the poll', async () => {
	const dir = watchedDir();
	const file = path.join(dir, '.pappardelle.local.yml');
	const {fake, changes} = await started(() => [file]);
	fs.writeFileSync(file, 'version: 1\n');
	fake.poll();
	await settle(() => changes() > 1);
	expect(changes()).toBe(2);
});

test('a worktree layer that appears in front of the main checkout one is reported', async () => {
	const worktree = watchedDir();
	const main = watchedDir();
	fs.writeFileSync(path.join(main, '.pappardelle.yml'), 'version: 1\n');
	const {fake, changes} = await started(() => [
		path.join(worktree, '.pappardelle.yml'),
		path.join(main, '.pappardelle.yml'),
	]);
	fs.writeFileSync(path.join(worktree, '.pappardelle.yml'), 'version: 1\n');
	fake.event(worktree);
	await settle(() => changes() > 1);
	expect(changes()).toBe(2);
});

test('a directory removed and made again is watched again', async () => {
	const parent = watchedDir();
	const dir = path.join(parent, 'home');
	fs.mkdirSync(dir);
	const {fake} = await started(() => [path.join(dir, '.pappardelle.yml')]);
	fs.rmSync(dir, {recursive: true});
	fs.mkdirSync(dir);
	const watches = () => fake.watchCalls.filter(call => call === dir).length;
	fake.poll();
	await settle(() => watches() > 1);
	expect(watches()).toBe(2);
});

test('stopping the watch closes its watchers and timers', async () => {
	const dir = watchedDir();
	const {fake, stop} = await started(() => [
		path.join(dir, '.pappardelle.yml'),
	]);
	stop();
	expect([...fake.watchers.values()].every(entry => entry.closed)).toBe(true);
	expect(fake.pending()).toBe(0);
});
