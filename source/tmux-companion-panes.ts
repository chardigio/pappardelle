// A space's companion panes under tmux. main is the companion session's own
// pane, named with the pane user option @pappa_pane; every other pane is a
// split, a session of its own whose arrangement lives in session options (see
// companion-splits.ts), which the TUI shows in a framed pane beside main.

import {paneCommand, PROGRAM_TTY_OPTION} from './proxied-program.ts';
import type {
	CompanionListing,
	CompanionPane,
	CompanionPanes,
	Failed,
	PaneChange,
	SpaceRef,
	Unavailable,
} from './backend-port.ts';
import {
	MAIN_PANE,
	SPLIT_LIST_FORMAT,
	nextSplitOrder,
	parseCompanionListing,
	splitOptionArgs,
	type CompanionSplit,
} from './companion-splits.ts';
import type {SpaceIdentity} from './space-identity.ts';
import {
	createCompanionSplit,
	exactSessionTarget,
	respawnCompanionPane,
	type SendTmuxRunner,
	type TmuxSpaces,
} from './tmux.ts';
import {answeredStdout, tmuxFailure, type TmuxResult} from './tmux-result.ts';
import {tmuxKeyName} from './tmux-send.ts';

type TmuxPane = {
	paneId: string;
	name: string | null;
	command: string;
	/** The tty its graphics proxy runs the program on, or empty. */
	programTty: string;
	width: number;
	height: number;
	attached: boolean;
	startCommand: string;
};

const PANE_FORMAT = [
	'#{pane_id}',
	'#{@pappa_pane}',
	'#{pane_current_command}',
	'#{pane_width}',
	'#{pane_height}',
	'#{session_attached}',
	`#{${PROGRAM_TTY_OPTION}}`,
	'#{pane_start_command}',
].join('\t');

function parsePanes(stdout: string): TmuxPane[] {
	return stdout
		.split('\n')
		.filter(Boolean)
		.map(line => {
			const [
				paneId,
				name,
				command,
				width,
				height,
				attached,
				programTty,
				...start
			] = line.split('\t');
			return {
				paneId: paneId!,
				name: name || null,
				command: command ?? '',
				programTty: programTty ?? '',
				width: Number(width),
				height: Number(height),
				attached: Number(attached) > 0,
				startCommand: start.join('\t'),
			};
		});
}

function paneNumber(paneId: string): number {
	return Number.parseInt(paneId.replace(/^%/, ''), 10);
}

/**
 * The companion's `main` pane: the pane named so, else the session's original
 * pane. Sessions made before panes had names, or by idow's bash, start
 * untagged. tmux pane ids only grow and respawn-pane keeps the id, so the
 * lowest id is the pane the session started with.
 */
export function companionMainPane<
	Pane extends {paneId: string; name: string | null},
>(panes: Pane[]): Pane | undefined {
	const named = panes.find(pane => pane.name === MAIN_PANE);
	if (named) return named;
	let original = panes[0];
	for (const pane of panes) {
		if (paneNumber(pane.paneId) < paneNumber(original!.paneId)) original = pane;
	}

	return original;
}

type Ran = {kind: 'ok'; stdout: string} | Failed | Unavailable;

function ran(result: TmuxResult): Ran {
	// With no status, tmux never answered: it could not start or was stopped.
	if (result.status === null) {
		return {kind: 'unavailable', reason: tmuxFailure(result)};
	}

	return result.status === 0
		? {kind: 'ok', stdout: result.stdout}
		: {kind: 'failed', reason: tmuxFailure(result)};
}

/** A space's companion as tmux has it now. */
type Loaded = {
	kind: 'space';
	identity: SpaceIdentity;
	main: TmuxPane;
	splits: CompanionSplit[];
	seeded: boolean;
};

export function tmuxCompanionPanes(deps: {
	spaces: TmuxSpaces;
	/** The inner server, without blocking: the TUI lists a space's panes on each show. */
	run: SendTmuxRunner;
	now?: () => number;
}): CompanionPanes {
	const {spaces, run} = deps;
	const {resumePanes} = spaces;
	const now = deps.now ?? Date.now;
	const tmux = async (args: string[]): Promise<Ran> => ran(await run(args));

	/** Names main if no pane carries the name yet. */
	const load = async (
		space: SpaceRef,
	): Promise<Loaded | {kind: 'no-companion'} | Failed | Unavailable> => {
		const lookup = spaces.daos.spaceIdentities.get(space.key);
		if (lookup.kind === 'unreadable') {
			return {
				kind: 'unavailable',
				reason: `could not read the stored session names: ${String(lookup.error)}`,
			};
		}

		if (lookup.kind === 'unknown') return {kind: 'no-companion'};
		const {identity} = lookup;
		const session = identity.tmux.companionSession;
		const listed = await run(['list-sessions', '-F', SPLIT_LIST_FORMAT]);
		if (listed.status === null) {
			return {kind: 'unavailable', reason: tmuxFailure(listed)};
		}

		// A server with no sessions has exited, and lists nothing.
		const listing = parseCompanionListing(answeredStdout(listed), session);
		if (!listing.companion) return {kind: 'no-companion'};
		const panes = await tmux([
			'list-panes',
			'-s',
			'-t',
			exactSessionTarget(session),
			'-F',
			PANE_FORMAT,
		]);
		if (panes.kind === 'failed') return {kind: 'no-companion'};
		if (panes.kind !== 'ok') return panes;
		const main = companionMainPane(parsePanes(panes.stdout));
		if (!main) return {kind: 'no-companion'};
		if (main.name !== MAIN_PANE) {
			const named = await tmux([
				'set-option',
				'-p',
				'-t',
				main.paneId,
				'@pappa_pane',
				MAIN_PANE,
			]);
			if (named.kind !== 'ok') return named;
			main.name = MAIN_PANE;
		}

		return {
			kind: 'space',
			identity,
			main,
			splits: listing.splits,
			seeded: listing.companion.seeded,
		};
	};

	/** main's pane, or the split's one pane. */
	const paneOf = (loaded: Loaded, name: string): string | null =>
		name === MAIN_PANE
			? loaded.main.paneId
			: (loaded.splits.find(split => split.name === name)?.paneId ?? null);

	const change = (result: Ran): PaneChange =>
		result.kind === 'ok' ? {kind: 'done'} : result;

	return {
		async list(space): Promise<CompanionListing> {
			const loaded = await load(space);
			if (loaded.kind === 'failed') {
				return {kind: 'unavailable', reason: loaded.reason};
			}

			if (loaded.kind !== 'space') return loaded;
			const {main} = loaded;
			const panes: CompanionPane[] = [
				{
					name: MAIN_PANE,
					split: null,
					size: null,
					order: 0,
					command: await paneCommand(main.command, main.programTty),
					startCommand: main.startCommand,
					cols: main.width,
					rows: main.height,
					shown: main.attached,
				},
				...(await Promise.all(
					loaded.splits.map(async split => ({
						name: split.name,
						split: split.split,
						size: split.size,
						order: split.order,
						command: await paneCommand(split.command, split.programTty),
						startCommand: split.startCommand,
						cols: split.width,
						rows: split.height,
						shown: split.shown,
					})),
				)),
			];
			return {kind: 'panes', seeded: loaded.seeded, panes};
		},

		async run(space, name, spec) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') {
				return {kind: 'failed', reason: `${space.key} has no companion`};
			}

			if (loaded.kind !== 'space') return loaded;
			const split = loaded.splits.find(each => each.name === name);
			const paneId = name === MAIN_PANE ? loaded.main.paneId : split?.paneId;
			if (paneId) {
				const respawned = ran(
					await respawnCompanionPane(
						spaces,
						loaded.identity,
						split ? {kind: 'split', name: split.name} : {kind: 'main'},
						paneId,
						spec.command,
						run,
						split && {
							split: split.split,
							size: spec.size ?? split.size,
							order: split.order,
						},
					),
				);
				if (respawned.kind !== 'ok') return respawned;
				if (split && spec.size !== undefined) {
					const sized = await tmux(
						splitOptionArgs(split.session, 'size', spec.size),
					);
					if (sized.kind !== 'ok') return sized;
					resumePanes.keepArrangement(space.key, {
						...split,
						size: spec.size,
					});
				}

				// respawn-pane keeps the pane, so its viewer goes on showing it.
				return {kind: 'restarted', replaced: false};
			}

			const created = await createCompanionSplit(
				spaces,
				loaded.identity,
				{
					name,
					command: spec.command,
					split: spec.split,
					size: spec.size,
					order: nextSplitOrder(
						loaded.splits.map(each => each.order),
						now(),
					),
				},
				run,
				{
					restore: spec.origin !== 'request',
					remember: spec.origin !== 'config',
				},
			);
			return created.ok
				? {kind: 'created'}
				: {kind: 'failed', reason: created.reason};
		},

		/**
		 * Text is typed literally and Enter goes separately, so a TUI never reads
		 * the Enter as part of a paste.
		 */
		async input(space, name, inputs) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') return {kind: 'no-pane'};
			if (loaded.kind !== 'space') return loaded;
			const paneId = paneOf(loaded, name);
			if (!paneId) return {kind: 'no-pane'};
			for (const input of inputs) {
				const writes =
					input.kind === 'key'
						? [['send-keys', '-t', paneId, tmuxKeyName(input.key)]]
						: [
								['send-keys', '-t', paneId, '-l', '--', input.text],
								...(input.submit ? [['send-keys', '-t', paneId, 'Enter']] : []),
							];
				for (const args of writes) {
					const wrote = await tmux(args);
					if (wrote.kind !== 'ok') return wrote;
				}
			}

			return {kind: 'sent'};
		},

		async read(space, name, lines) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') return {kind: 'no-pane'};
			if (loaded.kind === 'failed') {
				return {kind: 'unavailable', reason: loaded.reason};
			}

			if (loaded.kind !== 'space') return loaded;
			const paneId = paneOf(loaded, name);
			if (!paneId) return {kind: 'no-pane'};
			const captured = await tmux([
				'capture-pane',
				'-p',
				'-J',
				'-S',
				`-${lines}`,
				'-t',
				paneId,
			]);
			if (captured.kind === 'failed') return {kind: 'no-pane'};
			if (captured.kind !== 'ok') return captured;
			return {kind: 'screen', text: captured.stdout};
		},

		async setSize(space, name, size) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') return {kind: 'no-pane'};
			if (loaded.kind !== 'space') return loaded;
			const split = loaded.splits.find(each => each.name === name);
			if (!split) return {kind: 'no-pane'};
			const sized = change(
				await tmux(splitOptionArgs(split.session, 'size', size)),
			);
			if (sized.kind === 'done')
				resumePanes.keepArrangement(space.key, {...split, size});
			return sized;
		},

		async close(space, name) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') return {kind: 'no-pane'};
			if (loaded.kind !== 'space') return loaded;
			const split = loaded.splits.find(each => each.name === name);
			if (!split) return {kind: 'no-pane'};
			const closed = change(
				await tmux(['kill-session', '-t', exactSessionTarget(split.session)]),
			);
			// A split closed on purpose stays closed after a restart.
			if (closed.kind === 'done')
				resumePanes.forget(space.key, {kind: 'split', name});
			return closed;
		},

		async markSeeded(space) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') return {kind: 'no-pane'};
			if (loaded.kind !== 'space') return loaded;
			return change(
				await tmux(
					splitOptionArgs(loaded.identity.tmux.companionSession, 'seeded', 1),
				),
			);
		},

		async storedSplits(space) {
			return {
				kind: 'splits',
				splits: resumePanes.storedSplits(space.key),
			};
		},
	};
}
