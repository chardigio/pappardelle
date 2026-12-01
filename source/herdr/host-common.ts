// What the `herdr` and `herdr-app` layout sessions answer alike: neither
// shows companion splits yet, binds keys or knows a dragged width.

import type {
	LayoutEvents,
	LayoutSession,
	ReconcileOutcome,
} from '../backend-port.ts';
import type {TerminalBackendName} from '../backend.ts';
import {DEFAULT_GEOMETRY} from '../layout-plan.ts';
import type {RailPanes} from './layout.ts';

/** The rail's own pane, which the TUI draws into. */
export function railDimensions(): {rows: number; cols: number} {
	return {
		rows: process.stdout.rows ?? DEFAULT_GEOMETRY.rows,
		cols: process.stdout.columns ?? DEFAULT_GEOMETRY.cols,
	};
}

/**
 * The rail's own pane as it is: the host resizes nothing, so the plan says
 * only whether a companion viewer exists.
 */
export function railReconcile(panes: RailPanes): ReconcileOutcome {
	return {
		kind: 'reconciled',
		dimensions: railDimensions(),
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
		rebuilt: false,
	};
}

/**
 * Neither host says when its window or tab has focus, so the rail counts as
 * looked at throughout and sends no focus events. A client arriving at the
 * tab resizes the rail, which is when reports may have been missed.
 */
export function watchRailResize(events: LayoutEvents): () => void {
	const onResize = () => {
		events.resync();
	};

	process.stdout.on('resize', onResize);
	return () => {
		process.stdout.off('resize', onResize);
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
		watch: watchRailResize,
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
