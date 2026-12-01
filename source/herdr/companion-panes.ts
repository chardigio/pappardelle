// A space's companion panes under herdr-core. main is the companion terminal
// itself; every other pane is a split, an hc terminal of its own labelled
// with the space, `pappardelle.kind=split` and its arrangement, which the
// host shows beside main.
//
// hc has no restart in place: an address belongs to one run of a program. A
// pane is restarted by ending its terminal and running a new one under the
// same name and labels, so whatever showed the old one must show it again.

import {keyName} from '../agent-keys.ts';
import {
	companionLaunch,
	launchArgv,
	type LaunchContext,
} from '../agent-launch.ts';
import type {
	CompanionListing,
	CompanionPane,
	CompanionPanes,
	KillOutcome,
	PaneInputOutcome,
	SpaceRef,
} from '../backend-port.ts';
import {
	isSplitDirection,
	MAIN_PANE,
	nextSplitOrder,
	splitSessionName,
} from '../companion-splits.ts';
import {parsePaneWidth} from '../layout-sizing.ts';
import {shellQuote} from '../shell-quote.ts';
import {hcKeyName} from './agent-input.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	type HerdrFailure,
} from './failure.ts';
import {sessionNames} from './sessions.ts';
import {
	findTerminalsByLabels,
	KIND_LABEL,
	killTerminal,
	labelTerminal,
	lookupTerminal,
	pressKeys,
	readScreen,
	removeTerminal,
	REPO_LABEL,
	runTerminal,
	SEEDED_LABEL,
	SESSION_LABEL,
	sendText,
	SPACE_LABEL,
	SPLIT_DIRECTION_LABEL,
	SPLIT_ORDER_LABEL,
	SPLIT_SIZE_LABEL,
	type Core,
	type TerminalFacts,
} from './terminals.ts';

/** What a split's program needs to know of the process starting it. */
export type SplitLaunch = Pick<LaunchContext, 'backend' | 'mainRepoRoot'>;

/** hc has no call that types text without pressing Enter after it. */
const TEXT_WITHOUT_ENTER = 'typing into a companion pane without Enter';

function companionSession(space: SpaceRef): string {
	return sessionNames(space.key, space.repo).companion;
}

function paneSession(space: SpaceRef, name: string): string {
	const companion = companionSession(space);
	return name === MAIN_PANE ? companion : splitSessionName(companion, name);
}

function paneOf(
	name: string,
	terminal: TerminalFacts,
	split: boolean,
): CompanionPane {
	const {labels} = terminal;
	const direction = labels[SPLIT_DIRECTION_LABEL];
	return {
		name,
		split: split && isSplitDirection(direction) ? direction : null,
		size: split ? parsePaneWidth(labels[SPLIT_SIZE_LABEL] ?? '') : null,
		order: split ? Number(labels[SPLIT_ORDER_LABEL]) || 0 : 0,
		command: terminal.foreground?.name ?? '',
		startCommand: terminal.args.map(arg => shellQuote(arg)).join(' '),
		cols: terminal.cols,
		rows: terminal.rows,
		shown: null,
	};
}

/** The outcome of a call on one pane that hc refused or could not take. */
function paneFailure(failure: HerdrFailure) {
	return isAbsent(failure) ? ({kind: 'no-pane'} as const) : outcomeOf(failure);
}

/** Every split of a space, finished ones too: the first half of killing it. */
export async function removeSplits(
	space: SpaceRef,
	core: Core,
): Promise<KillOutcome> {
	const splits = await findTerminalsByLabels(
		{
			[SPACE_LABEL]: space.key,
			[REPO_LABEL]: space.repo,
			[KIND_LABEL]: 'split',
		},
		{all: true},
		core,
	);
	if (!splits.ok) return outcomeOf(splits.failure);
	for (const split of splits.value) {
		const removed = await removeTerminal(split, core);
		if (removed.kind !== 'killed') return removed;
	}

	return {kind: 'killed'};
}

export function herdrCompanionPanes(deps: {
	core: Core;
	launch: SplitLaunch;
	now?: () => number;
}): CompanionPanes {
	const {core, launch} = deps;
	const now = deps.now ?? Date.now;

	/** The live companion and its live splits, by name, in one listing. */
	const listed = async (space: SpaceRef) => {
		const terminals = await findTerminalsByLabels(
			{[SPACE_LABEL]: space.key, [REPO_LABEL]: space.repo},
			{all: false},
			core,
		);
		if (!terminals.ok) {
			return {
				kind: 'unavailable',
				reason: describeFailure(terminals.failure),
			} as const;
		}

		const prefix = splitSessionName(companionSession(space), '');
		const companion = terminals.value.find(
			terminal => terminal.labels[KIND_LABEL] === 'companion',
		);
		const splits = new Map<string, TerminalFacts>();
		for (const terminal of terminals.value) {
			const session = terminal.labels[SESSION_LABEL] ?? '';
			if (terminal.labels[KIND_LABEL] === 'split' && session.startsWith(prefix))
				splits.set(session.slice(prefix.length), terminal);
		}

		return {kind: 'listed', companion, splits} as const;
	};

	/** A pane's live terminal. */
	const live = async (space: SpaceRef, name: string) => {
		const lookup = await lookupTerminal(paneSession(space, name), core);
		switch (lookup.kind) {
			case 'found': {
				return lookup;
			}

			case 'finished':
			case 'absent': {
				return {kind: 'no-pane'} as const;
			}

			case 'unavailable': {
				return lookup;
			}
		}
	};

	return {
		async list(space): Promise<CompanionListing> {
			const found = await listed(space);
			if (found.kind !== 'listed') return found;
			if (!found.companion) return {kind: 'no-companion'};
			const splits = [...found.splits]
				.map(([name, terminal]) => paneOf(name, terminal, true))
				.filter(pane => pane.split !== null)
				.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
			return {
				kind: 'panes',
				seeded: found.companion.labels[SEEDED_LABEL] === '1',
				panes: [paneOf(MAIN_PANE, found.companion, false), ...splits],
			};
		},

		async run(space, name, spec) {
			const found = await listed(space);
			if (found.kind !== 'listed') return found;
			const {companion} = found;
			if (!companion) {
				return {kind: 'failed', reason: `${space.key} has no companion`};
			}

			const sessionName = paneSession(space, name);
			const existing = name === MAIN_PANE ? companion : found.splits.get(name);
			const labels: Record<string, string> = existing
				? {...existing.labels}
				: {
						[SPLIT_DIRECTION_LABEL]: spec.split,
						[SPLIT_ORDER_LABEL]: String(
							nextSplitOrder(
								[...found.splits.values()].map(
									split => Number(split.labels[SPLIT_ORDER_LABEL]) || 0,
								),
								now(),
							),
						),
					};
			if (name !== MAIN_PANE && spec.size !== undefined)
				labels[SPLIT_SIZE_LABEL] = String(spec.size);

			// A finished run would keep its record under the name.
			const cleared = await killTerminal(sessionName, core);
			if (cleared.kind !== 'killed') return cleared;
			const started = companionLaunch(
				space,
				existing?.cwd ?? companion.cwd,
				spec.command,
				launch,
			);
			const argv = launchArgv(started);
			const {cwd, env} = started;
			const ran = await runTerminal(
				{
					sessionName,
					spaceKey: space.key,
					kind: name === MAIN_PANE ? 'companion' : 'split',
					repoName: space.repo,
					...(argv.length === 0 ? {} : {argv}),
					cwd,
					env,
					extraLabels: labels,
				},
				core,
			);
			if (!ran.ok) return outcomeOf(ran.failure);
			return existing ? {kind: 'restarted', replaced: true} : {kind: 'created'};
		},

		async input(space, name, inputs): Promise<PaneInputOutcome> {
			const writes: Array<{keys: string[]} | {text: string}> = [];
			for (const input of inputs) {
				if (input.kind === 'key') {
					const key = hcKeyName(input.key);
					if (key === null) {
						return {kind: 'unsupported', what: `the key ${keyName(input.key)}`};
					}

					writes.push({keys: [key]});
				} else if (input.submit) {
					writes.push({text: input.text});
				} else {
					return {kind: 'unsupported', what: TEXT_WITHOUT_ENTER};
				}
			}

			const pane = await live(space, name);
			if (pane.kind !== 'found') return pane;
			const {address} = pane.terminal;
			for (const write of writes) {
				const wrote =
					'keys' in write
						? await pressKeys(address, write.keys, core)
						: await sendText(address, write.text, core);
				if (!wrote.ok) return paneFailure(wrote.failure);
			}

			return {kind: 'sent'};
		},

		async read(space, name, lines) {
			const lookup = await lookupTerminal(paneSession(space, name), core);
			if (lookup.kind === 'unavailable') return lookup;
			if (lookup.kind === 'absent') return {kind: 'no-pane'};
			const screen = await readScreen(lookup.terminal.address, lines, core);
			if (screen.ok) return {kind: 'screen', text: screen.value};
			if (isAbsent(screen.failure)) return {kind: 'no-pane'};
			return {kind: 'unavailable', reason: describeFailure(screen.failure)};
		},

		async setSize(space, name, size) {
			if (name === MAIN_PANE) return {kind: 'no-pane'};
			const pane = await live(space, name);
			if (pane.kind !== 'found') return pane;
			const labelled = await labelTerminal(
				pane.terminal.address,
				{[SPLIT_SIZE_LABEL]: String(size)},
				core,
			);
			return labelled.ok ? {kind: 'done'} : paneFailure(labelled.failure);
		},

		async close(space, name) {
			if (name === MAIN_PANE) return {kind: 'no-pane'};
			const pane = await live(space, name);
			if (pane.kind !== 'found') return pane;
			const killed = await killTerminal(paneSession(space, name), core);
			return killed.kind === 'killed' ? {kind: 'done'} : killed;
		},

		async markSeeded(space) {
			const pane = await live(space, MAIN_PANE);
			if (pane.kind !== 'found') return pane;
			const labelled = await labelTerminal(
				pane.terminal.address,
				{[SEEDED_LABEL]: '1'},
				core,
			);
			return labelled.ok ? {kind: 'done'} : paneFailure(labelled.failure);
		},

		// Program resume is tmux's alone: a split hc lost is not brought back.
		async storedSplits() {
			return {kind: 'unsupported'};
		},
	};
}
