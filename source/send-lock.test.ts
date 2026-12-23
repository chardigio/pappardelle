import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {SendLockTimeout, withSendLock} from './send-lock.ts';

const leaseMs = 30_000;

function lockFile(dir: string) {
	mkdirSync(path.join(dir, 'r'), {recursive: true});
	return path.join(dir, 'r', 'STA-1.lock');
}

function lockDir() {
	const dir = mkdtempSync(path.join(tmpdir(), 'pappa-send-lock-'));
	teardown(() => {
		rmSync(dir, {recursive: true, force: true});
	});
	return dir;
}

async function recordSend(events: string[], name: string) {
	events.push(`${name} start`);
	await delay(30);
	events.push(`${name} end`);
}

test('sends to one session run one after another', async () => {
	const dir = lockDir();
	const events: string[] = [];
	await Promise.all([
		withSendLock(
			{repo: 'r', key: 'STA-1'},
			async () => recordSend(events, 'a'),
			{
				dir,
				leaseMs,
			},
		),
		withSendLock(
			{repo: 'r', key: 'STA-1'},
			async () => recordSend(events, 'b'),
			{
				dir,
				leaseMs,
			},
		),
	]);
	const [first] = events[0]!.split(' ');
	const second = first === 'a' ? 'b' : 'a';
	expect(events).toStrictEqual([
		`${first} start`,
		`${first} end`,
		`${second} start`,
		`${second} end`,
	]);
});

test('sends to different sessions do not wait for each other', async () => {
	const dir = lockDir();
	// Each send ends only once both have started, so if they waited for each
	// other the second would give up on the lock.
	const bothStarted = Promise.withResolvers<void>();
	let started = 0;
	const send = async (key: string) =>
		withSendLock(
			{repo: 'r', key},
			async () => {
				started++;
				if (started === 2) bothStarted.resolve();
				await bothStarted.promise;
			},
			{dir, leaseMs},
		);
	await Promise.all([send('STA-1'), send('STA-2')]);
	expect().pass();
});

test('a failed send releases the lock', async () => {
	const dir = lockDir();
	await rejectionOf(
		withSendLock(
			{repo: 'r', key: 'STA-1'},
			async () => {
				throw new Error('tmux died');
			},
			{dir, leaseMs},
		),
	);
	expect(
		await withSendLock({repo: 'r', key: 'STA-1'}, async () => 'sent', {
			dir,
			leaseMs,
		}),
	).toBe('sent');
});

test('a lock left by a process that died is taken over', async () => {
	const dir = lockDir();
	writeFileSync(lockFile(dir), '999999\n');
	const result = await withSendLock(
		{repo: 'r', key: 'STA-1'},
		async () => 'sent',
		{
			dir,
			leaseMs,
			isAlive: pid => pid !== 999_999,
		},
	);
	expect(result).toBe('sent');
});

test('a stale lock whose takeover another sender holds times out instead of spinning', async () => {
	const dir = lockDir();
	writeFileSync(lockFile(dir), '999999\n');
	writeFileSync(`${lockFile(dir)}.takeover`, '');
	await rejectionOf(
		withSendLock({repo: 'r', key: 'STA-1'}, async () => 'sent', {
			dir,
			leaseMs,
			isAlive: pid => pid !== 999_999,
			timeoutMs: 100,
		}),
		SendLockTimeout,
	);
});

test('a lock held by a live process times out instead of waiting forever', async () => {
	const dir = lockDir();
	writeFileSync(lockFile(dir), '4242\n');
	await rejectionOf(
		withSendLock({repo: 'r', key: 'STA-1'}, async () => 'sent', {
			dir,
			leaseMs,
			isAlive: () => true,
			timeoutMs: 100,
		}),
		SendLockTimeout,
	);
});

test('an empty lock file left by a crash is taken over once it is old', async () => {
	const dir = lockDir();
	const file = lockFile(dir);
	writeFileSync(file, '');
	const old = new Date(Date.now() - 60_000);
	utimesSync(file, old, old);
	const result = await withSendLock(
		{repo: 'r', key: 'STA-1'},
		async () => 'sent',
		{
			dir,
			leaseMs,
			timeoutMs: 500,
		},
	);
	expect(result).toBe('sent');
});

test('a sender that judged a lock stale leaves alone the fresh lock another sender took meanwhile', async () => {
	const dir = lockDir();
	const file = lockFile(dir);
	writeFileSync(file, '999999\n');
	await rejectionOf(
		withSendLock({repo: 'r', key: 'STA-1'}, async () => 'sent', {
			dir,
			leaseMs,
			timeoutMs: 100,
			isAlive(pid) {
				if (pid !== 999_999) return true;
				unlinkSync(file);
				writeFileSync(file, '4242\n');
				return false;
			},
		}),
		SendLockTimeout,
	);
	expect(readFileSync(file, 'utf8')).toBe('4242\n');
});

test('a sender whose lock was taken over leaves the new holder lock in place', async () => {
	const dir = lockDir();
	const file = lockFile(dir);
	await withSendLock(
		{repo: 'r', key: 'STA-1'},
		async () => {
			unlinkSync(file);
			writeFileSync(file, '4242\n');
		},
		{dir, leaseMs},
	);
	expect(readFileSync(file, 'utf8')).toBe('4242\n');
});

// A live holder is inside its lease while its send can still be running, so
// taking it over would interleave two sends; past the lease it was abandoned,
// even when its pid has since been reused by a live process.
test('a lock whose live holder is inside its lease is never taken over, and is past it', async () => {
	const dir = lockDir();
	const file = lockFile(dir);
	writeFileSync(file, '4242\n');
	const taken = statSync(file).mtimeMs;
	const sendAt = async (age: number) =>
		withSendLock({repo: 'r', key: 'STA-1'}, async () => 'sent', {
			dir,
			leaseMs,
			isAlive: () => true,
			timeoutMs: 0,
			now: () => taken + age,
		});

	await rejectionOf(sendAt(leaseMs - 1), SendLockTimeout);
	expect(readFileSync(file, 'utf8')).toBe('4242\n');
	expect(await sendAt(leaseMs + 1)).toBe('sent');
});

test('a space key cannot place or remove a lock outside the lock directory', async () => {
	const root = lockDir();
	const dir = path.join(root, 'locks');
	const outside = path.join(root, 'x.lock');
	writeFileSync(outside, '999999\n');
	for (const space of [
		{repo: 'r', key: '../../x'},
		{repo: '..', key: 'x'},
		{repo: 'r', key: '..'},
	]) {
		expect(
			await withSendLock(space, async () => readdirSync(root).sort(), {
				dir,
				leaseMs,
				isAlive: () => false,
			}),
		).toStrictEqual(['locks', 'x.lock']);
	}

	expect(readFileSync(outside, 'utf8')).toBe('999999\n');
});
