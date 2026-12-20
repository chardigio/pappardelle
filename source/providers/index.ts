import {BeadsProvider} from './beads-provider.ts';
import {GitHubProvider} from './github-provider.ts';
import {GitLabProvider} from './gitlab-provider.ts';
import {JiraProvider} from './jira-provider.ts';
import {createDefaultLinearGraphQLClient} from './linear-graphql.ts';
import {LinearProvider} from './linear-provider.ts';
import {createLogger} from '../logger.ts';
import type {PrLinkStampDao} from '../pr-link-stamp.ts';
import type {SpaceStateDao} from '../space-state.ts';
import {StateColorCache, type StateColorDao} from './state-color-cache.ts';
import type {
	IssueTrackerProvider,
	TrackerIssue,
	TrackerProviderName,
	VcsHostProvider,
	VcsProviderName,
} from './types.ts';
import type {RepositoryDiscovery} from './workspace-repositories.ts';

const log = createLogger('providers');

export type {
	TrackerIssue,
	PRInfo,
	PRLink,
	PipelineStatus,
	RailStatus,
	IssueTrackerProvider,
	TrackerProviderName,
	VcsHostProvider,
	VcsProviderName,
} from './types.ts';

export interface IssueTrackerConfig {
	provider: TrackerProviderName;
	base_url?: string; // Required for Jira
}

export interface VcsHostConfig {
	provider: VcsProviderName;
	host?: string; // For self-hosted GitLab
}

/** What the providers keep between runs, and how the VCS host finds a workspace's repositories. */
export type ProviderStores = {
	/** Workflow state colors; without it a tracker remembers them only while the process lives. */
	stateColors?: StateColorDao;
	/** When `pappardelle link-pr` last linked a PR, which ends GitHub's failure backoff early. */
	prLinkStamp?: PrLinkStampDao;
	/** What makes the rail follow a branch recorded by link-pr. */
	workspaceDiscovery?: RepositoryDiscovery;
	/** The main checkout, where beads runs `bd`. */
	mainRoot?: string;
};

export type Providers = {
	tracker: IssueTrackerProvider;
	vcs: VcsHostProvider;
};

/** The issue tracker and VCS host the settings name: Linear and GitHub when they name none. */
export function createProviders(
	settings: {issue_tracker?: IssueTrackerConfig; vcs_host?: VcsHostConfig},
	stores: ProviderStores = {},
): Providers {
	return {
		tracker: newIssueTracker(settings.issue_tracker, stores),
		vcs: newVcsHost(settings.vcs_host, stores),
	};
}

/**
 * Keep the titles of issues just read from the tracker, by space key. Only
 * titles that changed are written, since the rail reads every space's issue
 * on each refresh. A failed read (null) leaves the stored title alone.
 */
export async function recordIssueTitles(
	dao: SpaceStateDao,
	issues: Iterable<[key: string, issue: TrackerIssue | null]>,
): Promise<void> {
	const changed = [...issues].flatMap(([key, issue]) => {
		if (!issue) return [];
		// A record that cannot be read is not overwritten: the write would
		// replace it with the title alone and lose the space's profile and PR links.
		const stored = dao.lookup(key);
		if (stored.kind === 'unreadable') return [];
		if (stored.kind === 'state' && stored.state.issueTitle === issue.title)
			return [];
		return [{key, patch: {issueTitle: issue.title}}];
	});
	if (changed.length === 0) return;
	try {
		await dao.writeMany(changed);
	} catch (error) {
		log.warn(
			'Could not store issue titles',
			error instanceof Error ? error : undefined,
		);
	}
}

// The provider comes from YAML, so a value outside the type reaches here when
// the config was not validated first.
function newIssueTracker(
	config: IssueTrackerConfig | undefined,
	{stateColors, mainRoot}: ProviderStores,
): IssueTrackerProvider {
	const provider = config?.provider ?? 'linear';
	switch (provider) {
		case 'linear': {
			return new LinearProvider(
				undefined,
				undefined,
				new StateColorCache(stateColors),
				createDefaultLinearGraphQLClient(),
			);
		}

		case 'jira': {
			if (!config?.base_url) {
				throw new Error(
					'issue_tracker.base_url is required when provider is "jira"',
				);
			}

			return new JiraProvider(
				config.base_url,
				undefined,
				undefined,
				new StateColorCache(stateColors),
			);
		}

		case 'beads': {
			return new BeadsProvider({
				stateColorCache: new StateColorCache(stateColors),
				...(mainRoot === undefined ? {} : {resolveCwd: () => mainRoot}),
			});
		}
	}

	throw new Error(`Unknown issue tracker provider: "${provider as string}"`);
}

// From YAML too, like the issue tracker's provider.
function newVcsHost(
	config: VcsHostConfig | undefined,
	stores: ProviderStores,
): VcsHostProvider {
	const {workspaceDiscovery, prLinkStamp} = stores;
	const provider = config?.provider ?? 'github';
	switch (provider) {
		case 'github': {
			const stamp = prLinkStamp;
			return new GitHubProvider(
				undefined,
				undefined,
				workspaceDiscovery,
				stamp ? {linkedAt: () => stamp.read()} : {},
			);
		}

		case 'gitlab': {
			return new GitLabProvider(
				config?.host,
				undefined,
				undefined,
				workspaceDiscovery,
			);
		}
	}

	throw new Error(`Unknown VCS host provider: "${provider as string}"`);
}
