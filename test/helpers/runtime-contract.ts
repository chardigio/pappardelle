import {realpathSync} from 'node:fs';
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
	/** Starts a program that keeps running until it is killed, in `cwd`. */
	start: StartPolicy;
	cwd: string;
	down: TerminalRuntime;
	/** The same runtime as a process in the space's running agent sees it. */
	inside: (space: SpaceRef) => Promise<TerminalRuntime>;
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
			const existingOnly: StartPolicy = {
				kind: 'existing-only',
				because: 'invalid-config',
			};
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

	define(`${name}: a started agent's facts say where it runs`, async () => {
		const {runtime, space, start, cwd} = await make();
		await runtime.ensureAgent(space, start);
		const lookup = await runtime.agentFacts(space);
		expect(lookup.kind).toBe('agent');
		const facts = lookup.kind === 'agent' ? lookup.facts : null;
		expect(facts?.exited).toBe(false);
		expect(realpathSync(facts?.cwd ?? '')).toBe(realpathSync(cwd));
		const listed = await runtime.agents(space.repo);
		expect(listed.kind === 'agents' && listed.facts.has(space.key)).toBe(true);

		await runtime.kill(space);
		expect(await runtime.agentFacts(space)).toEqual({kind: 'no-session'});
	});

	define(
		`${name}: inside a space's agent, the current space is that agent`,
		async () => {
			const {runtime, space, start, inside} = await make();
			expect(await runtime.currentSpace(space.repo)).toEqual({kind: 'none'});
			await runtime.ensureAgent(space, start);
			const inAgent = await inside(space);
			expect(await inAgent.currentSpace(space.repo)).toEqual({
				kind: 'space',
				key: space.key,
				role: 'agent',
			});
		},
	);
}
