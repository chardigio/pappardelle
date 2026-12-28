// The `herdr-app` layout host: the rail as a pane of the Herdr window, with
// viewer panes beside it that `terminal.show` the space's hc terminals, and
// the shown space's companion splits in panes split off the companion pane.

import {tmpdir} from 'node:os';
import path from 'node:path';
import type {
	CompanionListing,
	CompanionPane,
	HostOutcome,
	LayoutHost,
	LayoutSession,
	SpaceRef,
	SyncOutcome,
	TerminalRuntime,
} from '../backend-port.ts';
import {
	DEFAULT_SPLIT,
	NO_PANE_OVERHEAD,
	splitSessionName,
	splitTargets,
} from '../companion-splits.ts';
import {planLayout} from '../layout-plan.ts';
import {createLogger} from '../logger.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {drawFrame, type AppCli} from './app.ts';
import {focusPaneResult, terminalCells} from './app-layout.ts';
import {
	addSplitViewer,
	closeViewers,
	setupDesktopLayout,
	type DesktopLayout,
} from './app-layout-setup.ts';
import {showAndDraw, showInWindow} from './attach.ts';
import {viewerCommand} from './layout-setup.ts';
import {
	describeFailure,
	outcomeOf,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import {
	herdrSessionDefaults,
	noCompanionMessage,
	railDimensions,
	relaunchByClosing,
	windowCompanionWidth,
} from './host-common.ts';
import {
	removeTerminal,
	terminalAt,
	sessionTerminal,
	VIEWER_LABEL,
	VIEWER_ROLE_LABEL,
	type Core,
	type TerminalFacts,
} from './terminals.ts';

const log = createLogger('herdr-app-host');

export type AppHostDeps = {
	/** `HC_TERMINAL_ID`: the hc terminal this process runs in, a pane of the window. */
	terminalId: string | null;
	runtime: TerminalRuntime;
	cli: AppCli;
	core: Core;
};

const NOT_IN_WINDOW = [
	'Error: backend is herdr-app, but this terminal is not inside the Herdr window.',
	'Start pappardelle from a pane in Herdr, or set PAPPARDELLE_BACKEND=tmux.',
].join('\n');

export function appLayoutHost(deps: AppHostDeps): LayoutHost {
	const {terminalId} = deps;
	const frameFile = path.join(tmpdir(), `pappardelle-frame-${process.pid}.png`);
	return {
		// The window owns the panes, and this process must be one of them: a
		// rail with no window around it has nowhere to put them, so the launch
		// fails loudly instead of running a rail nobody can see. A pane's
		// terminal carries the space and tab it sits in; any other hc terminal
		// has `HC_TERMINAL_ID` too.
		async enter() {
			if (!terminalId) return {kind: 'refused', message: NOT_IN_WINDOW};
			const terminal = await terminalAt(terminalId, deps.core);
			if (!terminal.ok) {
				log.warn(
					`Could not read this terminal's labels: ${describeFailure(terminal.failure)}`,
				);
				return {kind: 'refused', message: NOT_IN_WINDOW};
			}

			const {labels} = terminal.value;
			return labels['herdr.space'] && labels['herdr.tab']
				? {kind: 'inside'}
				: {kind: 'refused', message: NOT_IN_WINDOW};
		},

		async setup(inputs) {
			const laidOut = await setupDesktopLayout(tab => planLayout(tab, inputs), {
				cli: deps.cli,
				core: deps.core,
				terminalId,
				frameFile,
			});
			if (laidOut.ok) {
				return {
					kind: 'ready',
					layout: appLayoutSession(laidOut.value, {...deps, frameFile}),
				};
			}

			const reason = `Failed to set up the Herdr window layout: ${describeFailure(laidOut.failure)}`;
			return outcomeOf(laidOut.failure).kind === 'unavailable'
				? {kind: 'unavailable', reason}
				: {kind: 'standalone', reason};
		},

		popupAvailable() {
			return false;
		},

		// No tmux sits between the rail and the terminal.
		statusReportDepth() {
			return 0;
		},

		// Its panes are sized by the terminal's own drags, which it does not override.
		dropDraggedWidths() {},

		companionWidth: windowCompanionWidth('herdr-app'),
	};
}

/** A companion split shown in a pane split off the companion pane. */
type SplitPane = {name: string; pane: string; address: string};

type ViewerRole = 'agent' | 'companion';

/**
 * A terminal holding `text` on screen, for a viewer pane to show in place of
 * a space. It carries no `herdr.space`, so the window makes no pane of it.
 * `run` numbers this session's messages, so no two share a name.
 */
async function runMessage(
	text: string,
	run: number,
	railTerminal: string,
	core: Core,
): Promise<HerdrResult<TerminalFacts>> {
	const ran = await core.call<{address: string}>('terminal.run', {
		name: `pappardelle-message-${process.pid}-${run}`,
		cwd: tmpdir(),
		argv: viewerCommand({kind: 'message', text}),
		labels: {[VIEWER_LABEL]: railTerminal, [VIEWER_ROLE_LABEL]: 'message'},
		env: {},
		no_notify: true,
	});
	return ran.ok ? terminalAt(ran.value.address, core) : ran;
}

function appLayoutSession(
	{panes, plan, tabId}: DesktopLayout,
	deps: AppHostDeps & {frameFile: string},
): LayoutSession {
	const {cli, core, frameFile} = deps;
	// What the companion pane shows, and the shown space's splits beside it in
	// the order they came off it, with the names, directions and sizes they
	// were laid out for.
	let main: {session: string; address: string} | null = null;
	let splits: SplitPane[] = [];
	let splitShape: string | null = null;
	// The message each viewer pane shows in place of a space, if any.
	const messages = new Map<ViewerRole, TerminalFacts>();
	let messageRuns = 0;

	/** Ends the message terminals of `roles`, whose panes show something else now. */
	const dropMessages = async (roles: readonly ViewerRole[]) => {
		for (const role of roles) {
			const message = messages.get(role);
			if (!message) continue;
			messages.delete(role);
			const removed = await removeTerminal(message, core);
			if (removed.kind !== 'killed')
				log.warn(`Could not end a viewer message: ${removed.reason}`);
		}
	};

	/** The address `session` runs at now, or null when nothing live runs it. */
	const current = async (
		session: string,
	): Promise<HerdrResult<string | null>> => {
		const got = await sessionTerminal(session, core);
		if (!got.ok) return got;
		return succeeded(got.value?.state === 'live' ? got.value.address : null);
	};

	/** The shows take the keyboard, which the rail gets back. */
	const giveRailKeys = async () => {
		const focused = await focusPaneResult(panes.rail, cli);
		const drawn = focused.ok ? await drawFrame(cli, frameFile) : focused;
		if (!drawn.ok) {
			log.warn(
				`Could not give the rail the keys back: ${describeFailure(drawn.failure)}`,
			);
		}
	};

	const closeSplitPanes = async (): Promise<HerdrResult<void>> => {
		splitShape = null;
		const closed = await closeViewers(
			splits.map(split => split.pane),
			cli,
		);
		splits = [];
		return closed;
	};

	/** Shows each split's run now in the pane already showing that split. */
	const retargetSplits = async (
		addresses: readonly string[],
	): Promise<HerdrResult<void>> => {
		let changed = false;
		for (const [index, address] of addresses.entries()) {
			const shown = splits[index]!;
			if (shown.address === address) continue;
			const showed = await showAndDraw(address, shown.pane, deps);
			if (!showed.ok) return showed;
			splits[index] = {...shown, address};
			changed = true;
		}

		if (changed) await giveRailKeys();
		return succeeded(undefined);
	};

	/**
	 * Show the splits in `listing` beside main, when the companion pane shows
	 * `space`'s main. Splits laid out as those on screen keep their panes;
	 * any other change makes them all again, each coming off main in the
	 * order it was made.
	 */
	const placeSplits = async (
		space: SpaceRef,
		listing: CompanionListing,
	): Promise<HerdrResult<'applied' | 'no-pane'>> => {
		const session = sessionNamesFor(space.key, space.repo).companion;
		if (
			listing.kind !== 'panes' ||
			!panes.companion ||
			main?.session !== session ||
			!deps.terminalId
		) {
			const closed = await closeSplitPanes();
			return closed.ok ? succeeded('no-pane') : closed;
		}

		const wanted: Array<{pane: CompanionPane; address: string}> = [];
		for (const pane of listing.panes) {
			if (pane.split === null) continue;
			const address = await current(splitSessionName(session, pane.name));
			if (!address.ok) return address;
			if (address.value) wanted.push({pane, address: address.value});
		}

		const shape = JSON.stringify(
			wanted.map(({pane}) => [pane.name, pane.split, pane.size]),
		);
		if (shape === splitShape) {
			const retargeted = await retargetSplits(
				wanted.map(({address}) => address),
			);
			if (retargeted.ok) return succeeded('applied');
			log.warn(
				`Making the splits of ${space.key} again: ${describeFailure(retargeted.failure)}`,
			);
		}

		const closed = await closeSplitPanes();
		if (!closed.ok) return closed;
		if (wanted.length === 0) return succeeded('applied');
		const drawn = await drawFrame(cli, frameFile);
		if (!drawn.ok) return drawn;
		const column = await terminalCells(main.address, core);
		if (!column.ok) return column;
		const arrangement = wanted.map(({pane}) => ({
			split: pane.split ?? DEFAULT_SPLIT,
			size: pane.size,
		}));
		// The window's frame between two panes is measured as each split is
		// made, and the sizes worked out again with it.
		const overhead = {...NO_PANE_OVERHEAD};
		const splitDeps = {
			cli,
			core,
			frameFile,
			terminalId: deps.terminalId,
			tabId,
			railTerminal: deps.terminalId,
		};
		for (const [index, {pane, address}] of wanted.entries()) {
			const direction = arrangement[index]!.split;
			const axis = direction === 'right' ? 'width' : 'height';
			const made = await addSplitViewer(
				{pane: panes.companion, address: main.address},
				{
					name: pane.name,
					direction,
					address,
					cells(margin) {
						overhead[axis] = Math.max(0, margin - 1);
						return splitTargets(
							arrangement,
							{width: column.value.cols, height: column.value.rows},
							overhead,
						)[index]!;
					},
				},
				splitDeps,
			);
			if (!made.ok) return made;
			splits.push({name: pane.name, pane: made.value, address});
		}

		splitShape = shape;
		await giveRailKeys();
		return succeeded('applied');
	};

	/** Show `space`'s main in the companion pane as it runs now, which a restart changes. */
	const showMain = async (space: SpaceRef): Promise<HerdrResult<void>> => {
		const session = sessionNamesFor(space.key, space.repo).companion;
		const address = await current(session);
		if (!address.ok) return address;
		if (!address.value || !panes.companion) {
			main = null;
			return succeeded(undefined);
		}

		if (main?.session === session && main.address === address.value)
			return succeeded(undefined);
		const showed = await showAndDraw(address.value, panes.companion, deps);
		if (!showed.ok) return showed;
		main = {session, address: address.value};
		await giveRailKeys();
		return succeeded(undefined);
	};

	const splitsShown = (
		space: SpaceRef,
		placed: HerdrResult<'applied' | 'no-pane'>,
	): SyncOutcome => {
		if (placed.ok) return {kind: placed.value};
		log.warn(
			`Failed to show the companion splits of ${space.key}: ${describeFailure(placed.failure)}`,
		);
		return outcomeOf(placed.failure);
	};

	// A pane's own terminal is a shell the person may use, so the text
	// runs in a terminal of its own that the pane shows instead.
	const showMessageIn = async (
		role: ViewerRole,
		message: string,
	): Promise<HostOutcome> => {
		const pane = panes[role];
		if (!pane || !deps.terminalId) return {kind: 'done'};
		if (role === 'companion') {
			main = null;
			const closed = await closeSplitPanes();
			if (!closed.ok) return outcomeOf(closed.failure);
		}

		const ran = await runMessage(message, ++messageRuns, deps.terminalId, core);
		if (!ran.ok) return outcomeOf(ran.failure);
		const showed = await showAndDraw(ran.value.address, pane, deps);
		await dropMessages([role]);
		messages.set(role, ran.value);
		if (!showed.ok) return outcomeOf(showed.failure);
		await giveRailKeys();
		return {kind: 'done'};
	};

	// The panes are the window's, and the person's other spaces and tabs
	// live in it: quitting must not close any of them.
	const close = async (): Promise<HostOutcome> => {
		await dropMessages(['agent', 'companion']);
		return {kind: 'done'};
	};

	return {
		...herdrSessionDefaults('herdr-app'),
		railRef: panes.rail,

		async show(space, request) {
			const shown = await showInWindow(panes, space, request, deps);
			if (shown.kind !== 'shown') return shown;
			const {companion} = shown;
			switch (companion.kind) {
				case 'shown': {
					main = {
						session: sessionNamesFor(space.key, space.repo).companion,
						address: companion.address,
					};
					await dropMessages(['agent', 'companion']);
					break;
				}

				case 'none': {
					main = null;
					await dropMessages(['agent']);
					if (!panes.companion) break;
					const messaged = await showMessageIn(
						'companion',
						noCompanionMessage(space.key),
					);
					if (messaged.kind !== 'done')
						log.warn(
							`Could not say ${space.key} has no companion: ${messaged.reason}`,
						);
					break;
				}

				// The pane is left as it was; splits are placed only beside the
				// companion `main` names, which this lookup did not change.
				case 'unavailable': {
					await dropMessages(['agent']);
					break;
				}
			}

			// A split that fails to show leaves the agent and companion shown;
			// splits that cannot be listed are closed, since those on screen
			// may be the space shown before.
			const listing = await deps.runtime.companionPanes.list(space);
			if (listing.kind === 'unavailable')
				log.warn(
					`Could not list the companion splits of ${space.key}: ${listing.reason}`,
				);
			splitsShown(space, await placeSplits(space, listing));
			return {kind: 'shown'};
		},

		async syncSplits(space, listing) {
			if (listing.kind === 'unavailable') return listing;
			if (listing.kind === 'panes') {
				const shownMain = await showMain(space);
				if (!shownMain.ok) return splitsShown(space, shownMain);
			}

			return splitsShown(space, await placeSplits(space, listing));
		},

		async closeSplits() {
			const closed = await closeSplitPanes();
			return closed.ok ? {kind: 'done'} : outcomeOf(closed.failure);
		},

		async focus(role) {
			const pane = panes[role];
			if (!pane) return {kind: 'done'};
			const focused = await focusPaneResult(pane, cli);
			return focused.ok ? {kind: 'done'} : outcomeOf(focused.failure);
		},

		showMessage: showMessageIn,

		// The columns were sized once, at setup: a border the person dragged
		// stays where they put it, and the plan reported is the one built.
		async reconcile() {
			return {
				kind: 'reconciled',
				dimensions: railDimensions(),
				plan,
				companionColumns: null,
				rebuilt: false,
			};
		},

		close,

		async relaunch() {
			return relaunchByClosing(close);
		},
	};
}
