// Provider interfaces for issue trackers and VCS hosts
// These abstractions allow pappardelle to work with Linear/Jira and GitHub/GitLab

export type TrackerProviderName = 'linear' | 'jira' | 'beads';

export type VcsProviderName = 'github' | 'gitlab';

export interface IssueTrackerConfig {
	provider: TrackerProviderName;
	base_url?: string; // Required for jira
	/** The type of an issue idow creates. Read by scripts/provider-helpers.sh. */
	default_issue_type?: string;
}

export interface VcsHostConfig {
	provider: VcsProviderName;
	host?: string; // For self-hosted GitLab
}

/**
 * Provider-agnostic issue representation.
 * Maps to LinearIssue shape for backwards compatibility.
 */
export interface TrackerIssue {
	identifier: string; // e.g., "STA-123" or "PROJ-456"
	title: string;
	state: {
		name: string;
		type: string;
		color: string;
	};
	project?: {
		name: string;
		/**
		 * Jira project key (e.g. "KAN"). Linear projects have no key. Carried so
		 * profile resolution can match `tracker_projects` entries written as
		 * either the display name or the key (STA-1649).
		 */
		key?: string;
	} | null;
	labels?: string[]; // Label names (e.g., ["bug", "feature"])
	// Canonical web URL as returned by the issue tracker — preferred over any
	// reconstruction because it embeds the correct workspace slug (Linear) and
	// the actual issue slug suffix.
	url?: string;
	/**
	 * ISO 8601 creation time. Capped watchlists spawn the oldest issues first.
	 * Jira leaves it unset because `acli workitem search` can't return the
	 * `created` field; its watchlist query sorts server-side instead.
	 */
	createdAt?: string;
}

/**
 * Result of checking if an issue has an associated PR/MR with actual changes.
 */
export interface PRInfo {
	hasPR: boolean;
	hasCommits: boolean;
	prNumber?: number;
	prUrl?: string;
}

export interface PRLink {
	number: number;
	url: string;
}

/**
 * Coarse-grained CI/CD pipeline state for the rail icon column.
 * - passing: all checks completed successfully
 * - failing: all checks completed, at least one non-success
 * - progressing_clean: one or more checks still running, nothing failed yet
 * - progressing_dirty: one or more checks still running, at least one already failed
 */
export const PIPELINE_STATUSES = [
	'passing',
	'failing',
	'progressing_clean',
	'progressing_dirty',
] as const;
export type PipelineStatus = (typeof PIPELINE_STATUSES)[number];

/**
 * Per-row data fetched from the VCS host for the ticket rail's status column.
 * `pipeline` is `null` when the branch has no open PR/MR (or when fetching
 * failed); in that case the rail should hide both the pipeline icon and the
 * comment icon even if `unresolvedCommentCount` is non-zero.
 *
 * `hasConflict` is true only when the host reports the PR/MR as un-mergeable
 * due to conflicts (GitHub `mergeable: CONFLICTING`). `UNKNOWN` (still
 * computing) is treated as false to avoid flicker on every fresh PR.
 */
export interface RailStatus {
	pipeline: PipelineStatus | null;
	unresolvedCommentCount: number;
	prNumber?: number;
	hasConflict?: boolean;
}

export type IssueKind = 'epic' | 'issue';

/** An issue's kind and tracker parent, as its provider reports them. */
export type IssueLineage = {kind: IssueKind; parent: string | null};

/**
 * `not-found`: the tracker answered that it has no such issue.
 * `unavailable`: the tracker could not be asked, or answered with something
 * unusable. It says nothing about the issue, so it is never read as "not an
 * epic" or "no parent".
 */
export type IssueLineageLookup =
	| {kind: 'lineage'; lineage: IssueLineage}
	| {kind: 'not-found'}
	| {kind: 'unavailable'};

/**
 * What a read does once the tracker's CLI has timed out. An open waits for the
 * lineage read, so that one gives up: a CLI that hung is likely to hang again.
 */
export type OnTimeout = 'retry' | 'give-up';

/**
 * How a write to the tracker went. `unsupported`: this tracker has no way to
 * make it, and `how` says what the user can do instead.
 */
export type TrackerWrite =
	| {kind: 'written'}
	| {kind: 'unsupported'; how: string}
	| {kind: 'failed'; detail: string};

/** The command that shows an issue, and its popup's title. */
export type IssuePopup = {argv: string[]; title: string};

/**
 * Issue tracker provider interface (Linear, Jira, etc.)
 */
export interface IssueTrackerProvider {
	readonly name: TrackerProviderName;

	/** Fetch an issue by key, with caching */
	getIssue(issueKey: string): Promise<TrackerIssue | null>;

	/** Fetch multiple issues in a single batch (one CLI call where possible). */
	getIssues(issueKeys: string[]): Promise<Map<string, TrackerIssue | null>>;

	/** Get a cached issue (no fetch) */
	getIssueCached(issueKey: string): TrackerIssue | null;

	/**
	 * Asked of the tracker every time and kept apart from `TrackerIssue`: the
	 * batch queries don't fetch these fields, so a cached issue from one of
	 * them would answer without them.
	 */
	getIssueLineage(issueKey: string): Promise<IssueLineageLookup>;

	/** Make `parentKey`'s issue the tracker parent of `issueKey`'s. */
	setIssueParent(issueKey: string, parentKey: string): Promise<TrackerWrite>;

	/** Make the issue an epic. Making an epic one again is no failure. */
	makeIssueEpic(issueKey: string): Promise<TrackerWrite>;

	/** Look up a workflow state color by state name */
	getWorkflowStateColor(stateName: string): string | null;

	/** Drop an issue from the cache, so nothing shows it until it is fetched again. */
	forgetIssue(issueKey: string): void;

	/** Clear all caches */
	clearCache(): void;

	/** Build the web URL for an issue */
	buildIssueUrl(issueKey: string): string;

	/** Set when the issue is shown in place, in a popup over the rail. */
	issuePopup?(issueKey: string): IssuePopup;

	/** Post a comment on an issue */
	createComment(issueKey: string, body: string): Promise<boolean>;

	/** Search for issues assigned to a user with matching statuses */
	searchAssignedIssues(
		assignee: string | undefined,
		statuses: string[],
	): Promise<TrackerIssue[]>;

	/**
	 * Unblocked, unstarted work the user could pick up right now, offered as
	 * suggestions in the new-session prompt.
	 */
	listReadyIssues?(): Promise<TrackerIssue[]>;

	/** Mark an issue done from inside the TUI. */
	closeIssue?(issueKey: string): Promise<boolean>;

	/**
	 * Take ownership of an issue and move it out of the ready pool, called as a
	 * workspace starts building.
	 */
	claimIssue?(issueKey: string): Promise<boolean>;

	/** Every state an issue can be put in, offered when closing a workspace. */
	listStates?(): Promise<TrackerState[]>;

	setIssueState?(issueKey: string, stateId: string): Promise<boolean>;
}

export interface TrackerState {
	/** Value the tracker writes, e.g. beads `in_progress`. */
	id: string;
	/** Matches `TrackerIssue.state.name` for an issue in this state. */
	name: string;
	/** Terminal: the work counts as finished. */
	done: boolean;
}

/**
 * VCS host provider interface (GitHub, GitLab, etc.)
 */
export interface VcsHostProvider {
	readonly name: string;

	/** Check if an issue has a PR/MR with actual file changes */
	checkIssueHasPRWithCommits(issueKey: string): Promise<PRInfo>;

	/** Find a PR/MR to open without downloading its diff. */
	getPRLink(issueKey: string): Promise<PRLink | null>;

	/** Build the web URL for a PR/MR */
	buildPRUrl(prNumber: number): Promise<string>;

	/**
	 * The repo's home page, or null when the launch folder is not a repo on
	 * this host. Rejects when the lookup fails. Asked for on a key press, so
	 * it does not wait out a polling backoff.
	 */
	getRepoWebUrl(): Promise<string | null>;

	/**
	 * Fetch the rail-status snapshot for an issue's branch:
	 * pipeline state + unresolved PR/MR comment count. Implementations
	 * should be resilient to "no PR", "no checks", or transient CLI
	 * failures and return `{pipeline: null, unresolvedCommentCount: 0}`
	 * in those cases.
	 */
	getRailStatus(issueKey: string): Promise<RailStatus>;

	/**
	 * Fetch rail-status for multiple issues in a single API call.
	 * Returns a Map from issue key → RailStatus. Keys with no open PR
	 * map to `{pipeline: null, unresolvedCommentCount: 0}`. On total
	 * failure (e.g. rate-limited), returns an empty Map so callers
	 * can preserve existing state.
	 */
	getBulkRailStatus(
		issueKeys: string[],
		workspacePaths?: ReadonlyMap<string, string>,
	): Promise<Map<string, RailStatus>>;
}
