// Making sure a space's programs run before a herdr host shows them, and
// showing a space in the Herdr window's viewer panes.
import {ensuredRunning} from '../agent-launch.ts';
import type {
	ShowOutcome,
	ShowRequest,
	SpaceRef,
	TerminalRuntime,
} from '../backend-port.ts';
import {createLogger} from '../logger.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {startupTrace} from '../startup-trace.ts';
import {focusPaneResult, showTerminalResult} from './app-layout.ts';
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
	| {kind: 'not-ready'; outcome: ShowOutcome};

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

/**
 * Show `address` in `pane`, then make the window draw it: `terminal.show`
 * applies at the window's next frame, and a second show or focus sent before
 * that frame cancels the first. The show focuses its pane once applied, which
 * is how it is confirmed.
 */
async function showAndDraw(
	address: string,
	pane: string,
	deps: {cli: AppCli; frameFile: string},
): Promise<HerdrResult<void>> {
	const showed = await showTerminalResult(address, pane, deps.cli);
	if (!showed.ok) return showed;
	const drawn = await drawFrame(deps.cli, deps.frameFile);
	if (!drawn.ok) return drawn;
	const focused = await focusedPane(deps.cli);
	if (!focused.ok) return focused;
	return focused.value === pane
		? succeeded(undefined)
		: failed(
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
export async function showInWindow(
	panes: RailPanes,
	space: SpaceRef,
	request: ShowRequest,
	deps: {runtime: TerminalRuntime; cli: AppCli; core: Core; frameFile: string},
): Promise<ShowOutcome> {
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
	const shown: Array<[string, string]> = [[sessions.agent, panes.agent]];
	if (panes.companion && ensured.companion)
		shown.push([sessions.companion, panes.companion]);
	for (const [session, pane] of shown) {
		if (request.signal?.aborted) {
			traceDone?.('cancelled');
			return {kind: 'cancelled'};
		}

		const lookup = await lookupTerminal(session, deps.core);
		if (lookup.kind === 'unavailable') {
			traceDone?.('failed');
			return lookup;
		}

		if (lookup.kind !== 'found') {
			log.warn(`No terminal for ${session}, so ${space.key} is not shown`);
			traceDone?.('failed');
			return {kind: 'failed', reason: `no terminal runs ${session}`};
		}

		const showed = await showAndDraw(lookup.terminal.address, pane, deps);
		if (!showed.ok) {
			const reason = describeFailure(showed.failure);
			log.warn(
				`Could not show ${lookup.terminal.address} in pane ${pane}: ${reason}`,
			);
			traceDone?.('failed');
			return outcomeOf(showed.failure);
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
	return {kind: 'shown'};
}
