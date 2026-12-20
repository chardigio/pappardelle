// Types for Pappardelle TUI

// Brand colors
export const COLORS = {
	CLAUDE_ORANGE: '#DE7356',
} as const;

import type {RailStatus, TrackerIssue} from './providers/types.ts';

export type {
	PipelineStatus,
	RailStatus,
	TrackerIssue,
} from './providers/types.ts';

import type {ProgramStatusInfo} from './program-status.ts';
/**
 * SpaceData represents a DOW workspace (Linear issue with worktree)
 */
export interface SpaceData {
	name: string; // Issue key (e.g., STA-123) or branch name for main worktree
	statusKey?: string; // Repo-qualified key for hook status lookups (e.g., "pappa-chex-main"); defaults to name
	linearIssue?: TrackerIssue;
	/** Provider-agnostic alias for linearIssue. Prefer this in new code. */
	trackerIssue?: TrackerIssue;
	programStatus?: ProgramStatusInfo;
	worktreePath: string | null;
	isMainWorktree?: boolean; // True for the main (master/main) worktree — cannot be deleted
	/** A partner agent from `agents:` in the config: a permanent row beside main, with no issue or worktree of its own. */
	isPartnerAgent?: boolean;
	/** A partner taken out of `agents:`, shown until its last child closes. */
	removedPartner?: boolean;
	isDirty?: boolean; // True if worktree has uncommitted changes (used for main worktree color)
	isPending?: boolean; // True for placeholder rows shown while a new session is starting
	pendingTitle?: string; // Title text for pending rows (e.g., "Opening..." or "Starting new session...")
	railStatus?: RailStatus; // Snapshot of PR pipeline state + unresolved comment count (from VcsHostProvider.getRailStatus)
	profileEmoji?: string; // Optional emoji for the active profile, rendered to the left of the Claude status icon
	/** The space this one was opened under, while that space is open. */
	parent?: string;
}
