// The rules of `pappardelle companion`'s verbs, the same under every runtime:
// main can't be closed or sized, a pane that isn't there is named with the
// panes that are, and only the space's companion is ever reached, never its
// agent. The runtime's `companionPanes` does what they decide.

import {named, type AgentKey} from './agent-keys.ts';
import type {
	CompanionPane,
	CompanionPanes,
	Failed,
	PaneInput,
	SpaceRef,
	SplitSpec,
	Unavailable,
} from './backend-port.ts';
import {MAIN_PANE, type SplitDirection} from './companion-splits.ts';
import type {ResolvedCompanionSplit} from './config.ts';
import type {PaneWidth} from './layout-sizing.ts';

export class CompanionError extends Error {}

function refusal(space: SpaceRef, outcome: Failed | Unavailable): never {
	throw new CompanionError(
		outcome.kind === 'unavailable'
			? `Could not reach ${space.key}'s companion: ${outcome.reason}`
			: `${space.key}'s companion refused: ${outcome.reason}`,
	);
}

/** The companion's panes, main first and then the splits in the order they were made. */
export async function listCompanion(
	panes: CompanionPanes,
	space: SpaceRef,
): Promise<readonly CompanionPane[]> {
	const listing = await panes.list(space);
	switch (listing.kind) {
		case 'panes': {
			return listing.panes;
		}

		case 'no-companion': {
			throw new CompanionError(
				`No companion running for ${space.key}. Select the space in Pappardelle to start it.`,
			);
		}

		case 'unavailable': {
			return refusal(space, listing);
		}
	}
}

function noPane(name: string, listed: readonly CompanionPane[]): never {
	throw new CompanionError(
		`No companion pane named ${name} (panes: ${listed.map(pane => pane.name).join(', ')})`,
	);
}

/** Throws, naming the panes there are, unless `name` is one of them. */
async function existingPane(
	panes: CompanionPanes,
	space: SpaceRef,
	name: string,
): Promise<readonly CompanionPane[]> {
	const listed = await listCompanion(panes, space);
	if (!listed.some(pane => pane.name === name)) noPane(name, listed);
	return listed;
}

function refuseMainSize(pane: string): void {
	if (pane === MAIN_PANE) {
		throw new CompanionError(
			"main's size is the companion column; use companion width to change it",
		);
	}
}

export type RunResult =
	| {kind: 'created'}
	| {kind: 'restarted'; replaced: boolean};

/** An existing pane is restarted with the command; a missing one is split off main. */
export async function runInCompanion(
	panes: CompanionPanes,
	space: SpaceRef,
	options: {
		pane: string;
		split: SplitDirection;
		size?: PaneWidth;
		command: string;
	},
): Promise<RunResult> {
	if (options.size !== undefined) refuseMainSize(options.pane);
	await listCompanion(panes, space);
	const ran = await panes.run(space, options.pane, {
		command: options.command,
		split: options.split,
		...(options.size === undefined ? {} : {size: options.size}),
		origin: 'request',
	});
	return ran.kind === 'created' || ran.kind === 'restarted'
		? ran
		: refusal(space, ran);
}

export type KeysResult = {kind: 'sent'} | {kind: 'unsupported'; what: string};

/**
 * Text, then Enter unless `enter` is false; or keys, with no Enter after
 * them. Unlike `send`, there is no C-u first: in a program like less or
 * lazygit it is a command of its own.
 */
export async function sendCompanionKeys(
	panes: CompanionPanes,
	space: SpaceRef,
	options: {pane: string; text?: string; keys: AgentKey[]; enter: boolean},
): Promise<KeysResult> {
	const input: PaneInput[] =
		options.keys.length > 0
			? options.keys.map(key => ({kind: 'key', key}))
			: options.text
				? [{kind: 'text', text: options.text, submit: options.enter}]
				: options.enter
					? [{kind: 'key', key: named('Enter')}]
					: [];
	const listed = await existingPane(panes, space, options.pane);
	const sent = await panes.input(space, options.pane, input);
	switch (sent.kind) {
		case 'sent':
		case 'unsupported': {
			return sent;
		}

		case 'no-pane': {
			return noPane(options.pane, listed);
		}

		case 'failed':
		case 'unavailable': {
			return refusal(space, sent);
		}
	}
}

export async function readCompanionPane(
	panes: CompanionPanes,
	space: SpaceRef,
	options: {pane: string; lines: number},
): Promise<string> {
	const listed = await existingPane(panes, space, options.pane);
	const read = await panes.read(space, options.pane, options.lines);
	if (read.kind === 'no-pane') noPane(options.pane, listed);
	if (read.kind === 'unavailable') refusal(space, read);
	// A read runs from `lines` of history through the bottom of the screen,
	// so a short --lines still reads a whole screenful.
	return read.text
		.replace(/\n+$/, '')
		.split('\n')
		.slice(-options.lines)
		.join('\n');
}

async function changed(
	panes: CompanionPanes,
	space: SpaceRef,
	name: string,
	change: () => ReturnType<CompanionPanes['close']>,
): Promise<void> {
	const listed = await existingPane(panes, space, name);
	const outcome = await change();
	if (outcome.kind === 'no-pane') noPane(name, listed);
	if (outcome.kind !== 'done') refusal(space, outcome);
}

/** The size is kept on the split for the TUI to apply. */
export async function resizeCompanionPane(
	panes: CompanionPanes,
	space: SpaceRef,
	options: {pane: string; size: PaneWidth},
): Promise<void> {
	refuseMainSize(options.pane);
	await changed(panes, space, options.pane, async () =>
		panes.setSize(space, options.pane, options.size),
	);
}

export async function closeCompanionPane(
	panes: CompanionPanes,
	space: SpaceRef,
	pane: string,
): Promise<void> {
	if (pane === MAIN_PANE) {
		throw new CompanionError(
			`main can't be closed; use companion run --pane main -- <command> to change it`,
		);
	}

	await changed(panes, space, pane, async () => panes.close(space, pane));
}

/**
 * What seeding a companion's splits came to. `not-due`: it has no companion,
 * was seeded before, or has no config to seed from. `incomplete`: it is
 * seeded again the next time. `started` says whether any split was started.
 */
export type SeedOutcome =
	| {kind: 'seeded'; started: boolean}
	| {kind: 'not-due'}
	| {kind: 'incomplete'; started: boolean; reason: string}
	| Unavailable;

/**
 * Start the configured splits once per companion, so a split the user closes
 * stays closed, then the splits the runtime stored for a restart to bring
 * back. They're made in that order, the configured ones as listed. One that
 * fails to start is tried again the next time.
 */
export async function seedCompanionSplits(
	panes: Pick<CompanionPanes, 'list' | 'run' | 'markSeeded' | 'storedSplits'>,
	space: SpaceRef,
	configured: () => Promise<readonly ResolvedCompanionSplit[] | undefined>,
): Promise<SeedOutcome> {
	const listing = await panes.list(space);
	if (listing.kind === 'unavailable') return listing;
	if (listing.kind !== 'panes' || listing.seeded) return {kind: 'not-due'};
	const splits = await configured();
	// Without a config there are no splits to seed, and an invalid one is
	// seeded once it is fixed.
	if (!splits) return {kind: 'not-due'};
	const stored = await panes.storedSplits(space);
	const toStart: Array<{name: string; spec: SplitSpec}> = [
		...splits.map(split => ({
			name: split.name,
			spec: {
				command: split.command,
				split: split.split,
				...(split.size === undefined ? {} : {size: split.size}),
				origin: 'config' as const,
			},
		})),
		...(stored.kind === 'splits' ? stored.splits : [])
			.filter(split => !splits.some(each => each.name === split.name))
			.map(split => ({
				name: split.name,
				spec: {
					command: split.command,
					split: split.split,
					...(split.size === null ? {} : {size: split.size}),
					origin: 'stored' as const,
				},
			})),
	];
	const failures: string[] = [];
	let started = false;
	for (const {name, spec} of toStart) {
		if (listing.panes.some(pane => pane.name === name)) continue;
		const ran = await panes.run(space, name, spec);
		if (ran.kind === 'created' || ran.kind === 'restarted') {
			started = true;
		} else {
			failures.push(`${name}: ${ran.reason}`);
		}
	}

	if (failures.length > 0)
		return {kind: 'incomplete', started, reason: failures.join('; ')};
	const marked = await panes.markSeeded(space);
	switch (marked.kind) {
		case 'done': {
			return {kind: 'seeded', started};
		}

		case 'no-pane': {
			return {kind: 'incomplete', started, reason: 'the companion is gone'};
		}

		case 'failed':
		case 'unavailable': {
			return {kind: 'incomplete', started, reason: marked.reason};
		}
	}
}

function shownText(shown: boolean | null): string {
	if (shown === null) return 'shown unknown';
	return shown ? 'shown' : '';
}

function sizeText(pane: CompanionPane): string {
	return pane.cols === null || pane.rows === null
		? ''
		: `${pane.cols}x${pane.rows}`;
}

export function formatPaneList(panes: readonly CompanionPane[]): string {
	return panes
		.map(pane =>
			[
				pane.name,
				pane.command,
				sizeText(pane),
				pane.split
					? `${pane.split}${pane.size === null ? '' : ` ${pane.size}`}`
					: '',
				shownText(pane.shown),
			]
				.filter(Boolean)
				.join('  '),
		)
		.join('\n');
}
