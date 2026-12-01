// Showing a space in the viewers under the herdr and herdr-app backends.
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
import {showTerminalResult, sizeRailColumnsResult} from './app-layout.ts';
import type {AppCli} from './app.ts';
import {describeFailure} from './failure.ts';
import type {HerdrCli, RailPanes} from './layout.ts';
import {attachViewersResult} from './layout-setup.ts';
import {lookupTerminal, type Core} from './terminals.ts';

const log = createLogger('herdr-attach');

type Ensured =
	| {kind: 'ready'; companion: boolean}
	| {kind: 'not-ready'; outcome: ShowOutcome};

/**
 * Make sure the space's terminals run. The agent must; the companion is
 * optional, since a space with none still shows its agent.
 */
async function ensureSpace(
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
 * Show a space under the herdr backend: make sure its two terminals exist,
 * then point the viewers at them.
 *
 * An hc viewer has no nested client, tty or copy-mode to reason about: its
 * pane simply runs `hc attach`, so the work here is the space's terminals
 * plus retargeting the panes, which mirrors what tmux's `switch-client` did.
 */
export async function showInHerdrViewers(
	panes: RailPanes,
	space: SpaceRef,
	request: ShowRequest,
	deps: {runtime: TerminalRuntime; cli: HerdrCli},
): Promise<ShowOutcome> {
	const traceDone = startupTrace.current?.begin('attachment');
	// The names herdr/sessions.ts gives the space's terminals.
	const sessions = sessionNamesFor(space.key, space.repo);
	const ensured = await ensureSpace(space, request, deps.runtime);
	if (ensured.kind === 'not-ready') {
		traceDone?.(ensured.outcome.kind === 'cancelled' ? 'cancelled' : 'failed');
		return ensured.outcome;
	}

	const attached = await attachViewersResult({
		panes,
		agentTerminal: sessions.agent,
		companionTerminal: ensured.companion ? sessions.companion : '',
		cli: deps.cli,
	});
	if (!attached.ok) {
		const reason = describeFailure(attached.failure);
		log.error(`Failed to attach to space ${space.key}: ${reason}`);
		traceDone?.('failed');
		return {kind: 'failed', reason};
	}

	log.info(`Showing ${request.label ?? space.key} (agent: ${sessions.agent})`);
	traceDone?.();
	return {kind: 'shown'};
}

/**
 * Show a space under the Herdr desktop backend.
 *
 * The rail's tab holds all three panes (see app-layout-setup.ts), so showing a
 * space is `terminal.show`: the space's agent goes in the agent pane and its
 * companion in the companion pane, exactly as `tmux attach` would put them in
 * the viewer panes. The rail stays beside them the whole time.
 *
 * A shown terminal takes the keyboard and stays shown across switches, so this
 * needs no tab selection and no reattach. A terminal the window refused to
 * show leaves the space not shown, so the next show tries again.
 */
export async function showInWindow(
	panes: RailPanes,
	space: SpaceRef,
	request: ShowRequest,
	deps: {runtime: TerminalRuntime; cli: AppCli; core: Core},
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
	// space's terminals need no listing entry to be shown.
	const shown: Array<[string, string]> = [[sessions.agent, panes.agent]];
	if (panes.companion && ensured.companion)
		shown.push([sessions.companion, panes.companion]);
	for (const [session, pane] of shown) {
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

		const showed = await showTerminalResult(
			lookup.terminal.address,
			pane,
			deps.cli,
		);
		if (!showed.ok) {
			const reason = describeFailure(showed.failure);
			log.warn(
				`Could not show ${lookup.terminal.address} in pane ${pane}: ${reason}`,
			);
			traceDone?.('failed');
			return {kind: 'failed', reason};
		}
	}

	// Showing a space does not touch the panes' widths, and a person may
	// have dragged them, so the three columns are put back to 1/4 : 1/2 :
	// 1/4 here rather than only when the layout is first built.
	const sized = await sizeRailColumnsResult(panes, deps.cli);
	if (!sized.ok) {
		log.warn(
			`Could not size the rail's columns: ${describeFailure(sized.failure)}`,
		);
	}

	log.info(
		`Showing ${request.label ?? space.key} (agent in pane ${panes.agent}, companion: ${ensured.companion ? sessions.companion : 'none'})`,
	);
	traceDone?.();
	return {kind: 'shown'};
}
