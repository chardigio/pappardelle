// The space a space was opened under. Recorded when the child is admitted,
// before its worktree exists, and never removed: a child opened again is
// still its parent's.

import type {Unreadable} from './state-db.ts';

export type SpaceParent = {key: string; parent: string} & (
	| {
			kind: 'space';
			/**
			 * The branch checked out in the parent's worktree when the child was
			 * admitted. The child's branch starts from it.
			 */
			baseBranch: string;
	  }
	// A partner agent has no worktree of its own, so its child's branch starts
	// from the default branch, as any other space's does.
	| {kind: 'partner'}
);

/** The local branch a child's branch started from, or null for the default branch. */
export function baseBranchOf(link: SpaceParent): string | null {
	return link.kind === 'space' ? link.baseBranch : null;
}

export type SpaceParentList =
	| {kind: 'parents'; parents: SpaceParent[]}
	| Unreadable;

export interface SpaceParentDao {
	/** Every link of this repo, whether its spaces are open or closed. */
	list(): SpaceParentList;
	/**
	 * Store a child's parent. A key that has one keeps it: a space is never
	 * moved to another station.
	 */
	record(link: SpaceParent): Promise<void>;
}
