import type {IssueTrackerProvider} from '../../source/providers/types.ts';

/** A tracker with none of the optional capabilities, for views that only pass it on. */
export const plainTracker = {
	name: 'beads',
	getWorkflowStateColor: () => null,
} as unknown as IssueTrackerProvider;
