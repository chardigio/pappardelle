import type {IssueTrackerProvider} from '../../source/providers/types.ts';

/** A tracker with none of the optional capabilities, for views that only pass it on. */
export const plainTracker = {
	name: 'beads',
	getWorkflowStateColor: () => null,
} as unknown as IssueTrackerProvider;

/** A tracker the Close Space dialog can pick an issue state for; it lists none. */
export const pickingTracker: IssueTrackerProvider = {
	...plainTracker,
	listStates: async () => [],
	setIssueState: async () => true,
	closeIssue: async () => true,
};
