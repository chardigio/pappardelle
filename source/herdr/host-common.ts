// What the `herdr` and `herdr-app` layout sessions answer alike: neither
// binds keys or knows a dragged width.

import type {
	CompanionWidthSupport,
	HostOutcome,
	LayoutEvents,
	LayoutSession,
	RelaunchOutcome,
} from '../backend-port.ts';
import type {TerminalBackendName} from '../backend.ts';
import {DEFAULT_GEOMETRY} from '../layout-plan.ts';

/**
 * What the companion viewer shows for a space whose companion did not start.
 * The start already failed, and its reason is in the rail's error list.
 */
export function noCompanionMessage(key: string): string {
	return `${key} has no companion running\n\ne in the rail shows why`;
}

/** The rail's own pane, which the TUI draws into. */
export function railDimensions(): {rows: number; cols: number} {
	return {
		rows: process.stdout.rows ?? DEFAULT_GEOMETRY.rows,
		cols: process.stdout.columns ?? DEFAULT_GEOMETRY.cols,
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

export function windowCompanionWidth(
	name: Exclude<TerminalBackendName, 'tmux'>,
): CompanionWidthSupport {
	return {
		kind: 'unsupported',
		reason: `the companion column width is the window's under backend: ${name}`,
	};
}

/**
 * Neither host can rerun the rail in its pane, so after an install the
 * layout is closed as a quit closes it, and the person starts the rail again.
 */
export async function relaunchByClosing(
	close: () => Promise<HostOutcome>,
): Promise<RelaunchOutcome> {
	const closed = await close();
	return closed.kind === 'done' ? {kind: 'closed'} : closed;
}

export function herdrSessionDefaults(
	name: Exclude<TerminalBackendName, 'tmux'>,
): Pick<
	LayoutSession,
	'forget' | 'watch' | 'companionWidth' | 'bindSousChefKey' | 'routeDrops'
> {
	return {
		// A show always ensures and retargets, so there is nothing to forget.
		forget() {},
		watch: watchRailResize,
		companionWidth: windowCompanionWidth(name),
		async bindSousChefKey() {
			return {kind: 'unsupported'};
		},
		// A drop lands in the pane under the pointer already.
		routeDrops() {},
	};
}
