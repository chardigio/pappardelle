// Making sure a space's programs run before a herdr host shows them, and
// showing a space in the Herdr window's viewer panes.
import {ensuredRunning} from '../agent-launch.ts';
import type {
	ShowOutcome,
	ShowRequest,
	SpaceRef,
	TerminalRuntime,
	Unavailable,
} from '../backend-port.ts';
import {createLogger} from '../logger.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {startupTrace} from '../startup-trace.ts';
import {
	focusPaneResult,
	showTerminalResult,
	terminalCells,
} from './app-layout.ts';
import {drawFrame, focusedPane, type AppCli} from './app.ts';
import {
	describeFailure,
	failed,
	outcomeOf,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import type {RailPanes} from './layout.ts';
import {lookupTerminal, type Core} from './terminals.ts';

const log = createLogger('herdr-attach');

export type Ensured =
	| {kind: 'ready'; companion: boolean}
	| {kind: 'not-ready'; outcome: Exclude<ShowOutcome, {kind: 'shown'}>};

/**
 * Make sure the space's terminals run. The agent must; the companion is
 * optional, since a space with none still shows its agent.
 */
export async function ensureSpace(
	space: SpaceRef,
	request: ShowRequest,
	runtime: TerminalRuntime,
): Promise<Ensured> {
	const {signal} = request;
	const start = await request.start();
	const [agent, companion] = await Promise.all([
		runtime.ensureAgent(space, start.agent),
		start.companion
			? runtime.ensureCompanion(space, start.companion)
			: Promise.resolve(null),
	]);
	if (signal?.aborted) return {kind: 'not-ready', outcome: {kind: 'cancelled'}};
	if (agent.kind === 'failed' || agent.kind === 'unavailable')
		return {kind: 'not-ready', outcome: agent};
	if (!ensuredRunning(agent)) {
		return {
			kind: 'not-ready',
			outcome: {kind: 'failed', reason: `${space.key} has no agent running`},
		};
	}

	return {
		kind: 'ready',
		companion: companion !== null && ensuredRunning(companion),
	};
}

/** The size hc keeps a terminal at while no pane draws it. */
const HEADLESS = {cols: 200, rows: 120};
/** How often, and how far apart, a show the window dropped is sent again. */
const SHOW_ATTEMPTS = 8;
const SHOW_RETRY_MS = 150;

/**
 * Show `address` in `pane`, then make the window draw it: `terminal.show`
 * applies at the window's next frame, and a second show or focus sent before
 * that frame cancels the first. A terminal started moments ago is not known
 * to the window yet, which then drops the show while answering ok, so the
 * show is sent again until the terminal takes the pane's size (a drawn
 * terminal leaves hc's headless size) and the pane has the focus a show gives.
 */
export async function showAndDraw(
	address: string,
	pane: string,
	deps: {cli: AppCli; core: Core; frameFile: string},
): Promise<HerdrResult<void>> {
	for (let attempt = 1; attempt <= SHOW_ATTEMPTS; attempt++) {
		const showed = await showTerminalResult(address, pane, deps.cli);
		if (!showed.ok) return showed;
		const drawn = await drawFrame(deps.cli, deps.frameFile);
		if (!drawn.ok) return drawn;
		const focused = await focusedPane(deps.cli);
		if (!focused.ok) return focused;
		const cells = await terminalCells(address, deps.core);
		const headless =
			cells.ok &&
			cells.value.cols === HEADLESS.cols &&
			cells.value.rows === HEADLESS.rows;
		if (focused.value === pane && !headless) return succeeded(undefined);
		await new Promise(resolve => {
			setTimeout(resolve, SHOW_RETRY_MS);
		});
	}

	return failed(
		reportedFailure({
			source: 'herdr-app',
			call: 'terminal.show',
			code: null,
			message: `the window did not show ${address} in pane ${pane}`,
		}),
	);
}

/**
 * Show a space under the Herdr desktop backend.
 *
 * The rail's tab holds all three panes (see app-layout-setup.ts), so showing a
 * space is `terminal.show`: the space's agent goes in the agent pane and its
 * companion in the companion pane, exactly as `tmux attach` would put them in
 * the viewer panes. The rail stays beside them the whole time, and gets the
 * keyboard back after the shows, which take it.
 *
 * A shown terminal stays shown across switches, so this needs no tab
 * selection and no reattach. A terminal the window refused to show leaves the
 * space not shown, so the next show tries again. The columns keep whatever
 * width the person dragged them to.
 */
/**
 * What the companion pane was left showing: the companion at `address`,
 * nothing of this space's (no pane, or no companion started), or unknown
 * when hc could not be asked for it, in which case the pane was left alone.
 */
export type CompanionShown =
	| {kind: 'shown'; address: string}
	| {kind: 'none'}
	| Unavailable;

export type WindowShowOutcome =
	| {kind: 'shown'; companion: CompanionShown}
	| Exclude<ShowOutcome, {kind: 'shown'}>;

export async function showInWindow(
	panes: RailPanes,
	space: SpaceRef,
	request: ShowRequest,
	deps: {runtime: TerminalRuntime; cli: AppCli; core: Core; frameFile: string},
): Promise<WindowShowOutcome> {
	const traceDone = startupTrace.current?.begin('attachment');
	const sessions = sessionNamesFor(space.key, space.repo);
	const ensured = await ensureSpace(space, request, deps.runtime);
	if (ensured.kind === 'not-ready') {
		traceDone?.(ensured.outcome.kind === 'cancelled' ? 'cancelled' : 'failed');
		return ensured.outcome;
	}

	// These terminals are not in the window's listing: the listing only has
	// terminals the window has adopted, and adopting would put each space in a
	// tab of its own. `terminal.show` takes a core address directly, so the
	// space's terminals need no listing entry to be shown, but it does need
	// the address: given a name, it answers ok and shows nothing.
	const showIn = async (
		session: string,
		pane: string,
	): Promise<
		{kind: 'shown'; address: string} | Exclude<ShowOutcome, {kind: 'shown'}>
	> => {
		if (request.signal?.aborted) return {kind: 'cancelled'};
		const lookup = await lookupTerminal(session, deps.core);
		if (lookup.kind === 'unavailable') return lookup;
		if (lookup.kind !== 'found') {
			log.warn(`No terminal for ${session}, so ${space.key} is not shown`);
			return {kind: 'failed', reason: `no terminal runs ${session}`};
		}

		const {address} = lookup.terminal;
		const showed = await showAndDraw(address, pane, deps);
		if (showed.ok) return {kind: 'shown', address};
		log.warn(
			`Could not show ${address} in pane ${pane}: ${describeFailure(showed.failure)}`,
		);
		return outcomeOf(showed.failure);
	};

	const agent = await showIn(sessions.agent, panes.agent);
	if (agent.kind !== 'shown') {
		traceDone?.(agent.kind === 'cancelled' ? 'cancelled' : 'failed');
		return agent;
	}

	let companion: CompanionShown = {kind: 'none'};
	if (panes.companion && ensured.companion) {
		const shown = await showIn(sessions.companion, panes.companion);
		if (shown.kind === 'unavailable') {
			log.warn(
				`Could not ask hc for the companion of ${space.key}, so its pane is left as it was: ${shown.reason}`,
			);
			companion = shown;
		} else if (shown.kind === 'shown') {
			companion = shown;
		} else {
			traceDone?.(shown.kind === 'cancelled' ? 'cancelled' : 'failed');
			return shown;
		}
	}

	const refocused = await focusPaneResult(panes.rail, deps.cli);
	const drawn = refocused.ok
		? await drawFrame(deps.cli, deps.frameFile)
		: refocused;
	if (!drawn.ok) {
		log.warn(
			`Could not give the rail the keys back: ${describeFailure(drawn.failure)}`,
		);
	}

	log.info(
		`Showing ${request.label ?? space.key} (agent in pane ${panes.agent}, companion: ${ensured.companion ? sessions.companion : 'none'})`,
	);
	traceDone?.();
	return {kind: 'shown', companion};
}
