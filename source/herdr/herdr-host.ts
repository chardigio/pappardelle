// The `herdr` layout host: the rail in a herdr tab, with viewer panes beside
// it. A herdr pane is a herdr terminal; a viewer is one running `hc attach` on
// a space's hc terminal (see layout.ts for why one is replaced, never typed
// into).

import type {
	HostOutcome,
	LayoutHost,
	LayoutSession,
	ShowOutcome,
	SpaceRef,
	TerminalRuntime,
} from '../backend-port.ts';
import type {BackendEnv} from '../backends.ts';
import {
	planLayout,
	type LayoutInputs,
	type PlannedLayout,
} from '../layout-plan.ts';
import {createLogger} from '../logger.ts';
import {sessionNamesFor} from '../space-identity.ts';
import {startupTrace} from '../startup-trace.ts';
import type {TuiMarkerDao} from '../tui-marker.ts';
import {ensureSpace} from './attach.ts';
import {
	describeFailure,
	outcomeOf,
	succeeded,
	type HerdrResult,
} from './failure.ts';
import {
	herdrSessionDefaults,
	railDimensions,
	windowCompanionWidth,
} from './host-common.ts';
import {
	attachHerdrWorkspace,
	type ClientExit,
	type ServerStart,
} from './launch.ts';
import {
	closePane,
	exportTab,
	focusPane,
	movePane,
	paneIdsIn,
	paneInNewTab,
	ratioChanges,
	setSplitRatio,
	tabArea,
	viewersIn,
	type ViewerRole,
} from './layout.ts';
import {
	planWeights,
	sameTarget,
	splitDirection,
	viewerNode,
	type ViewerContext,
	type ViewerTarget,
} from './layout-setup.ts';
import type {HerdrRpc} from './rpc.ts';

const log = createLogger('herdr-host');

export type HerdrHostDeps = {
	env: BackendEnv;
	runtime: TerminalRuntime;
	rpc: HerdrRpc;
	tuiMarker: Pick<TuiMarkerDao, 'read'>;
	startServer: () => Promise<ServerStart>;
	attachClient: () => ClientExit;
	/** Where viewers start. */
	cwd: string;
};

/** The env `hc attach` and the rail need to reach this process's core. */
function coreEnv(env: BackendEnv): Record<string, string> {
	return {
		HC_SOCKET: env.core.socket,
		HC_SESSION: env.core.session,
		XDG_STATE_HOME: env.core.stateHome,
	};
}

export function herdrLayoutHost(deps: HerdrHostDeps): LayoutHost {
	const {env} = deps;
	const {paneId, tabId, workspaceId} = env.herdr;
	return {
		// Outside a herdr pane (inside tmux included), the rail belongs in the
		// repo's workspace, and this process only hands the terminal to it.
		async enter(launch) {
			if ((paneId && tabId && workspaceId) || !launch.laidOut)
				return {kind: 'inside'};
			const outerDone = startupTrace.current?.begin('outer-bootstrap');
			const attached = await attachHerdrWorkspace(
				{
					repo: launch.repo,
					cwd: launch.cwd,
					command: launch.command,
					env: {...coreEnv(env), PAPPARDELLE_BACKEND: 'herdr'},
				},
				deps,
			);
			outerDone?.(attached.kind === 'attached' ? 'delegated' : 'failed');
			startupTrace.current?.finish('delegated');
			switch (attached.kind) {
				case 'attached': {
					return {kind: 'delegated', exitCode: attached.exitCode};
				}

				case 'not-installed': {
					return {
						kind: 'refused',
						message: [
							'Error: backend is herdr but the `herdr` command is not installed.',
							'Install it from https://herdr.dev, or set PAPPARDELLE_BACKEND=tmux.',
						].join('\n'),
					};
				}

				case 'failed': {
					return {
						kind: 'refused',
						message: `Error: could not open a herdr workspace for this repo: ${attached.reason}`,
					};
				}
			}
		},

		async setup(inputs) {
			if (!paneId || !tabId || !workspaceId) {
				return {
					kind: 'standalone',
					reason: 'Not in a herdr pane (HERDR_PANE_ID is not set)',
				};
			}

			const done = startupTrace.current?.begin('layout-setup');
			const session = herdrLayoutSession(
				{rail: paneId, tabId, workspaceId},
				deps,
			);
			const laidOut = await session.layOut(inputs);
			if (!laidOut.ok) {
				const reason = describeFailure(laidOut.failure);
				log.error(`Failed to set up the herdr pane layout: ${reason}`);
				done?.('failed');
				return outcomeOf(laidOut.failure).kind === 'unavailable'
					? {kind: 'unavailable', reason}
					: {kind: 'standalone', reason};
			}

			done?.();
			return {kind: 'ready', layout: session};
		},

		popupAvailable() {
			return false;
		},

		// No tmux sits between the rail and the terminal.
		statusReportDepth() {
			return 0;
		},

		companionWidth: windowCompanionWidth('herdr'),
	};
}

type Viewer = {pane: string; target: ViewerTarget | null};

export type HerdrRailTab = {rail: string; tabId: string; workspaceId: string};

export function herdrLayoutSession(
	tab: HerdrRailTab,
	deps: HerdrHostDeps,
): LayoutSession & {
	/** Finds or makes the viewers the plan has room for, and sizes the tab. */
	layOut(inputs: LayoutInputs): Promise<HerdrResult<void>>;
} {
	const {rpc} = deps;
	const context: ViewerContext = {cwd: deps.cwd, coreEnv: coreEnv(deps.env)};
	const viewers: Record<ViewerRole, Viewer | null> = {
		agent: null,
		companion: null,
	};
	let plan: PlannedLayout | null = null;

	const present = async (): Promise<HerdrResult<Set<string>>> => {
		const exported = await exportTab(tab.tabId, rpc);
		return exported.ok ? succeeded(paneIdsIn(exported.value)) : exported;
	};

	/** Puts every split back to the plan's sizes. */
	const resize = async (): Promise<HerdrResult<void>> => {
		if (!plan) return succeeded(undefined);
		const exported = await exportTab(tab.tabId, rpc);
		if (!exported.ok) return exported;
		const weights = planWeights(plan, {
			rail: tab.rail,
			agent: viewers.agent?.pane ?? null,
			companion: viewers.companion?.pane ?? null,
		});
		for (const {path, ratio} of ratioChanges(exported.value, weights)) {
			const set = await setSplitRatio(tab.tabId, path, ratio, rpc);
			if (!set.ok) return set;
		}

		return succeeded(undefined);
	};

	/**
	 * Point the `role` viewer at `target`: a new viewer takes the old one's
	 * place, or the place beside the rail or agent viewer when the old one has
	 * gone (its `hc attach` exits when its terminal ends).
	 */
	const point = async (
		role: ViewerRole,
		target: ViewerTarget,
		panes: Set<string>,
	): Promise<HerdrResult<'unchanged' | 'replaced' | 'created'>> => {
		const old = viewers[role];
		const kept = old && panes.has(old.pane) ? old : null;
		if (kept?.target && sameTarget(kept.target, target))
			return succeeded('unchanged');

		const made = await paneInNewTab(
			tab.workspaceId,
			viewerNode(role, target, context),
			rpc,
		);
		if (!made.ok) return made;
		const agentViewer = viewers.agent && panes.has(viewers.agent.pane);
		const place = kept
			? {target: kept.pane, split: 'right' as const}
			: role === 'companion' && agentViewer
				? {target: viewers.agent!.pane, split: 'right' as const}
				: {
						target: tab.rail,
						split: plan ? splitDirection(plan) : ('right' as const),
					};
		const moved = await movePane(
			made.value,
			{tabId: tab.tabId, ...place, ratio: 0.5},
			rpc,
		);
		if (!moved.ok) {
			const dropped = await closePane(made.value, rpc);
			if (!dropped.ok) log.warn(describeFailure(dropped.failure));
			return moved;
		}

		viewers[role] = {pane: made.value, target};
		panes.add(made.value);
		if (!kept) return succeeded('created');
		panes.delete(kept.pane);
		const closed = await closePane(kept.pane, rpc);
		return closed.ok ? succeeded('replaced') : closed;
	};

	/** Points each viewer in turn; `created` when one had to be made anew. */
	const pointAll = async (
		targets: ReadonlyArray<[ViewerRole, ViewerTarget]>,
		signal?: AbortSignal,
	): Promise<
		HerdrResult<{kind: 'done'; created: boolean} | {kind: 'cancelled'}>
	> => {
		const panes = await present();
		if (!panes.ok) return panes;
		let created = false;
		for (const [role, target] of targets) {
			if (signal?.aborted) return succeeded({kind: 'cancelled'});
			const pointed = await point(role, target, panes.value);
			if (!pointed.ok) return pointed;
			created ||= pointed.value === 'created';
		}

		return succeeded({kind: 'done', created});
	};

	/** Points the viewers, then gives a new viewer's split the plan's sizes. */
	const pointAndSize = async (
		targets: ReadonlyArray<[ViewerRole, ViewerTarget]>,
		signal?: AbortSignal,
	): Promise<HerdrResult<'done' | 'cancelled'>> => {
		const pointed = await pointAll(targets, signal);
		if (!pointed.ok) return pointed;
		if (pointed.value.kind === 'cancelled') return succeeded('cancelled');
		// A replaced viewer keeps its slot's size; a new one split a pane in
		// two.
		if (pointed.value.created) {
			const resized = await resize();
			if (!resized.ok) log.warn(describeFailure(resized.failure));
		}

		return succeeded('done');
	};

	const hostOutcome = (result: HerdrResult<unknown>): HostOutcome =>
		result.ok ? {kind: 'done'} : outcomeOf(result.failure);

	return {
		...herdrSessionDefaults('herdr'),
		railRef: tab.rail,

		async layOut(inputs) {
			const area = await tabArea(tab.rail, rpc);
			if (!area.ok) return area;
			plan = planLayout(area.value, inputs);
			const exported = await exportTab(tab.tabId, rpc);
			if (!exported.ok) return exported;
			const found = viewersIn(exported.value, tab.rail);
			for (const role of ['agent', 'companion'] as const) {
				if (found[role]) viewers[role] = {pane: found[role], target: null};
			}

			const blank: ViewerTarget = {kind: 'message', text: ''};
			const missing: Array<[ViewerRole, ViewerTarget]> = [];
			if (!viewers.agent) missing.push(['agent', blank]);
			if (!viewers.companion && plan.hasCompanion)
				missing.push(['companion', blank]);
			const pointed = await pointAll(missing);
			if (!pointed.ok) return pointed;
			const resized = await resize();
			if (!resized.ok) return resized;
			const focused = await focusPane(tab.rail, rpc);
			if (!focused.ok) log.warn(describeFailure(focused.failure));
			log.info(
				`Herdr tab ${tab.tabId}: rail ${tab.rail}, agent ${viewers.agent?.pane}, companion ${viewers.companion?.pane ?? '(none)'}`,
			);
			return succeeded(undefined);
		},

		async show(space, request): Promise<ShowOutcome> {
			const traceDone = startupTrace.current?.begin('attachment');
			const ensured = await ensureSpace(space, request, deps.runtime);
			if (ensured.kind === 'not-ready') {
				traceDone?.(
					ensured.outcome.kind === 'cancelled' ? 'cancelled' : 'failed',
				);
				return ensured.outcome;
			}

			const sessions = sessionNamesFor(space.key, space.repo);
			const targets: Array<[ViewerRole, ViewerTarget]> = [
				['agent', {kind: 'terminal', session: sessions.agent}],
			];
			if (ensured.companion && viewers.companion)
				targets.push([
					'companion',
					{kind: 'terminal', session: sessions.companion},
				]);
			const pointed = await pointAndSize(targets, request.signal);
			if (!pointed.ok) {
				const reason = describeFailure(pointed.failure);
				log.error(`Failed to show ${space.key}: ${reason}`);
				traceDone?.('failed');
				return outcomeOf(pointed.failure);
			}

			if (pointed.value === 'cancelled') {
				traceDone?.('cancelled');
				return {kind: 'cancelled'};
			}

			log.info(`Showing ${request.label ?? space.key}`);
			traceDone?.();
			return {kind: 'shown'};
		},

		forget(space: SpaceRef) {
			const sessions = sessionNamesFor(space.key, space.repo);
			for (const viewer of Object.values(viewers)) {
				const target = viewer?.target;
				if (
					target?.kind === 'terminal' &&
					(target.session === sessions.agent ||
						target.session === sessions.companion)
				)
					viewer!.target = null;
			}
		},

		async focus(role) {
			const pane = role === 'rail' ? tab.rail : viewers[role]?.pane;
			if (!pane) return {kind: 'done'};
			return hostOutcome(await focusPane(pane, rpc));
		},

		async showMessage(role, message) {
			if (role === 'companion' && !viewers.companion) return {kind: 'done'};
			return hostOutcome(
				await pointAndSize([[role, {kind: 'message', text: message}]]),
			);
		},

		async reconcile(zoomed, inputs) {
			const area = await tabArea(tab.rail, rpc);
			if (!area.ok) return outcomeOf(area.failure);
			const measured = planLayout(area.value, inputs);
			// The panes keep the direction they were made in, so a tab that
			// crossed the stacking width keeps the sizes it was last given.
			if (!plan || plan.stacked === measured.stacked) {
				plan = measured;
				if (!zoomed) {
					const resized = await resize();
					if (!resized.ok) return outcomeOf(resized.failure);
				}
			}

			return {
				kind: 'reconciled',
				dimensions: railDimensions(),
				plan,
				companionColumns: null,
				rebuilt: false,
			};
		},

		async close() {
			let first: HostOutcome = {kind: 'done'};
			for (const viewer of Object.values(viewers)) {
				if (!viewer) continue;
				const closed = await closePane(viewer.pane, rpc);
				if (!closed.ok && first.kind === 'done')
					first = outcomeOf(closed.failure);
			}

			return first;
		},
	};
}
