// The `herdr-app` layout host: the rail as a pane of the Herdr window, with
// viewer panes beside it that `terminal.show` the space's hc terminals.

import type {
	LayoutHost,
	LayoutSession,
	TerminalRuntime,
} from '../backend-port.ts';
import type {BackendEnv} from '../backends.ts';
import {createLogger} from '../logger.ts';
import type {AppCli} from './app.ts';
import {focusPaneResult, locateResult} from './app-layout.ts';
import {setupDesktopLayout} from './app-layout-setup.ts';
import {showInWindow} from './attach.ts';
import {describeFailure, outcomeOf} from './failure.ts';
import {herdrSessionDefaults, railReconcile} from './host-common.ts';
import type {RailPanes} from './layout.ts';
import type {Core} from './terminals.ts';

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
	return {
		// The window owns the panes, and this process must be one of them: a
		// rail with no window around it has nowhere to put them, so the launch
		// fails loudly instead of running a rail nobody can see.
		async enter() {
			if (env.tmux.socket) return {kind: 'inside'};
			const located = await locateResult(env.terminalId ?? undefined, deps.cli);
			if (!located.ok) {
				log.warn(
					`Could not ask the Herdr window: ${describeFailure(located.failure)}`,
				);
			}

			return located.ok && located.value
				? {kind: 'inside'}
				: {kind: 'refused', message: NOT_IN_WINDOW};
		},

		async setup() {
			const panes = await setupDesktopLayout({
				cli: deps.cli,
				core: deps.core,
				terminalId: env.terminalId,
			});
			return panes
				? {kind: 'ready', layout: appLayoutSession(panes, deps)}
				: {
						kind: 'standalone',
						reason: 'Failed to set up the Herdr window layout',
					};
		},

		popupAvailable() {
			return false;
		},
	};
}

export function appLayoutSession(
	panes: RailPanes,
	deps: AppHostDeps,
): LayoutSession {
	return {
		...herdrSessionDefaults('herdr-app'),
		railRef: panes.rail,

		async show(space, request) {
			return showInWindow(panes, space, request, deps);
		},

		async focus(role) {
			const pane = panes[role];
			if (!pane) return {kind: 'done'};
			const focused = await focusPaneResult(pane, deps.cli);
			return focused.ok ? {kind: 'done'} : outcomeOf(focused.failure);
		},

		// The window's panes have terminals of their own; showing a message
		// would replace the space's agent with text. The rail already carries
		// the empty state, so there is nothing to write here.
		async showMessage(_role, message) {
			log.debug(`No message pane in the Herdr window (${message})`);
			return {kind: 'done'};
		},

		async reconcile() {
			return railReconcile(panes);
		},

		// The panes are the window's, and the person's other spaces and tabs
		// live in it: quitting must not close any of them.
		async close() {
			return {kind: 'done'};
		},
	};
}
