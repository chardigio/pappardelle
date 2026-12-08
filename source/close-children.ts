// Closing a parent from the rail closes its child spaces with it, and only
// the ones its dialog listed: the dialog is the user's consent for those.

import {childrenOf, type Stations} from './station.ts';

/** Why a space stays open over its child spaces, and the children that keep it. */
export type CloseRefusal =
	// idow is still setting these up, and opens them when it finishes.
	| {kind: 'starting'; children: string[]}
	// Its open children now, which are not the ones its dialog listed.
	| {kind: 'changed'; children: string[]}
	// Still open or starting when the space itself came to close.
	| {kind: 'open'; children: string[]};

/**
 * Whether `space` may close together with the child spaces its dialog
 * `listed`. A child with no rail row yet, still starting or opened since the
 * rail last drew, would otherwise outlive a parent the user was told closes
 * with all its children.
 */
export function closeWithChildren(
	stations: Stations,
	space: string,
	listed: readonly string[],
): {kind: 'allowed'} | {kind: 'refused'; reason: CloseRefusal} {
	const children = childrenOf(stations, space);
	const starting = children.filter(key => stations.starting.has(key));
	if (starting.length > 0)
		return {kind: 'refused', reason: {kind: 'starting', children: starting}};
	const isListed =
		children.length === listed.length &&
		children.every(key => listed.includes(key));
	return isListed
		? {kind: 'allowed'}
		: {kind: 'refused', reason: {kind: 'changed', children}};
}

/**
 * What the rail says about a refused close. The header leads with the space
 * and the reason, which is all a rail at its default width has room for; the
 * child keys go to the log.
 */
export function closeRefusalNotice(
	space: string,
	refusal: CloseRefusal,
): {header: string; detail: string} {
	const children = refusal.children.join(', ');
	switch (refusal.kind) {
		case 'starting': {
			return {
				header: `${space}: child is starting — try again once it is open`,
				detail: `Not closing ${space}: child spaces still starting: ${children}`,
			};
		}

		case 'changed': {
			return {
				header: `${space}: children changed — nothing closed, press x again`,
				detail: `Not closing ${space}: its open child spaces are no longer the ones its dialog listed. Open now: ${children || 'none'}`,
			};
		}

		case 'open': {
			return {
				header: `${space}: child spaces open — close them first`,
				detail: `Not closing ${space}: child spaces still open or starting: ${children}`,
			};
		}
	}
}
