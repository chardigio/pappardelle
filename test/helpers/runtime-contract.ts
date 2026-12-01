import {expect, test} from 'bun:test';
import type {
	SpaceRef,
	StartPolicy,
	TerminalRuntime,
} from '../../source/backend-port.ts';

/** A runtime under test, a space it can start, and the same runtime with its program out of reach. */
export type RuntimeHarness = {
	runtime: TerminalRuntime;
	space: SpaceRef;
	/** Starts a program that keeps running until it is killed. */
	start: StartPolicy;
	down: TerminalRuntime;
};

/**
 * What every runtime answers the same way. `make` runs inside each test, so
 * what it sets up is undone when that test ends.
 */
export function runtimeContract(
	name: string,
	make: () => Promise<RuntimeHarness>,
	define: typeof test = test,
): void {
	define(
		`${name}: ensure starts a program once and then finds it running`,
		async () => {
			const {runtime, space, start} = await make();
			expect(await runtime.ensureAgent(space, start)).toEqual({
				kind: 'started',
			});
			expect(await runtime.ensureAgent(space, start)).toEqual({
				kind: 'running',
			});
			expect(await runtime.ensureCompanion(space, start)).toEqual({
				kind: 'started',
			});
			expect(await runtime.ensureCompanion(space, start)).toEqual({
				kind: 'running',
			});
		},
	);

	define(
		`${name}: a held-back space with nothing running starts nothing`,
		async () => {
			const {runtime, space} = await make();
			const existingOnly: StartPolicy = {kind: 'existing-only'};
			expect(await runtime.ensureAgent(space, existingOnly)).toEqual({
				kind: 'held-back',
			});
			expect(await runtime.ensureCompanion(space, existingOnly)).toEqual({
				kind: 'held-back',
			});
			const live = await runtime.liveSpaces(space.repo);
			expect(live.kind === 'live' && live.keys.has(space.key)).toBe(false);
		},
	);

	define(`${name}: a killed space is no longer live`, async () => {
		const {runtime, space, start} = await make();
		await runtime.ensureAgent(space, start);
		await runtime.ensureCompanion(space, start);
		const before = await runtime.liveSpaces(space.repo);
		expect(before.kind === 'live' && before.keys.has(space.key)).toBe(true);

		expect(await runtime.kill(space)).toEqual({kind: 'killed'});
		const after = await runtime.liveSpaces(space.repo);
		expect(after.kind).toBe('live');
		expect(after.kind === 'live' && after.keys.has(space.key)).toBe(false);
	});

	define(
		`${name}: a kill nobody could be asked about is unavailable`,
		async () => {
			const {down, space} = await make();
			const killed = await down.kill(space);
			expect(killed.kind).toBe('unavailable');
		},
	);
}
