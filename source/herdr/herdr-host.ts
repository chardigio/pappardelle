// The `herdr` layout host: the rail in a herdr workspace, with viewer panes
// split off it that run `hc attach` on the space's hc terminals.

import type {
	LayoutHost,
	LayoutSession,
	PaneRole,
	TerminalRuntime,
} from '../backend-port.ts';
import type {BackendEnv} from '../backends.ts';
import {getRepoRoot} from '../config.ts';
import {createLogger} from '../logger.ts';
import {shellQuote} from '../shell-quote.ts';
import {startupTrace} from '../startup-trace.ts';
import {showInHerdrViewers} from './attach.ts';
import {describeFailure, outcomeOf} from './failure.ts';
import {launchHerdrWorkspace} from './launch.ts';
import {
	focusPane,
	runInPaneResult,
	type HerdrCli,
	type RailPanes,
} from './layout.ts';
import {setupHerdrLayout} from './layout-setup.ts';
import {herdrSessionDefaults, railReconcile} from './host-common.ts';

const log = createLogger('herdr-host');

export type HerdrHostDeps = {
	env: BackendEnv;
	runtime: TerminalRuntime;
	cli: HerdrCli;
};

function messageCommand(message: string): string {
	return message ? `clear; printf '%s\\n' ${shellQuote(message)}` : 'clear';
}

export function herdrLayoutHost(deps: HerdrHostDeps): LayoutHost {
	const {env} = deps;
	const {paneId, tabId, workspaceId} = env.herdr;
	const inHerdr = Boolean(paneId && tabId && workspaceId);
	return {
		async enter(launch) {
			if (env.tmux.socket) return {kind: 'inside'};
			const outerDone = startupTrace.current?.begin('outer-bootstrap');
			if (inHerdr) {
				outerDone?.('ok');
				return {kind: 'inside'};
			}

			const launched = await launchHerdrWorkspace(
				launch.repo,
				launch.command,
				getRepoRoot(),
				{},
			);
			outerDone?.(launched ? 'delegated' : 'failed');
			startupTrace.current?.finish('delegated');
			return {kind: 'delegated', exitCode: launched ? 0 : 1};
		},

		async setup(inputs) {
			if (!paneId || !inHerdr) {
				return {
					kind: 'standalone',
					reason: 'Not in a herdr pane (HERDR_PANE_ID is not set)',
				};
			}

			const panes = await setupHerdrLayout(paneId, inputs.spaceCount, deps.cli);
			return panes
				? {kind: 'ready', layout: herdrLayoutSession(panes, deps)}
				: {
						kind: 'standalone',
						reason: 'Failed to set up the herdr pane layout',
					};
		},

		popupAvailable() {
			return false;
		},
	};
}

export function herdrLayoutSession(
	panes: RailPanes,
	deps: HerdrHostDeps,
): LayoutSession {
	const paneOf = (role: PaneRole): string | null => panes[role];
	return {
		...herdrSessionDefaults('herdr'),
		railRef: panes.rail,

		async show(space, request) {
			return showInHerdrViewers(panes, space, request, deps);
		},

		async focus(role) {
			const pane = paneOf(role);
			if (!pane) return {kind: 'done'};
			const focused = await focusPane(pane, deps.cli);
			return focused.ok ? {kind: 'done'} : outcomeOf(focused.failure);
		},

		async showMessage(role, message) {
			const pane = paneOf(role);
			if (!pane) return {kind: 'done'};
			const ran = await runInPaneResult(
				pane,
				messageCommand(message),
				deps.cli,
			);
			if (ran.ok) return {kind: 'done'};
			log.error(
				`Failed to display message in pane ${pane}: ${describeFailure(ran.failure)}`,
			);
			return outcomeOf(ran.failure);
		},

		async reconcile() {
			return railReconcile(panes);
		},
	};
}
