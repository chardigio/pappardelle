// Jira issue tracker provider — wraps acli (Atlassian CLI)
import {createLogger} from '../logger.ts';
import {sanitizeSubprocessError} from '../sanitize-error.ts';
import {
	isTimeout,
	runProcess,
	stdoutOf,
	type ProcessOutcome,
} from '../subprocess.ts';
import {pLimit} from './concurrency.ts';
import {StateColorCache} from './state-color-cache.ts';
import {trackerWrite} from './tracker-write.ts';
import type {
	IssueLineage,
	IssueLineageLookup,
	IssueTrackerProvider,
	OnTimeout,
	TrackerIssue,
	TrackerProviderName,
	TrackerWrite,
} from './types.ts';

const log = createLogger('jira-provider');
const CACHE_TTL_MS = 60_000;
export const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;
// Jira Cloud has taken 20-50s to answer acli at times, regardless of the
// fields asked for.
const ACLI_TIMEOUT_MS = 60_000;

// acli defaults to a limited field set that excludes labels. These are the
// fields mapJiraIssue reads; asking `view` for '*all' returns ~100KB per issue.
const ACLI_VIEW_FIELDS = 'summary,status,project,labels';
const ACLI_SEARCH_FIELDS =
	'issuetype,key,assignee,priority,status,summary,labels';
const ACLI_LINEAGE_FIELDS = 'issuetype,parent';

const EPIC_ISSUE_TYPE = 'Epic';

interface CacheEntry {
	issue: TrackerIssue | null;
	timestamp: number;
}

/**
 * Map Jira statusCategory to a hex color.
 * Jira doesn't expose colors like Linear; we derive from statusCategory.
 */
const STATUS_CATEGORY_COLORS: Record<string, string> = {
	'To Do': '#95a2b3', // gray
	'In Progress': '#4b9fea', // blue
	Done: '#4caf50', // green
};

/**
 * Jira's three status categories, keyed by the locale-independent
 * `statusCategory.key` that the REST API returns.
 */
const STATUS_CATEGORY_KEYS: Record<string, string> = {
	new: 'To Do',
	indeterminate: 'In Progress',
	done: 'Done',
};

/**
 * Translate a Jira status category into the Linear workflow-state vocabulary
 * that `TrackerIssue.state.type` carries.
 *
 * Every consumer of `state.type` speaks Linear's words, because Linear was the
 * first provider: `findDoneSpaces` looks for 'completed' or 'canceled'. Before
 * STA-2139 this function slugged the category name instead ('Done' became
 * 'done'), so no Jira issue ever counted as finished. The `K` shortcut and
 * `auto_remove_when_done` were therefore dead on a Jira rig.
 *
 * Jira has no separate canceled category: a "Won't Do" status sits in the Done
 * category, so it maps to 'completed' as well. Both words are terminal for
 * every consumer, so the merge loses nothing.
 */
const STATUS_CATEGORY_STATE_TYPES: Record<string, string> = {
	'To Do': 'unstarted',
	'In Progress': 'started',
	Done: 'completed',
};

/**
 * Resolve the canonical category name for a status.
 *
 * The `key` wins over the `name` because the name is localized: a French Jira
 * reports `{key: 'done', name: 'Terminé'}`. An unrecognized category falls
 * back to 'To Do', the safe answer, because a wrong guess of 'Done' would let
 * `auto_remove_when_done` close a live workspace.
 */
export function resolveStatusCategory(
	statusCategory: Record<string, unknown>,
): string {
	const {key, name} = statusCategory;
	if (typeof key === 'string') {
		const byKey = STATUS_CATEGORY_KEYS[key.toLowerCase()];
		if (byKey) return byKey;
	}

	if (typeof name === 'string' && name in STATUS_CATEGORY_STATE_TYPES) {
		return name;
	}

	return 'To Do';
}

export function mapJiraIssue(raw: Record<string, unknown>): TrackerIssue {
	const fields = (raw['fields'] as Record<string, unknown>) ?? {};
	const status = (fields['status'] as Record<string, unknown>) ?? {};
	const statusCategory =
		(status['statusCategory'] as Record<string, unknown>) ?? {};
	const project = (fields['project'] as Record<string, unknown>) ?? {};
	const categoryName = resolveStatusCategory(statusCategory);

	const rawLabels = fields['labels'];
	const labels = Array.isArray(rawLabels)
		? (rawLabels as unknown[]).filter((l): l is string => typeof l === 'string')
		: undefined;

	return {
		identifier: raw['key'] as string,
		title: (fields['summary'] as string) ?? '',
		state: {
			name: (status['name'] as string) ?? '',
			type: STATUS_CATEGORY_STATE_TYPES[categoryName] ?? 'unstarted',
			color: STATUS_CATEGORY_COLORS[categoryName] ?? '#95a2b3',
		},
		project: project['name']
			? {
					name: project['name'] as string,
					...(typeof project['key'] === 'string' ? {key: project['key']} : {}),
				}
			: null,
		labels,
	};
}

/**
 * Reads the parent from `fields.parent` only. A company-managed project that
 * still links epics through the older "Epic Link" custom field reports none.
 */
export function jiraLineage(raw: Record<string, unknown>): IssueLineage | null {
	const fields = (raw['fields'] as Record<string, unknown>) ?? {};
	const issueType = (fields['issuetype'] as Record<string, unknown>) ?? {};
	const parent = (fields['parent'] as Record<string, unknown>) ?? {};
	const typeName = issueType['name'];
	if (typeof typeName !== 'string') return null;
	const parentKey = parent['key'];
	return {
		kind: typeName === EPIC_ISSUE_TYPE ? 'epic' : 'issue',
		parent: typeof parentKey === 'string' ? parentKey : null,
	};
}

/** acli may exit 1 having written the issue's JSON to stdout. */
function jsonFromFailedExit(
	outcome: ProcessOutcome,
): Record<string, unknown> | null {
	if (
		outcome.kind !== 'exited' ||
		outcome.code === 0 ||
		!outcome.stdout.trim().startsWith('{')
	)
		return null;
	try {
		return JSON.parse(outcome.stdout) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function searchArgs(jql: string): string[] {
	return [
		'jira',
		'workitem',
		'search',
		'--jql',
		jql,
		'--fields',
		ACLI_SEARCH_FIELDS,
		'--json',
	];
}

export type CliExecutor = (
	command: string,
	args: string[],
	options: {timeoutMs: number},
) => Promise<ProcessOutcome>;

export type SleepFn = (ms: number) => Promise<void>;

export class JiraProvider implements IssueTrackerProvider {
	get name(): TrackerProviderName {
		return 'jira';
	}

	private readonly baseUrl: string;
	private readonly issueCache = new Map<string, CacheEntry>();
	private readonly stateColors: StateColorCache;
	private readonly execCli: CliExecutor;
	private readonly sleepFn: SleepFn;
	private acliMissing = false;

	constructor(
		baseUrl: string,
		execCli?: CliExecutor,
		sleepFn?: SleepFn,
		stateColorCache?: StateColorCache,
	) {
		// Strip trailing slash
		this.baseUrl = baseUrl.replace(/\/+$/, '');
		this.execCli = execCli ?? runProcess;
		this.sleepFn = sleepFn ?? Bun.sleep;
		this.stateColors = stateColorCache ?? new StateColorCache();
	}

	// Jira follows moved issues transparently: fetching a moved key (e.g.
	// CHAZ-7) returns the destination issue keyed by its new identifier
	// (e.g. FXAI-54). Pappardelle tracks worktrees by their original key, so
	// alias the resolved issue's identifier back to the key we asked for.
	private aliasToRequestedKey(
		issue: TrackerIssue,
		requestedKey: string,
	): TrackerIssue {
		if (issue.identifier === requestedKey) return issue;
		log.debug(
			`Issue ${requestedKey} has moved to ${issue.identifier}; aliasing back to requested key`,
		);
		return {...issue, identifier: requestedKey};
	}

	/**
	 * Resolves undefined when acli isn't installed, once `missingWarning` is
	 * logged and acli calls are disabled.
	 */
	private async acli(
		args: string[],
		missingWarning: string,
	): Promise<Exclude<ProcessOutcome, {kind: 'not-found'}> | undefined> {
		const outcome = await this.execCli('acli', args, {
			timeoutMs: ACLI_TIMEOUT_MS,
		});
		if (outcome.kind === 'not-found') {
			this.acliMissing = true;
			log.warn(missingWarning);
			return undefined;
		}

		return outcome;
	}

	/**
	 * Undefined when acli isn't installed; any other failure throws a
	 * ProcessError.
	 */
	private async runAcli(
		args: string[],
		missingWarning: string,
	): Promise<string | undefined> {
		const outcome = await this.acli(args, missingWarning);
		return outcome && stdoutOf('acli', args, outcome);
	}

	private cacheFetched(
		raw: Record<string, unknown>,
		issueKey: string,
	): TrackerIssue {
		const issue = this.aliasToRequestedKey(mapJiraIssue(raw), issueKey);
		this.issueCache.set(issueKey, {issue, timestamp: Date.now()});
		this.stateColors.update(issue.state.name, issue.state.color);
		return issue;
	}

	/**
	 * One work item as `acli … view` prints it, or undefined when acli isn't
	 * installed. Throws once the retries are spent, or at the first timeout
	 * when `onTimeout` is `give-up`.
	 */
	private async viewWorkItem(
		issueKey: string,
		fields: string,
		onTimeout: OnTimeout,
		missingWarning: string,
	): Promise<Record<string, unknown> | undefined> {
		const args = [
			'jira',
			'workitem',
			'view',
			issueKey,
			'--fields',
			fields,
			'--json',
		];
		for (let attempt = 1; ; attempt++) {
			try {
				const outcome = await this.acli(args, missingWarning);
				if (!outcome) return undefined;
				return (
					jsonFromFailedExit(outcome) ??
					(JSON.parse(stdoutOf('acli', args, outcome)) as Record<
						string,
						unknown
					>)
				);
			} catch (err) {
				if (attempt === MAX_RETRIES) throw err;
				if (onTimeout === 'give-up' && isTimeout(err)) throw err;
				log.debug(
					`View Jira issue ${issueKey} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
				);
				await this.sleepFn(RETRY_DELAY_MS);
			}
		}
	}

	async getIssue(issueKey: string): Promise<TrackerIssue | null> {
		if (this.acliMissing) {
			return this.issueCache.get(issueKey)?.issue ?? null;
		}

		const cached = this.issueCache.get(issueKey);
		if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
			if (cached.issue) {
				this.stateColors.update(
					cached.issue.state.name,
					cached.issue.state.color,
				);
			}

			return cached.issue;
		}

		try {
			const raw = await this.viewWorkItem(
				issueKey,
				ACLI_VIEW_FIELDS,
				'retry',
				'acli binary not found on PATH — Jira issue fetching disabled. Install acli or check your PATH.',
			);
			if (raw) {
				const issue = this.cacheFetched(raw, issueKey);
				log.debug(`Fetched Jira issue ${issueKey}: ${issue.title}`);
				return issue;
			}
		} catch (err) {
			log.warn(
				`Failed to fetch Jira issue ${issueKey} after ${MAX_RETRIES} attempts`,
				sanitizeSubprocessError(err),
			);
		}

		this.issueCache.set(issueKey, {issue: null, timestamp: Date.now()});
		return null;
	}

	async getIssueLineage(issueKey: string): Promise<IssueLineageLookup> {
		try {
			const raw = await this.viewWorkItem(
				issueKey,
				ACLI_LINEAGE_FIELDS,
				'give-up',
				'acli binary not found on PATH — Jira lineage reading disabled. Install acli or check your PATH.',
			);
			if (!raw) return {kind: 'unavailable'};
			const lineage = jiraLineage(raw);
			if (lineage) return {kind: 'lineage', lineage};
			log.warn(`acli gave no issue type for ${issueKey}`);
		} catch (err) {
			log.warn(
				`Failed to read the lineage of Jira issue ${issueKey}`,
				sanitizeSubprocessError(err),
			);
		}

		return {kind: 'unavailable'};
	}

	async getIssues(
		issueKeys: string[],
	): Promise<Map<string, TrackerIssue | null>> {
		const results = new Map<string, TrackerIssue | null>();
		if (issueKeys.length === 0) return results;
		if (this.acliMissing) return this.cachedIssues(issueKeys);

		// Try batch JQL search first
		const jql = `key in (${issueKeys.join(', ')})`;
		try {
			const output = await this.runAcli(
				searchArgs(jql),
				'acli binary not found on PATH — Jira issue fetching disabled.',
			);
			if (output === undefined) return this.cachedIssues(issueKeys);

			const rawList = JSON.parse(output) as Array<Record<string, unknown>>;
			const requested = new Set(issueKeys);
			const found = new Set<string>();

			for (const raw of rawList) {
				const issue = mapJiraIssue(raw);
				// A batch `key in (...)` search follows moved issues and returns
				// them under their *new* key. Only accept direct matches here;
				// moved issues (whose returned key we never asked for) are
				// resolved per-key below, where each can be aliased back to the
				// requested key unambiguously.
				if (!requested.has(issue.identifier)) continue;
				found.add(issue.identifier);
				results.set(issue.identifier, issue);
				this.issueCache.set(issue.identifier, {
					issue,
					timestamp: Date.now(),
				});
				this.stateColors.update(issue.state.name, issue.state.color);
			}

			// Unmatched keys are either moved (acli resolves the destination via
			// a single `view`) or genuinely missing. Resolve each individually so
			// moves get aliased back to the requested key, and misses cache null.
			const unresolved = issueKeys.filter(key => !found.has(key));
			if (unresolved.length > 0) {
				const tasks = unresolved.map(
					key => async () =>
						this.getIssue(key).then(
							issue => [key, issue] as [string, TrackerIssue | null],
						),
				);
				const fetched = await pLimit(tasks, 3);
				for (const entry of fetched) {
					if (entry) results.set(entry[0], entry[1]);
				}
			}

			return results;
		} catch {
			log.debug('Batch JQL search failed, falling back to individual fetches');
		}

		// Fallback: individual getIssue() calls with concurrency limit
		const tasks = issueKeys.map(
			key => async () =>
				this.getIssue(key).then(
					issue => [key, issue] as [string, TrackerIssue | null],
				),
		);
		const fetched = await pLimit(tasks, 3);
		for (const entry of fetched) {
			if (entry) results.set(entry[0], entry[1]);
		}

		return results;
	}

	getIssueCached(issueKey: string): TrackerIssue | null {
		return this.issueCache.get(issueKey)?.issue ?? null;
	}

	private cachedIssues(issueKeys: string[]): Map<string, TrackerIssue | null> {
		return new Map(issueKeys.map(key => [key, this.getIssueCached(key)]));
	}

	getWorkflowStateColor(stateName: string): string | null {
		return (
			this.stateColors.get(stateName) ??
			STATUS_CATEGORY_COLORS[stateName] ??
			null
		);
	}

	forgetIssue(issueKey: string): void {
		this.issueCache.delete(issueKey);
	}

	clearCache(): void {
		this.issueCache.clear();
	}

	buildIssueUrl(issueKey: string): string {
		return `${this.baseUrl}/browse/${issueKey}`;
	}

	async searchAssignedIssues(
		assignee: string | undefined,
		statuses: string[],
	): Promise<TrackerIssue[]> {
		if (this.acliMissing || statuses.length === 0) {
			return [];
		}

		// Build JQL: optionally filter by assignee, always filter by status
		const assigneeClause = assignee
			? assignee === 'me'
				? 'assignee = currentUser()'
				: `assignee = "${assignee.replace(/"/g, '\\"')}"`
			: undefined;
		const statusList = statuses
			.map(s => `"${s.replace(/"/g, '\\"')}"`)
			.join(', ');
		const filter = assigneeClause
			? `${assigneeClause} AND status IN (${statusList})`
			: `status IN (${statusList})`;
		// acli returns a single page of results by default, so sort newest first to
		// keep the most recent issues on it. The page is reversed below so capped
		// watchlists spawn oldest first.
		const jql = `${filter} ORDER BY created DESC`;
		log.info(`Watchlist query: ${jql}`);

		try {
			const output = await this.runAcli(
				searchArgs(jql),
				'acli binary not found on PATH — Jira issue search disabled.',
			);
			if (output === undefined) return [];

			const rawList = JSON.parse(output) as Array<Record<string, unknown>>;
			const results: TrackerIssue[] = [];

			for (const raw of [...rawList].reverse()) {
				try {
					const issue = mapJiraIssue(raw);
					results.push(issue);
					this.issueCache.set(issue.identifier, {
						issue,
						timestamp: Date.now(),
					});
					this.stateColors.update(issue.state.name, issue.state.color);
				} catch {
					// Skip malformed issues, preserve valid ones
				}
			}

			if (results.length > 0) {
				log.info(
					`Watchlist results: ${results.map(i => `${i.identifier} (${i.state.name})`).join(', ')}`,
				);
			} else {
				log.info('Watchlist results: none');
			}

			return results;
		} catch (err) {
			log.warn('Failed to search Jira issues', sanitizeSubprocessError(err));
			return [];
		}
	}

	async setIssueParent(
		issueKey: string,
		parentKey: string,
	): Promise<TrackerWrite> {
		return {
			kind: 'unsupported',
			how: `acli can't set a work item's parent: set ${issueKey}'s parent to ${parentKey} in Jira, then run this again`,
		};
	}

	async makeIssueEpic(issueKey: string): Promise<TrackerWrite> {
		return trackerWrite(
			async () =>
				this.runAcli(
					[
						'jira',
						'workitem',
						'edit',
						'--key',
						issueKey,
						'--type',
						'Epic',
						'--yes',
					],
					'acli binary not found on PATH — Jira issue types cannot be changed.',
				),
			'acli',
		);
	}

	async createComment(issueKey: string, body: string): Promise<boolean> {
		if (this.acliMissing) {
			return false;
		}

		let lastError: unknown;
		for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
			try {
				const posted = await this.runAcli(
					[
						'jira',
						'workitem',
						'comment',
						'create',
						'--key',
						issueKey,
						'--body',
						body,
					],
					'acli binary not found on PATH — Jira comment posting disabled.',
				);
				return posted !== undefined;
			} catch (err) {
				lastError = err;
				if (attempt < MAX_RETRIES) {
					log.debug(
						`Post comment on Jira ${issueKey} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
					);
					await this.sleepFn(RETRY_DELAY_MS);
				}
			}
		}

		log.warn(
			`Failed to post comment on Jira ${issueKey} after ${MAX_RETRIES} attempts`,
			sanitizeSubprocessError(lastError),
		);
		return false;
	}
}
