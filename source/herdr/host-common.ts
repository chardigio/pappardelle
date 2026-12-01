// What the `herdr` and `herdr-app` layout sessions answer alike: the window
// or workspace sizes the panes, and neither shows companion splits yet.

import type {LayoutSession, ReconcileOutcome} from '../backend-port.ts';
import type {TerminalBackendName} from '../backend.ts';
import type {RailPanes} from './layout.ts';

/**
 * The rail's own pane as it is: the host resizes nothing, so the plan says
 * only whether a companion viewer exists.
 */
export function railReconcile(panes: RailPanes): ReconcileOutcome {
	return {
		kind: 'reconciled',
		dimensions: {
			rows: process.stdout.rows ?? 40,
			cols: process.stdout.columns ?? 120,
		},
		plan: {
			direction: 'horizontal',
			stacked: false,
			listWidth: null,
			agentWidth: null,
			companionWidth: null,
			listHeight: null,
			agentHeight: null,
			hasCompanion: panes.companion !== null,
		},
		companionColumns: null,
	};
}

export function herdrSessionDefaults(
	name: Exclude<TerminalBackendName, 'tmux'>,
): Pick<
	LayoutSession,
	| 'forget'
	| 'syncSplits'
	| 'closeSplits'
	| 'watch'
	| 'companionWidth'
	| 'close'
	| 'relaunch'
	| 'bindSousChefKey'
	| 'routeDrops'
> {
	return {
		// A show always ensures and retargets, so there is nothing to forget.
		forget() {},
		async syncSplits() {
			return {kind: 'no-pane'};
		},
		async closeSplits() {
			return {kind: 'done'};
		},
		watch() {
			return () => {};
		},
		companionWidth: {
			kind: 'unsupported',
			reason: `the companion column width is the window's under backend: ${name}`,
		},
		async close() {
			return {kind: 'done'};
		},
		async relaunch() {
			return {kind: 'done'};
		},
		async bindSousChefKey() {
			return {kind: 'unsupported'};
		},
		// A drop lands in the pane under the pointer already.
		routeDrops() {},
	};
}
