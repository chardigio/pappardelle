// What a change to the config files means for a running TUI.

import {getPaneWidths} from './config.ts';
import type {ConfigSnapshot} from './config-repository.ts';
import {isDeepStrictEqual} from './deep-equal.ts';

export type ReloadOutcome =
	| {kind: 'unchanged'}
	/** The rail keeps the last good config and says why the new one can't load. */
	| {kind: 'invalid'}
	| {kind: 'changed'; paneWidthsChanged: boolean};

export function reloadOutcome(
	previous: ConfigSnapshot,
	next: ConfigSnapshot,
): ReloadOutcome {
	if (next.load.kind === 'invalid') return {kind: 'invalid'};
	if (isDeepStrictEqual(previous.config, next.config))
		return {kind: 'unchanged'};
	return {
		kind: 'changed',
		paneWidthsChanged: !isDeepStrictEqual(
			getPaneWidths(previous.config),
			getPaneWidths(next.config),
		),
	};
}
