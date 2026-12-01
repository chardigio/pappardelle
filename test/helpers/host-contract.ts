import {expect, test} from 'bun:test';
import type {
	LayoutHost,
	LayoutSession,
	ShowRequest,
	SpaceRef,
	TerminalRuntime,
} from '../../source/backend-port.ts';
import {layoutInputs} from '../../source/layout-plan.ts';

/** A layout session under test, the runtime its spaces run in, and what reached its viewers. */
export type HostHarness = {
	session: LayoutSession;
	runtime: TerminalRuntime;
	space: SpaceRef;
	/** A show that starts the space's programs when they do not run. */
	request: ShowRequest;
	/** How many times a viewer was pointed at a space so far. */
	viewerTargets: () => number;
};

export const INPUTS = layoutInputs(null, 1);

/** Sets the host up, failing the test when it does not lay anything out. */
export async function readySession(host: LayoutHost): Promise<LayoutSession> {
	const setup = await host.setup(INPUTS);
	if (setup.kind !== 'ready') throw new Error(`not laid out: ${setup.kind}`);
	return setup.layout;
}

/**
 * What every layout session answers the same way. `make` runs inside each
 * test, so what it sets up is undone when that test ends.
 */
export function hostContract(
	name: string,
	make: () => Promise<HostHarness>,
): void {
	test(`${name}: a space killed while shown is attached again when shown again`, async () => {
		const {session, runtime, space, request, viewerTargets} = await make();
		expect(await session.show(space, request)).toEqual({kind: 'shown'});
		expect(await session.show(space, request)).toEqual({kind: 'shown'});
		const before = viewerTargets();

		expect(await runtime.kill(space)).toEqual({kind: 'killed'});
		session.forget(space);
		expect(await session.show(space, request)).toEqual({kind: 'shown'});
		expect(viewerTargets()).toBeGreaterThan(before);
	});
}
