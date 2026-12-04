// A space's companion panes under Rex.
//
// `main` is the space's companion block; every other pane is a split block
// (`pappa:p:<repo>:<key>:<name>|d=...|o=...|w=...`) inside the same Rex
// session. Restarting a pane closes its old block and creates a new detached
// block with the same metadata, so the layout host swaps the new block in.
//
// Rex supports both `block.event` paste (typing without Enter) and `send-key`
// / `write`, so `companion keys --no-enter` and `companion_type` with
// `enter: false` work just like tmux.

import {keyName, named} from '../agent-keys.ts';
import {companionLaunch, type LaunchContext} from '../agent-launch.ts';
import type {
	CompanionListing,
	CompanionPane,
	CompanionPanes,
	PaneInputOutcome,
	RunPaneOutcome,
	SpaceRef,
	SplitSpec,
} from '../backend-port.ts';
import {MAIN_PANE, nextSplitOrder} from '../companion-splits.ts';
import type {ResumePane} from '../program-resume.ts';
import type {ResumePanes} from '../resume-panes.ts';
import {deleteBlockMeta, setBlockMeta} from './block-meta.ts';
import {
	closeBlock,
	createDetachedBlock,
	pasteIntoBlock,
	pressKeysInBlock,
	readBlockProcess,
	readBlockScreen,
	readBlockSize,
	type RexPlace,
} from './blocks.ts';
import type {RexClient} from './client.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	type RexFailure,
} from './failure.ts';
import {batchRexKeys} from './keys.ts';
import {syncBlockRecords, withPaneLock} from './resume.ts';
import {listRepoBlocks, type SpaceBlockEntry} from './sessions.ts';

export type RexSplitLaunch = Pick<LaunchContext, 'backend' | 'mainRepoRoot'>;

function paneFailure(failure: RexFailure) {
	return isAbsent(failure) ? ({kind: 'no-pane'} as const) : outcomeOf(failure);
}

export function rexCompanionPanes(deps: {
	client: RexClient;
	place: RexPlace;
	launch: RexSplitLaunch;
	resume?: ResumePanes;
	now?: () => number;
}): CompanionPanes {
	const {client, place, launch, resume} = deps;
	const now = deps.now ?? Date.now;

	const findSpaceCompanion = async (space: SpaceRef) => {
		const listed = await listRepoBlocks(space.repo, place, client);
		if (!listed.ok) {
			return {
				kind: 'unavailable',
				reason: describeFailure(listed.failure),
			} as const;
		}

		if (listed.value.kind === 'none') {
			return {kind: 'no-companion'} as const;
		}

		const {sessionId, entries} = listed.value;
		const forSpace = entries.filter(entry => entry.parsed.key === space.key);
		const companion = forSpace.find(
			(
				entry,
			): entry is SpaceBlockEntry & {
				parsed: Extract<SpaceBlockEntry['parsed'], {kind: 'companion'}>;
			} => entry.parsed.kind === 'companion',
		);
		if (!companion) return {kind: 'no-companion'} as const;

		const compProc = await readBlockProcess(
			sessionId,
			companion.block.block_id,
			client,
		);
		if (!compProc.ok) {
			if (isAbsent(compProc.failure)) return {kind: 'no-companion'} as const;
			return {
				kind: 'unavailable',
				reason: describeFailure(compProc.failure),
			} as const;
		}

		if (compProc.value.last_exit !== null) {
			return {kind: 'no-companion'} as const;
		}

		const splits = forSpace.filter(
			(
				entry,
			): entry is SpaceBlockEntry & {
				parsed: Extract<SpaceBlockEntry['parsed'], {kind: 'split'}>;
			} => entry.parsed.kind === 'split',
		);

		return {
			kind: 'found',
			sessionId,
			companion,
			companionProcess: compProc.value,
			splits,
		} as const;
	};

	const findPane = async (space: SpaceRef, name: string) => {
		const found = await findSpaceCompanion(space);
		if (found.kind === 'unavailable') return found;
		if (found.kind === 'no-companion') return {kind: 'no-pane'} as const;

		if (name === MAIN_PANE) {
			return {
				kind: 'pane',
				sessionId: found.sessionId,
				block: found.companion.block,
				parsed: found.companion.parsed,
				process: found.companionProcess,
			} as const;
		}

		const split = found.splits.find(entry => entry.parsed.name === name);
		if (!split) return {kind: 'no-pane'} as const;

		const proc = await readBlockProcess(
			found.sessionId,
			split.block.block_id,
			client,
		);
		if (!proc.ok) {
			if (isAbsent(proc.failure)) return {kind: 'no-pane'} as const;
			return {
				kind: 'unavailable',
				reason: describeFailure(proc.failure),
			} as const;
		}

		if (proc.value.last_exit !== null) return {kind: 'no-pane'} as const;
		return {
			kind: 'pane',
			sessionId: found.sessionId,
			block: split.block,
			parsed: split.parsed,
			process: proc.value,
		} as const;
	};

	const runPane = async (
		space: SpaceRef,
		name: string,
		pane: ResumePane,
		spec: SplitSpec,
	): Promise<RunPaneOutcome> => {
		const found = await findSpaceCompanion(space);
		if (found.kind === 'unavailable') return found;
		if (found.kind === 'no-companion') {
			return {kind: 'failed', reason: `${space.key} has no companion`};
		}

		const {sessionId, companion, companionProcess, splits} = found;
		const existing =
			name === MAIN_PANE
				? companion
				: splits.find(entry => entry.parsed.name === name);

		let existingCwd: string | undefined;
		let existingLive = false;
		if (existing) {
			if (name === MAIN_PANE) {
				existingLive = true;
				existingCwd =
					companionProcess.foreground?.cwd ?? companionProcess.child?.cwd;
			} else {
				const proc = await readBlockProcess(
					sessionId,
					existing.block.block_id,
					client,
				);
				if (proc.ok && proc.value.last_exit === null) {
					existingLive = true;
					existingCwd = proc.value.foreground?.cwd ?? proc.value.child?.cwd;
				}
			}
		}

		const cwd =
			existingCwd ??
			companionProcess.foreground?.cwd ??
			companionProcess.child?.cwd ??
			process.cwd();

		const label = name === MAIN_PANE ? 'companion' : name;
		const nextMeta =
			name === MAIN_PANE
				? ({
						kind: 'companion',
						repo: space.repo,
						key: space.key,
						seeded: companion.parsed.seeded,
					} as const)
				: ({
						kind: 'split',
						repo: space.repo,
						key: space.key,
						name,
						split:
							existing?.parsed.kind === 'split'
								? existing.parsed.split
								: spec.split,
						order:
							existing?.parsed.kind === 'split'
								? existing.parsed.order
								: nextSplitOrder(
										splits.map(s => s.parsed.order),
										now(),
									),
						size:
							spec.size !== undefined
								? spec.size
								: existing?.parsed.kind === 'split'
									? existing.parsed.size
									: null,
					} as const);

		if (existing) {
			const closed = await closeBlock(
				sessionId,
				existing.block.block_id,
				client,
			);
			if (closed.kind !== 'killed') return closed;
			deleteBlockMeta(place, client, existing.block.block_id);
		}

		const started = companionLaunch(space, cwd, spec.command, launch);
		// A replaced program, or one asked for now, restores nothing.
		const restore = resume?.prepareRestore(
			space,
			pane,
			cwd,
			!existingLive && spec.origin !== 'request',
		);
		const created = await createDetachedBlock(
			sessionId,
			{
				label,
				launch: started,
				files: {restoreFile: restore?.restoreFile, terminalToken: true},
			},
			client,
		);
		await resume?.finishRestore(
			space,
			restore,
			created.ok ? created.value : undefined,
			nextMeta.kind === 'split'
				? {
						split: nextMeta.split,
						size: nextMeta.size,
						order: nextMeta.order,
						command: spec.origin === 'config' ? null : spec.command,
					}
				: undefined,
		);
		if (!created.ok) return outcomeOf(created.failure);
		setBlockMeta(place, client, created.value, nextMeta);
		if (resume)
			await syncBlockRecords(
				resume,
				space.key,
				pane,
				sessionId,
				created.value,
				client,
			);
		return existingLive
			? {kind: 'restarted', replaced: true}
			: {kind: 'created'};
	};

	return {
		async list(space): Promise<CompanionListing> {
			const found = await findSpaceCompanion(space);
			if (found.kind !== 'found') return found;

			const {sessionId, companion, companionProcess, splits} = found;
			const mainSize = await readBlockSize(
				sessionId,
				companion.block.block_id,
				client,
			);
			const mainPane: CompanionPane = {
				name: MAIN_PANE,
				split: null,
				size: null,
				order: 0,
				command:
					companionProcess.foreground?.name ??
					companionProcess.child?.name ??
					'',
				startCommand:
					companionProcess.child?.argv0 ?? companionProcess.child?.name ?? '',
				cols: mainSize.ok ? mainSize.value.columns : null,
				rows: mainSize.ok ? mainSize.value.rows : null,
				shown: companion.block.placement === 'placed',
			};

			const liveSplits: CompanionPane[] = [];
			for (const entry of splits) {
				const [proc, size] = await Promise.all([
					readBlockProcess(sessionId, entry.block.block_id, client),
					readBlockSize(sessionId, entry.block.block_id, client),
				]);
				if (!proc.ok) {
					if (isAbsent(proc.failure)) continue;
					return {
						kind: 'unavailable',
						reason: describeFailure(proc.failure),
					};
				}

				if (proc.value.last_exit !== null) continue;
				liveSplits.push({
					name: entry.parsed.name,
					split: entry.parsed.split,
					size: entry.parsed.size,
					order: entry.parsed.order,
					command: proc.value.foreground?.name ?? proc.value.child?.name ?? '',
					startCommand: proc.value.child?.argv0 ?? proc.value.child?.name ?? '',
					cols: size.ok ? size.value.columns : null,
					rows: size.ok ? size.value.rows : null,
					shown: entry.block.placement === 'placed',
				});
			}

			liveSplits.sort(
				(a, b) => a.order - b.order || a.name.localeCompare(b.name),
			);
			return {
				kind: 'panes',
				seeded: companion.parsed.seeded,
				panes: [mainPane, ...liveSplits],
			};
		},

		async run(space, name, spec) {
			const pane: ResumePane =
				name === MAIN_PANE ? {kind: 'main'} : {kind: 'split', name};
			return withPaneLock(
				place,
				client,
				space.repo,
				space.key,
				pane,
				async () => runPane(space, name, pane, spec),
			);
		},

		async input(space, name, inputs): Promise<PaneInputOutcome> {
			// Validate every key before typing anything so a bad key leaves the pane untouched.
			for (const entry of inputs) {
				if (entry.kind === 'key') {
					const checked = batchRexKeys([entry.key]);
					if (!checked.ok) {
						return {
							kind: 'unsupported',
							what: `the key ${keyName(entry.key)}`,
						};
					}
				}
			}

			const pane = await findPane(space, name);
			if (pane.kind !== 'pane') return pane;

			const {sessionId, block} = pane;
			for (const entry of inputs) {
				if (entry.kind === 'key') {
					const pressed = await pressKeysInBlock(
						sessionId,
						block.block_id,
						[entry.key],
						client,
					);
					if (pressed.kind === 'unsupported') {
						return {
							kind: 'unsupported',
							what: `the key ${keyName(pressed.key)}`,
						};
					}

					if (pressed.kind === 'error')
						return paneFailure(pressed.result.failure);
				} else {
					if (entry.text.length > 0) {
						const pasted = await pasteIntoBlock(
							sessionId,
							block.block_id,
							entry.text,
							client,
						);
						if (!pasted.ok) return paneFailure(pasted.failure);
					}

					if (entry.submit) {
						const entered = await pressKeysInBlock(
							sessionId,
							block.block_id,
							[named('Enter')],
							client,
						);
						if (entered.kind === 'error') {
							return paneFailure(entered.result.failure);
						}
					}
				}
			}

			return {kind: 'sent'};
		},

		async read(space, name, lines) {
			const pane = await findPane(space, name);
			if (pane.kind !== 'pane') return pane;
			const screen = await readBlockScreen(
				pane.sessionId,
				pane.block.block_id,
				{format: 'text', lines},
				client,
			);
			if (screen.ok) return {kind: 'screen', text: screen.value};
			if (isAbsent(screen.failure)) return {kind: 'no-pane'};
			return {kind: 'unavailable', reason: describeFailure(screen.failure)};
		},

		async setSize(space, name, size) {
			if (name === MAIN_PANE) return {kind: 'no-pane'};
			const pane = await findPane(space, name);
			if (pane.kind !== 'pane') return pane;
			if (pane.parsed.kind !== 'split') return {kind: 'no-pane'};
			setBlockMeta(place, client, pane.block.block_id, {
				...pane.parsed,
				size,
			});
			resume?.keepArrangement(space.key, {...pane.parsed, size});
			return {kind: 'done'};
		},

		async close(space, name) {
			if (name === MAIN_PANE) return {kind: 'no-pane'};
			const pane = await findPane(space, name);
			if (pane.kind !== 'pane') return pane;
			const killed = await closeBlock(
				pane.sessionId,
				pane.block.block_id,
				client,
			);
			if (killed.kind === 'killed') {
				deleteBlockMeta(place, client, pane.block.block_id);
				// A split closed on purpose stays closed after a restart.
				resume?.forget(space.key, {kind: 'split', name});
				return {kind: 'done'};
			}

			return killed;
		},

		async markSeeded(space) {
			const pane = await findPane(space, MAIN_PANE);
			if (pane.kind !== 'pane') return pane;
			if (pane.parsed.kind === 'companion' && pane.parsed.seeded) {
				return {kind: 'done'};
			}

			setBlockMeta(place, client, pane.block.block_id, {
				kind: 'companion',
				repo: space.repo,
				key: space.key,
				seeded: true,
			});
			return {kind: 'done'};
		},

		async storedSplits(space) {
			return {kind: 'splits', splits: resume?.storedSplits(space.key) ?? []};
		},
	};
}
