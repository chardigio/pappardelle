import {mkdir, readdir, utimes, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {holdLockInParent, shortLockWaits} from '../test/helpers/held-lock.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {withFileLock} from './file-lock.ts';

const fileLockModule = path.join(import.meta.dir, 'file-lock.ts');

/** Bun running `body` with the lock module imported and `target` as argv[1]. */
function lockProcess(body: string, target: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			'-e',
			`import {withFileLock} from ${JSON.stringify(fileLockModule)};\n${body}`,
			target,
		],
		{stdin: 'pipe', stdout: 'pipe', stderr: 'inherit'},
	);
	teardown(async () => {
		child.kill('SIGKILL');
		await child.exited;
	});
	return child;
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	let text = '';
	while (!text.includes('\n')) {
		const {done, value} = await reader.read();
		if (done) break;
		text += decoder.decode(value, {stream: true});
	}

	reader.releaseLock();
	return text.split('\n')[0]!;
}

/** Another process that takes the lock and keeps it until its stdin closes. */
async function holderProcess(target: string) {
	const holder = lockProcess(
		`await withFileLock(process.argv[1], async () => {
			console.log('held');
			await Bun.stdin.text();
		});`,
		target,
	);
	expect(await firstLine(holder.stdout)).toBe('held');
	return holder;
}

test('two processes that update one file under the lock lose no update', async () => {
	const directory = tempDir('papp-lock-');
	const counter = path.join(directory, 'counter');
	const start = path.join(directory, 'start');
	await Bun.write(counter, '0');
	const updater = () =>
		lockProcess(
			`const start = ${JSON.stringify(start)};
			console.log('ready');
			while (!(await Bun.file(start).exists())) await Bun.sleep(2);
			for (let i = 0; i < 40; i++) {
				const locked = await withFileLock(process.argv[1], async () => {
					const n = Number(await Bun.file(process.argv[1]).text());
					await Bun.sleep(1);
					await Bun.write(process.argv[1], String(n + 1));
				});
				if (locked.kind !== 'acquired') throw new Error(locked.kind);
			}`,
			counter,
		);
	const updaters = [updater(), updater()];
	for (const each of updaters)
		expect(await firstLine(each.stdout)).toBe('ready');
	await Bun.write(start, '');

	expect(await Promise.all(updaters.map(async each => each.exited))).toEqual([
		0, 0,
	]);
	expect(await Bun.file(counter).text()).toBe('80');
}, 20_000);

test('a lock whose owner was killed is taken at once', async () => {
	const target = path.join(tempDir('papp-lock-'), 'guarded');
	const holder = await holderProcess(target);
	holder.kill('SIGKILL');
	await holder.exited;
	shortLockWaits(2000);

	const started = Date.now();
	const locked = await withFileLock(target, async () =>
		readdir(`${target}.lock`),
	);

	expect(Date.now() - started).toBeLessThan(1000);
	expect(locked.kind).toBe('acquired');
	if (locked.kind !== 'acquired') return;
	expect(locked.value).toHaveLength(1);
	expect(locked.value[0]).not.toStartWith(`${holder.pid}-`);
});

test('a lock whose owner died and whose pid went to a later process is taken at once', async () => {
	const target = path.join(tempDir('papp-lock-'), 'guarded');
	const later = Bun.spawn(['sleep', '30']);
	teardown(async () => {
		later.kill('SIGKILL');
		await later.exited;
	});
	const marker = `${later.pid}-${crypto.randomUUID()}`;
	await mkdir(`${target}.lock`);
	await writeFile(
		path.join(`${target}.lock`, marker),
		'Mon Dec  7 09:00:00 2026',
	);
	shortLockWaits(2000);

	const started = Date.now();
	const locked = await withFileLock(target, async () =>
		readdir(`${target}.lock`),
	);

	expect(Date.now() - started).toBeLessThan(1000);
	expect(locked.kind).toBe('acquired');
	if (locked.kind !== 'acquired') return;
	expect(locked.value).not.toContain(marker);
});

test('a live holder keeps the lock however old it is, and the waiter times out without running', async () => {
	const target = path.join(tempDir('papp-lock-'), 'guarded');
	const holder = await holderProcess(target);
	const longAgo = new Date(Date.now() - 3_600_000);
	await utimes(`${target}.lock`, longAgo, longAgo);
	shortLockWaits(200);
	let ran = false;

	const started = Date.now();
	const locked = await withFileLock(target, () => {
		ran = true;
	});

	expect(Date.now() - started).toBeGreaterThanOrEqual(200);
	expect(locked).toEqual({kind: 'timed-out', lockPath: `${target}.lock`});
	expect(ran).toBe(false);

	holder.stdin.end();
	expect(await holder.exited).toBe(0);
	expect(await withFileLock(target, () => 'entered')).toEqual({
		kind: 'acquired',
		value: 'entered',
	});
});

test('a caller queued in this process starts its wait at its turn, so a long holder before it does not time it out', async () => {
	const target = path.join(tempDir('papp-lock-'), 'guarded');
	shortLockWaits(100);
	const first = withFileLock(target, async () => Bun.sleep(300));
	const second = withFileLock(target, () => 'entered');

	const firstOutcome = await first;
	expect(firstOutcome.kind).toBe('acquired');
	expect(await second).toEqual({kind: 'acquired', value: 'entered'});
});

test('a wait for a lock another process holds ends, not taken, once its signal aborts', async () => {
	const target = path.join(tempDir('file-lock-abort-'), 'pane');
	await holdLockInParent(target);
	const controller = new AbortController();
	setTimeout(() => {
		controller.abort();
	}, 50);
	let ran = false;

	const outcome = await withFileLock(
		target,
		() => {
			ran = true;
		},
		{timeoutMs: 3000, signal: controller.signal},
	);

	expect(outcome).toEqual({kind: 'aborted', lockPath: `${target}.lock`});
	expect(ran).toBe(false);
});
