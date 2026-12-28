import {recordIssueTitles} from './providers/index.ts';
import type {IssueTrackerProvider, TrackerIssue} from './providers/types.ts';
import type {SpaceStateDao} from './space-state.ts';

/**
 * The tracker's issue reads, keeping each space's issue title as they go, so
 * that `pappardelle space get` answers with it without calling the tracker.
 */
export class IssueReads {
	constructor(
		readonly tracker: IssueTrackerProvider,
		private readonly titles: SpaceStateDao,
	) {}

	async getIssue(issueKey: string): Promise<TrackerIssue | null> {
		const issue = await this.tracker.getIssue(issueKey);
		await recordIssueTitles(this.titles, [[issueKey, issue]]);
		return issue;
	}

	async getIssues(
		issueKeys: string[],
	): Promise<Map<string, TrackerIssue | null>> {
		const issues = await this.tracker.getIssues(issueKeys);
		await recordIssueTitles(this.titles, issues);
		return issues;
	}

	/** Claim an issue, for trackers that support it. */
	async claimIssue(issueKey: string): Promise<boolean> {
		try {
			if (!this.tracker.claimIssue) return false;
			return await this.tracker.claimIssue(issueKey);
		} catch {
			return false;
		}
	}
}
