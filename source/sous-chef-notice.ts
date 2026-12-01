import type {BindOutcome} from './backend-port.ts';

export type SousChefKeyNotice = {
	/** For the rail's header for a few seconds, short enough for its narrowest. */
	header: string;
	/** For the rail's list of notices and errors, with the way to turn it off. */
	detail: string;
};

/**
 * What the rail says when the sous-chef's jump key could not be bound, or null
 * when there is nothing to say. Only tmux binds keys over the whole screen;
 * elsewhere the main row is the way to the sous-chef. With no sous-chef the
 * key has nothing to reach, so nothing is said.
 */
export function sousChefKeyNotice(
	bound: BindOutcome,
	key: string | null,
	sousChefEnabled: boolean,
): SousChefKeyNotice | null {
	if (bound.kind !== 'unsupported' || key === null || !sousChefEnabled) {
		return null;
	}

	return {
		header: `${key}: tmux only`,
		detail: `sous_chef.key (${key}) works only with backend: tmux. Select the main row to reach the sous-chef, or set sous_chef.key: false to drop this notice.`,
	};
}
