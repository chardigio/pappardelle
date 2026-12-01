// A space's companion panes under tmux. main is the companion session's own
// pane, named with the pane user option @pappa_pane; every other pane is a
// split, a session of its own whose arrangement lives in session options (see
// companion-splits.ts), which the TUI shows in a framed pane beside main.

import {buildShellLaunchArgs} from './agent-launch.ts';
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
	parseCompanionListing,
	splitOptionArgs,
	type CompanionSplit,
} from './companion-splits.ts';
import type {SpaceIdentity, SpaceIdentityDao} from './space-identity.ts';
import {
	createCompanionSplit,
	exactSessionTarget,
	tmuxFailure,
	type OuterTmuxRunner,
} from './tmux.ts';
import {tmuxKeyName, type SendTmuxRunner} from './tmux-send.ts';

type TmuxPane = {
	paneId: string;
	name: string | null;
	command: string;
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
	'#{pane_start_command}',
].join('\t');

function parsePanes(stdout: string): TmuxPane[] {
	return stdout
		.split('\n')
		.filter(Boolean)
		.map(line => {
			const [paneId, name, command, width, height, attached, ...start] =
				line.split('\t');
			return {
				paneId: paneId!,
				name: name || null,
				command: command ?? '',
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

function ran(result: ReturnType<OuterTmuxRunner>): Ran {
	if (result.error) {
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
	identities: Pick<SpaceIdentityDao, 'get'>;
	/** The inner server, without blocking: the TUI lists a space's panes on each show. */
	run: SendTmuxRunner;
	/** The inner server, for starting a split. */
	inner: OuterTmuxRunner;
}): CompanionPanes {
	const {identities, run, inner} = deps;
	const tmux = async (args: string[]): Promise<Ran> => ran(await run(args));

	/** Names main if no pane carries the name yet. */
	const load = async (
		space: SpaceRef,
	): Promise<Loaded | {kind: 'no-companion'} | Failed | Unavailable> => {
		const lookup = identities.get(space.key);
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
		if (listed.error) {
			return {kind: 'unavailable', reason: tmuxFailure(listed)};
		}

		// A server with no sessions has exited, and lists nothing.
		const listing = parseCompanionListing(
			listed.status === 0 ? listed.stdout : '',
			session,
		);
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
					command: main.command,
					startCommand: main.startCommand,
					cols: main.width,
					rows: main.height,
					shown: main.attached,
				},
				...loaded.splits.map(split => ({
					name: split.name,
					split: split.split,
					size: split.size,
					order: split.order,
					command: split.command,
					startCommand: split.startCommand,
					cols: split.width,
					rows: split.height,
					shown: split.shown,
				})),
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
				// #{session_path} keeps the command in the worktree even after the
				// user has cd'd elsewhere in the pane.
				const respawned = await tmux([
					'respawn-pane',
					'-k',
					'-t',
					paneId,
					'-c',
					'#{session_path}',
					...buildShellLaunchArgs(spec.command),
				]);
				if (respawned.kind !== 'ok') return respawned;
				if (split && spec.size !== undefined) {
					const sized = await tmux(
						splitOptionArgs(split.session, 'size', spec.size),
					);
					if (sized.kind !== 'ok') return sized;
				}

				// respawn-pane keeps the pane, so its viewer goes on showing it.
				return {kind: 'restarted', replaced: false};
			}

			const created = createCompanionSplit(
				loaded.identity,
				{
					name,
					command: spec.command,
					split: spec.split,
					size: spec.size,
					// Two splits made within a millisecond still keep the order they
					// were made in.
					order: Math.max(
						Date.now(),
						...loaded.splits.map(each => each.order + 1),
					),
				},
				{runner: inner},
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
			return change(await tmux(splitOptionArgs(split.session, 'size', size)));
		},

		async close(space, name) {
			const loaded = await load(space);
			if (loaded.kind === 'no-companion') return {kind: 'no-pane'};
			if (loaded.kind !== 'space') return loaded;
			const split = loaded.splits.find(each => each.name === name);
			if (!split) return {kind: 'no-pane'};
			return change(
				await tmux(['kill-session', '-t', exactSessionTarget(split.session)]),
			);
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
	};
}
