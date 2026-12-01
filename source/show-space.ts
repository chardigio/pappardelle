import type {
	LayoutSession,
	ShowOutcome,
	ShowRequest,
	SpaceRef,
} from './backend-port.ts';

/** What the agent viewer says in place of a space that could not be shown. */
export function notShownMessage(key: string, reason: string): string {
	return `${key} could not be shown: ${reason}\n\ne in the rail shows why`;
}

/**
 * Shows `space` in the viewers. A show that fails may leave them on the
 * space shown before, where typing would reach the wrong agent, so they
 * say why instead.
 */
export async function showSpace(
	layout: Pick<LayoutSession, 'show' | 'showMessage' | 'closeSplits'>,
	space: SpaceRef,
	request: ShowRequest,
): Promise<ShowOutcome> {
	const shown = await layout.show(space, request);
	if (
		(shown.kind === 'failed' || shown.kind === 'unavailable') &&
		!request.signal?.aborted
	) {
		await layout.closeSplits();
		await layout.showMessage('agent', notShownMessage(space.key, shown.reason));
		await layout.showMessage('companion', '');
	}

	return shown;
}
