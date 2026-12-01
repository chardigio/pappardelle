// The `herdr-app` layout host: the rail as a pane of the Herdr window, with
// viewer panes beside it that `terminal.show` the space's hc terminals.

import {tmpdir} from 'node:os';
import path from 'node:path';
import type {
	LayoutHost,
	LayoutSession,
	TerminalRuntime,
} from '../backend-port.ts';
import type {BackendEnv} from '../backends.ts';
import {createLogger} from '../logger.ts';
import type {AppCli} from './app.ts';
import {planLayout} from '../layout-plan.ts';
import {focusPaneResult} from './app-layout.ts';
import {setupDesktopLayout, type DesktopLayout} from './app-layout-setup.ts';
import {showInWindow} from './attach.ts';
import {describeFailure, outcomeOf} from './failure.ts';
import {
	herdrSessionDefaults,
	railDimensions,
	windowCompanionWidth,
} from './host-common.ts';
import {terminalAt, type Core} from './terminals.ts';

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

function appLayoutSession(
	{panes, plan}: DesktopLayout,
	deps: AppHostDeps & {frameFile: string},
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
