import type {
	Failed,
	LayoutSession,
	ShowOutcome,
	ShowRequest,
	SpaceRef,
	Unavailable,
} from './backend-port.ts';
import {createLogger} from './logger.ts';

const log = createLogger('show-space');

/** `explained`: the agent viewer says why. If not, it may still be on the space shown before. */
export type ShowSpaceOutcome =
	| Exclude<ShowOutcome, Failed | Unavailable>
	| ((Failed | Unavailable) & {explained: boolean});

/** How long a space's programs may take to start before the viewers leave the space shown before. */
export const STARTING_AFTER_MS = 1000;

type Viewers = Pick<LayoutSession, 'show' | 'showMessage' | 'closeSplits'>;

function notShownLine(key: string, reason: string): string {
	return `${key} could not be shown: ${reason}`;
}

/** What the agent viewer says in place of a space that could not be shown. */
export function notShownMessage(key: string, reason: string): string {
	return `${notShownLine(key, reason)}\n\ne in the rail shows why`;
}

export function startingMessage(key: string): string {
	return `Starting ${key}…`;
}

async function showMessages(
	layout: Viewers,
	agent: string,
	companion: string,
): Promise<{agentShown: boolean}> {
	await layout.closeSplits();
	const shown = await layout.showMessage('agent', agent);
	await layout.showMessage('companion', companion);
	return {agentShown: shown.kind === 'done'};
}

/**
 * Shows `space` in the viewers. Until it is shown they are on the space
 * shown before, where typing would reach the wrong agent. So a space whose
 * programs are slow to start has the viewers say it is starting meanwhile,
 * and one that fails has them say why, with the reason they point to in the
 * rail's error list.
 */
export async function showSpace(
	layout: Viewers,
	space: SpaceRef,
	request: ShowRequest,
	startingAfterMs = STARTING_AFTER_MS,
): Promise<ShowSpaceOutcome> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let starting: Promise<unknown> | undefined;
	const started = async () => {
		clearTimeout(timer);
		await starting;
	};
	const shown = await layout.show(space, {
		...request,
		async start() {
			clearTimeout(timer);
			timer = setTimeout(() => {
				if (request.signal?.aborted) return;
				const message = startingMessage(space.key);
				starting = showMessages(layout, message, message);
			}, startingAfterMs);
			return request.start();
		},
		started,
	});
	await started();
	if (shown.kind !== 'failed' && shown.kind !== 'unavailable') return shown;
	if (request.signal?.aborted) return {...shown, explained: false};
	log.warn(notShownLine(space.key, shown.reason));
	const {agentShown} = await showMessages(
		layout,
		notShownMessage(space.key, shown.reason),
		'',
	);
	return {...shown, explained: agentShown};
}
