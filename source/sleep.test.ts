import {expect, test} from 'bun:test';
import {raceTimeout, sleep, TIMED_OUT} from './sleep.ts';
import {runProcess} from './subprocess.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';

const moduleUrl = new URL('sleep.ts', import.meta.url).href;

test('a sleep resolves once its time is up', async () => {
	const started = performance.now();
	await sleep(50, new AbortController().signal);
	expect(performance.now() - started).toBeGreaterThanOrEqual(45);
});

test('an abort rejects the sleep with its reason at once', async () => {
	const controller = new AbortController();
	const started = performance.now();
	const slept = sleep(60_000, controller.signal);
	const reason = new Error('decided');
	controller.abort(reason);
	expect(await rejectionOf(slept)).toBe(reason);
	expect(performance.now() - started).toBeLessThan(1000);
});

test('a signal aborted before the sleep rejects it', async () => {
	const controller = new AbortController();
	const reason = new Error('already');
	controller.abort(reason);
	expect(await rejectionOf(sleep(60_000, controller.signal))).toBe(reason);
});

test('an aborted sleep keeps the process from exiting no longer', async () => {
	const outcome = await runProcess(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import {sleep} from ${JSON.stringify(moduleUrl)};
const controller = new AbortController();
const slept = sleep(60_000, controller.signal).catch(() => {});
controller.abort();
await slept;`,
		],
		{timeoutMs: 10_000},
	);
	expect(outcome).toMatchObject({kind: 'exited', code: 0});
});

test('a race against a timeout gives the work its value when it ends first', async () => {
	expect(await raceTimeout(Promise.resolve('done'), 60_000)).toBe('done');
});

test('a race against a timeout gives TIMED_OUT when the work outlasts it', async () => {
	expect(await raceTimeout(new Promise(() => {}), 10)).toBe(TIMED_OUT);
});

test('a race the work won keeps the process from exiting no longer', async () => {
	const started = performance.now();
	const outcome = await runProcess(
		process.execPath,
		[
			'--input-type=module',
			'-e',
			`import {raceTimeout} from ${JSON.stringify(moduleUrl)};
await raceTimeout(Promise.resolve(), 60_000);`,
		],
		{timeoutMs: 10_000},
	);
	expect(outcome).toMatchObject({kind: 'exited', code: 0});
	expect(performance.now() - started).toBeLessThan(5000);
});
