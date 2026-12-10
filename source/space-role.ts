// What a space's agent is to the spaces around it. Its role decides the
// prompt it launches on and what its instructions tell it to report, and to
// whom.

import {MAIN_WORKTREE_KEY} from './space-utils.ts';

export type SpaceRole = 'sous-chef' | 'line-cook' | 'child' | 'worker';

export function spaceRole(
	key: string,
	sousChef: boolean,
	{lineCook, parent}: {lineCook: boolean; parent: string | null},
): SpaceRole {
	if (key === MAIN_WORKTREE_KEY) return sousChef ? 'sous-chef' : 'worker';
	if (lineCook) return 'line-cook';
	if (parent !== null) return 'child';
	return 'worker';
}
