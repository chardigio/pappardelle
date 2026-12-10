import {expect, test} from 'bun:test';
import type {
	CompanionListing,
	SpaceRef,
	StartPolicy,
	TerminalRuntime,
} from '../../source/backend-port.ts';
import {named} from '../../source/agent-keys.ts';
import {seedCompanionSplits} from '../../source/companion.ts';
import {until} from './wait.ts';

/** A runtime whose space can start a companion, and the same runtime out of reach. */
export type CompanionHarness = {
	runtime: TerminalRuntime;
	space: SpaceRef;
	/** Starts a companion that keeps running until it is killed. */
	start: StartPolicy;
	down: TerminalRuntime;
	/** A restarted pane runs under a new terminal, which its viewer must show again. */
	replaces: boolean;
	/** How long typed text may take to show in a pane. */
	timeoutMs: number;
};

const names = (listing: CompanionListing) =>
	listing.kind === 'panes' ? listing.panes.map(pane => pane.name) : listing;

/**
 * What every runtime's companion panes answer the same way. `make` runs inside
 * each test, so what it sets up is undone when that test ends.
 */
export function companionPanesContract(
	name: string,
	make: () => Promise<CompanionHarness>,
	define: typeof test = test,
): void {
	const started = async () => {
		const harness = await make();
		await harness.runtime.ensureCompanion(harness.space, harness.start);
		return {...harness, panes: harness.runtime.companionPanes};
	};

	define(`${name}: a space with no companion has no panes`, async () => {
		const {runtime, space} = await make();
		expect(await runtime.companionPanes.list(space)).toEqual({
			kind: 'no-companion',
		});
	});

	define(
		`${name}: a listing nobody could be asked for is unavailable`,
		async () => {
			const {down, space} = await make();
			const listing = await down.companionPanes.list(space);
			expect(listing.kind).toBe('unavailable');
		},
	);

	define(`${name}: run makes a pane, then restarts it`, async () => {
		const {panes, space, replaces} = await started();
		expect(
			await panes.run(space, 'logs', {
				command: 'cat',
				split: 'down',
				origin: 'request',
			}),
		).toEqual({kind: 'created'});
		expect(
			await panes.run(space, 'logs', {
				command: 'cat',
				split: 'down',
				origin: 'request',
			}),
		).toEqual({kind: 'restarted', replaced: replaces});
		expect(names(await panes.list(space))).toEqual(['main', 'logs']);
	});

	define(
		`${name}: the splits list in the order they were made, as they were asked for`,
		async () => {
			const {panes, space} = await started();
			await panes.run(space, 'tests', {
				command: 'cat',
				split: 'down',
				size: '30%',
				origin: 'request',
			});
			await panes.run(space, 'app', {
				command: 'cat',
				split: 'right',
				size: 12,
				origin: 'request',
			});
			const listing = await panes.list(space);
			expect(
				listing.kind === 'panes'
					? listing.panes.map(pane => [pane.name, pane.split, pane.size])
					: listing,
			).toEqual([
				['main', null, null],
				['tests', 'down', '30%'],
				['app', 'right', 12],
			]);

			expect(await panes.setSize(space, 'tests', 8)).toEqual({kind: 'done'});
			const resized = await panes.list(space);
			expect(
				resized.kind === 'panes' &&
					resized.panes.find(pane => pane.name === 'tests')?.size,
			).toBe(8);
		},
	);

	define(
		`${name}: text typed into a pane shows in that pane only`,
		async () => {
			const {panes, space, timeoutMs} = await started();
			await panes.run(space, 'echo', {
				command: 'cat',
				split: 'down',
				origin: 'request',
			});
			expect(
				await panes.input(space, 'echo', [
					{kind: 'text', text: 'hello-split', submit: true},
				]),
			).toEqual({kind: 'sent'});
			let shown = '';
			await until(
				async () => {
					const read = await panes.read(space, 'echo', 20);
					shown = read.kind === 'screen' ? read.text : read.kind;
					return shown.includes('hello-split');
				},
				{frame: () => shown, timeoutMs},
			);
			const main = await panes.read(space, 'main', 20);
			expect(main.kind === 'screen' && main.text.includes('hello-split')).toBe(
				false,
			);
		},
		60_000,
	);

	define(`${name}: a closed split is gone`, async () => {
		const {panes, space} = await started();
		await panes.run(space, 'logs', {
			command: 'cat',
			split: 'down',
			origin: 'request',
		});
		expect(await panes.close(space, 'logs')).toEqual({kind: 'done'});
		expect(names(await panes.list(space))).toEqual(['main']);
		expect(await panes.close(space, 'logs')).toEqual({kind: 'no-pane'});
		expect(
			await panes.input(space, 'logs', [{kind: 'key', key: named('Enter')}]),
		).toEqual({kind: 'no-pane'});
	});

	define(`${name}: killing a space leaves no split behind`, async () => {
		const {runtime, panes, space, start} = await started();
		await panes.run(space, 'logs', {
			command: 'cat',
			split: 'down',
			origin: 'request',
		});
		expect(await runtime.kill(space)).toEqual({kind: 'killed'});
		await runtime.ensureCompanion(space, start);
		expect(names(await panes.list(space))).toEqual(['main']);
	});

	define(
		`${name}: the configured splits are started once, so a closed one stays closed`,
		async () => {
			const {panes, space} = await started();
			const configured = async () => [
				{name: 'tests', command: 'cat', split: 'down' as const},
				{name: 'app', command: 'cat', split: 'right' as const},
			];
			expect(await seedCompanionSplits(panes, space, configured)).toEqual({
				kind: 'seeded',
				started: true,
			});
			expect(names(await panes.list(space))).toEqual(['main', 'tests', 'app']);
			await panes.close(space, 'tests');

			expect(await seedCompanionSplits(panes, space, configured)).toEqual({
				kind: 'not-due',
			});
			expect(names(await panes.list(space))).toEqual(['main', 'app']);
		},
	);
}
