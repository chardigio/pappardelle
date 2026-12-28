import {afterAll, onTestFinished} from 'bun:test';

type Step = () => unknown;

/** Registers what to undo when a test, or a file's tests, end. */
export type Cleanup = (step: Step) => void;

let steps: Step[] | undefined;

async function runLastFirst(registered: Step[]): Promise<void> {
	let failure: {error: unknown} | undefined;
	for (const each of registered.reverse()) {
		try {
			await each();
		} catch (error) {
			failure ??= {error};
		}
	}

	if (failure) throw failure.error;
}

/**
 * Undo something when the running test ends, pass or fail. Steps run last
 * registered first, so a server is stopped before the directory it lives in
 * is removed, and every step runs even when one throws; the first error then
 * fails the test.
 */
export function teardown(step: Step): void {
	if (steps === undefined) {
		const registered: Step[] = [];
		steps = registered;
		onTestFinished(async () => {
			steps = undefined;
			await runLastFirst(registered);
		});
	}

	steps.push(step);
}

/**
 * `teardown` for what a whole file shares: undone after the file's last test.
 * Call it at the top of the file, since `afterAll` can't be registered later.
 */
export function fileTeardown(): Cleanup {
	const registered: Step[] = [];
	afterAll(async () => runLastFirst(registered));
	return step => registered.push(step);
}

/** Set an env var for the current test and restore its prior value on teardown. */
export function setTestEnv(name: string, value: string | undefined): void {
	const previous = process.env[name];
	if (value === undefined) Reflect.deleteProperty(process.env, name);
	else process.env[name] = value;
	teardown(() => {
		if (previous === undefined) Reflect.deleteProperty(process.env, name);
		else process.env[name] = previous;
	});
}
