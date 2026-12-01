import type {BindOutcome} from './backend-port.ts';

/**
 * What the rail says when the sous-chef jump key could not be bound, or null
 * when there is nothing to say. Only tmux binds keys over the whole screen;
 * elsewhere the main row is the way to the sous-chef.
 */
export function sousChefKeyNotice(
	bound: BindOutcome,
	key: string | null,
): string | null {
	if (bound.kind !== 'unsupported' || key === null) return null;
	return `sous_chef.key (${key}) works only with backend: tmux. Select the main row to reach the sous-chef.`;
}
