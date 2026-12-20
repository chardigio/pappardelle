import {test, expect} from 'bun:test';
import type {FSWatcher} from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {teardown} from '../test/helpers/teardown.ts';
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
		async event(directory: string, times = 1) {
			for (let i = 0; i < times; i++) watchers.get(directory)?.onEvent();
			for (const [id, callback] of timeouts) {
				timeouts.delete(id);
				callback();
			}

			await settle();
		},
		async poll() {
			for (const callback of intervals.values()) callback();
			await settle();
		},
		pending: () => timeouts.size + intervals.size,
	};
}

// The check stats files, which no fake timer can stand in for.
async function settle() {
	await new Promise(resolve => {
		setTimeout(resolve, 30);
	});
}

function tempDir() {
	const dir = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'pappardelle-watch-')),
	);
	teardown(() => {
		fs.rmSync(dir, {recursive: true, force: true});
	});
	return dir;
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
	await settle();
	return {fake, stop, changes: () => changes};
}

test('the watch reports once when it starts', async () => {
	const dir = tempDir();
	const {changes} = await started(() => [path.join(dir, '.pappardelle.yml')]);
	expect(changes()).toBe(1);
});

test('a burst of events from one save reports the change once', async () => {
	const dir = tempDir();
	const file = path.join(dir, '.pappardelle.yml');
	const {fake, changes} = await started(() => [file]);
	fs.writeFileSync(file, 'version: 1\n');
	await fake.event(dir, 3);
	expect(changes()).toBe(2);
});

test('a write next to the config that leaves it alone reports nothing', async () => {
	const dir = tempDir();
	fs.writeFileSync(path.join(dir, '.pappardelle.yml'), 'version: 1\n');
	const {fake, changes} = await started(() => [
		path.join(dir, '.pappardelle.yml'),
	]);
	fs.writeFileSync(path.join(dir, 'state.db.bell'), `${Date.now()}\n`);
	await fake.event(dir);
	expect(changes()).toBe(1);
});

test('a symlinked layer edited at its target is reported through the target directory', async () => {
	const home = tempDir();
	const source = tempDir();
	const target = path.join(source, 'dot_pappardelle.yml');
	fs.writeFileSync(target, 'version: 1\n');
	const link = path.join(home, '.pappardelle.yml');
	fs.symlinkSync(target, link);
	const {fake, changes} = await started(() => [link]);
	expect(fake.watchCalls).toContain(source);
	fs.writeFileSync(target, 'version: 1\nteam_prefix: ABC\n');
	await fake.event(source);
	expect(changes()).toBe(2);
});

test('a layer created after the watch started is found by the poll', async () => {
	const dir = tempDir();
	const file = path.join(dir, '.pappardelle.local.yml');
	const {fake, changes} = await started(() => [file]);
	fs.writeFileSync(file, 'version: 1\n');
	await fake.poll();
	expect(changes()).toBe(2);
});

test('a worktree layer that appears in front of the main checkout one is reported', async () => {
	const worktree = tempDir();
	const main = tempDir();
	fs.writeFileSync(path.join(main, '.pappardelle.yml'), 'version: 1\n');
	const {fake, changes} = await started(() => [
		path.join(worktree, '.pappardelle.yml'),
		path.join(main, '.pappardelle.yml'),
	]);
	fs.writeFileSync(path.join(worktree, '.pappardelle.yml'), 'version: 1\n');
	await fake.event(worktree);
	expect(changes()).toBe(2);
});

test('a directory removed and made again is watched again', async () => {
	const parent = tempDir();
	const dir = path.join(parent, 'home');
	fs.mkdirSync(dir);
	const {fake} = await started(() => [path.join(dir, '.pappardelle.yml')]);
	fs.rmSync(dir, {recursive: true});
	fs.mkdirSync(dir);
	await fake.poll();
	expect(fake.watchCalls.filter(call => call === dir)).toHaveLength(2);
});

test('stopping the watch closes its watchers and timers', async () => {
	const dir = tempDir();
	const {fake, stop} = await started(() => [
		path.join(dir, '.pappardelle.yml'),
	]);
	stop();
	expect([...fake.watchers.values()].every(entry => entry.closed)).toBe(true);
	expect(fake.pending()).toBe(0);
});
