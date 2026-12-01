// The `herdr-app` layout host: the rail as a pane of the Herdr window, with
// viewer panes beside it that `terminal.show` the space's hc terminals, and
// the shown space's companion splits in panes split off the companion pane.

import {tmpdir} from 'node:os';
import path from 'node:path';
import type {
	CompanionListing,
	CompanionPane,
	LayoutHost,
	LayoutSession,
	SpaceRef,
	SyncOutcome,
	TerminalRuntime,
} from '../backend-port.ts';
import type {BackendEnv} from '../backends.ts';
import {
	DEFAULT_SPLIT,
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
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import {
	herdrSessionDefaults,
	railDimensions,
	windowCompanionWidth,
} from './host-common.ts';
import {terminalAt, terminalName, type Core} from './terminals.ts';

const log = createLogger('herdr-app-host');

export type AppHostDeps = {
	env: BackendEnv;
	runtime: TerminalRuntime;
	cli: AppCli;
	core: Core;
};

const NOT_IN_WINDOW = [
	'Error: backend is herdr-app, but this terminal is not inside the Herdr window.',
	'Start pappardelle from a pane in Herdr, or set PAPPARDELLE_BACKEND=tmux.',
].join('\n');

export function appLayoutHost(deps: AppHostDeps): LayoutHost {
	const {env} = deps;
	const frameFile = path.join(tmpdir(), `pappardelle-frame-${process.pid}.png`);
	return {
		// The window owns the panes, and this process must be one of them: a
		// rail with no window around it has nowhere to put them, so the launch
		// fails loudly instead of running a rail nobody can see. A pane's
		// terminal carries the space and tab it sits in; any other hc terminal
		// has `HC_TERMINAL_ID` too.
		async enter() {
			if (!env.terminalId) return {kind: 'refused', message: NOT_IN_WINDOW};
			const terminal = await terminalAt(env.terminalId, deps.core);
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
				terminalId: env.terminalId,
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

		companionWidth: windowCompanionWidth('herdr-app'),
	};
}

/** A companion split shown in a pane split off the companion pane. */
type SplitPane = {name: string; pane: string; address: string};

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

	/** The address `session` runs at now, or null when nothing live runs it. */
	const current = async (
		session: string,
	): Promise<HerdrResult<string | null>> => {
		const got = await terminalAt(terminalName(session), core);
		if (!got.ok) return isAbsent(got.failure) ? succeeded(null) : got;
		return succeeded(got.value.state === 'live' ? got.value.address : null);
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
			!deps.env.terminalId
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
		const targets = splitTargets(arrangement, {
			width: column.value.cols,
			height: column.value.rows,
		});
		const splitDeps = {
			cli,
			core,
			frameFile,
			terminalId: deps.env.terminalId,
			tabId,
			railTerminal: deps.env.terminalId,
		};
		for (const [index, {pane, address}] of wanted.entries()) {
			const made = await addSplitViewer(
				{pane: panes.companion, address: main.address},
				{
					name: pane.name,
					direction: arrangement[index]!.split,
					address,
					cells: targets[index]!,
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

	return {
		...herdrSessionDefaults('herdr-app'),
		railRef: panes.rail,

		async show(space, request) {
			const shown = await showInWindow(panes, space, request, deps);
			if (shown.kind !== 'shown') return shown;
			// The show put the companion's run now in the companion pane.
			const session = sessionNamesFor(space.key, space.repo).companion;
			const address = panes.companion
				? await current(session)
				: succeeded(null);
			main =
				address.ok && address.value ? {session, address: address.value} : null;
			const listing = await deps.runtime.companionPanes.list(space);
			if (listing.kind !== 'unavailable')
				splitsShown(space, await placeSplits(space, listing));
			return shown;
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

		// The window's panes have terminals of their own; showing a message
		// would replace the space's agent with text. The rail already carries
		// the empty state, so there is nothing to write here.
		async showMessage(_role, message) {
			log.debug(`No message pane in the Herdr window (${message})`);
			return {kind: 'done'};
		},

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

		// The panes are the window's, and the person's other spaces and tabs
		// live in it: quitting must not close any of them.
		async close() {
			return {kind: 'done'};
		},
	};
}
