// The space a space is a child of. Recorded when the child is admitted,
// before its worktree exists, and kept when either space closes: a child
// opened again is still its parent's. Only a move replaces or removes it.

import type {Unreadable} from './state-db.ts';

export type SpaceParent = {key: string; parent: string} & (
	| {
			kind: 'space';
			/**
			 * The branch checked out in the parent's worktree when the child was
			 * admitted or last moved under it. idow's `--base` and the commit count
			 * `spaces` shows read it.
			 */
			baseBranch: string;
	  }
	// A partner agent has no worktree of its own, so its child's base is the
	// default branch, as any other space's is.
	| {kind: 'partner'}
);

/** The local branch a child's base is, or null for the default branch. */
export function baseBranchOf(link: SpaceParent): string | null {
	return link.kind === 'space' ? link.baseBranch : null;
}

export type SpaceParentList =
	| {kind: 'parents'; parents: SpaceParent[]}
	| Unreadable;

/**
 * Why a link was not written: stations are one level deep, so a parent is
 * never a child and a child never a parent.
 */
export type LinkRefusal = 'parent-is-child' | 'child-is-parent';

export type LinkRecord =
	| {kind: 'written'}
	| {kind: 'refused'; reason: LinkRefusal};

export type LinkReplace =
	| {
			kind: 'written';
			/** A child is never a station chef, so the move took the mark off. */
			stationChefCleared: boolean;
	  }
	| {kind: 'refused'; reason: LinkRefusal};

export interface SpaceParentDao {
	/** Every link of this repo, whether its spaces are open or closed. */
	list(): SpaceParentList;
	/**
	 * Store a child's parent. A key that has one keeps it, so an idow rerun
	 * never undoes a move.
	 */
	record(link: SpaceParent): Promise<LinkRecord>;
	/** Move a child to `link`'s parent, whatever parent it had. */
	replace(link: SpaceParent): Promise<LinkReplace>;
	/** Detach a child: it has no parent from now on. */
	remove(key: string): Promise<void>;
	/** Calls `listener` when any of this repo's links changed. */
	watch(listener: () => void): () => void;
}
