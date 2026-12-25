// Linear issue tracker provider — wraps linctl CLI
import {createLogger} from '../logger.ts';
import {sanitizeSubprocessError} from '../sanitize-error.ts';
import {
	isTimeout,
	runTiedProcess,
	stdoutOf,
	type ProcessOutcome,
} from '../subprocess.ts';
import {issueRead} from './issue-read.ts';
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

const log = createLogger('linear-provider');
const CACHE_TTL_MS = 60_000; // 60 seconds

/**
 * Parse a raw linctl JSON object into a TrackerIssue, extracting label names
 * from the `labels.nodes[].name` structure and preserving the canonical `url`
 * field returned by Linear so buildIssueUrl resolves to the right workspace
 * slug rather than a hardcoded one.
 */
function parseLinearIssue(raw: Record<string, unknown>): TrackerIssue {
	const issue = raw as unknown as TrackerIssue;
	// Extract label names from Linear's labels.nodes structure
	const labelsObj = raw['labels'] as
		| {nodes?: Array<{name?: string}>}
		| undefined;
	if (labelsObj?.nodes && Array.isArray(labelsObj.nodes)) {
		issue.labels = labelsObj.nodes
			.map(n => n.name)
			.filter((name): name is string => typeof name === 'string');
	} else {
		issue.labels = undefined;
	}

	const rawUrl = raw['url'];
	if (typeof rawUrl === 'string' && rawUrl.length > 0) {
		issue.url = rawUrl;
	} else {
		issue.url = undefined;
	}

	if (typeof raw['createdAt'] !== 'string') {
		issue.createdAt = undefined;
	}

	return issue;
}

/**
 * Linear has no epic type: an issue with sub-issues is the epic. JSON with no
 * `children` list can't say either way, so it has no answer.
 */
export function linearLineage(
	raw: Record<string, unknown>,
): IssueLineage | null {
	const children = (raw['children'] as {nodes?: unknown} | null | undefined)
		?.nodes;
	if (!Array.isArray(children)) return null;
	const parent = (raw['parent'] as {identifier?: unknown} | null | undefined)
		?.identifier;
	return {
		kind: children.length > 0 ? 'epic' : 'issue',
		parent: typeof parent === 'string' ? parent : null,
	};
}

export const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;

export type CliExecutor = (
	command: string,
	args: string[],
	options: {timeoutMs: number},
) => Promise<ProcessOutcome>;

export type SleepFn = (ms: number) => Promise<void>;

/**
 * Bulk-fetch issue tracker data through Linear's GraphQL API in a single
 * HTTP request. Returns a Map keyed by the requested issue identifier;
 * keys may be absent (no entry) or map to `null` when the API returned no
 * data for that key (deleted, no permission, etc.) — in either case the
 * caller fills the gap from the per-issue CLI path.
 *
 * Returning `null` from the client itself signals a total failure (network
 * error, auth missing, malformed response). The caller then falls back to
 * CLI for every requested key.
 */
export type LinearGraphQLClient = (
	issueKeys: readonly string[],
) => Promise<Map<string, TrackerIssue | null> | null>;

interface CacheEntry {
	issue: TrackerIssue | null;
	timestamp: number;
}

export class LinearProvider implements IssueTrackerProvider {
	get name(): TrackerProviderName {
		return 'linear';
	}

	private readonly issueCache = new Map<string, CacheEntry>();
	private readonly stateColors: StateColorCache;
	private readonly execCli: CliExecutor;
	private readonly sleepFn: SleepFn;
	private readonly graphql: LinearGraphQLClient | undefined;
	private linctlMissing = false;

	constructor(
		execCli?: CliExecutor,
		sleepFn?: SleepFn,
		stateColorCache?: StateColorCache,
		graphql?: LinearGraphQLClient,
	) {
		this.execCli = execCli ?? runTiedProcess;
		this.sleepFn = sleepFn ?? Bun.sleep;
		this.stateColors = stateColorCache ?? new StateColorCache();
		this.graphql = graphql;
	}

	/**
	 * Undefined when linctl isn't installed, once `missingWarning` is logged
	 * and linctl calls are disabled. Any other failure throws a ProcessError.
	 */
	private async runLinctl(
		args: string[],
		timeoutMs: number,
		missingWarning: string,
	): Promise<string | undefined> {
		const outcome = await this.execCli('linctl', args, {timeoutMs});
		if (outcome.kind === 'not-found') {
			this.linctlMissing = true;
			log.warn(missingWarning);
			return undefined;
		}

		return stdoutOf('linctl', args, outcome);
	}

	/**
	 * One issue as `linctl issue get` prints it, or undefined when linctl
	 * isn't installed. Throws once the retries are spent, or at the first
	 * timeout when `onTimeout` is `give-up`.
	 */
	private async readIssue(
		issueKey: string,
		onTimeout: OnTimeout,
		missingWarning: string,
	): Promise<Record<string, unknown> | undefined> {
		const {args, timeoutMs} = issueRead.linear(issueKey);
		for (let attempt = 1; ; attempt++) {
			try {
				const output = await this.runLinctl(args, timeoutMs, missingWarning);
				return output === undefined
					? undefined
					: (JSON.parse(output) as Record<string, unknown>);
			} catch (err) {
				if (attempt === MAX_RETRIES) throw err;
				if (onTimeout === 'give-up' && isTimeout(err)) throw err;
				log.debug(
					`linctl issue get ${issueKey} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
				);
				await this.sleepFn(RETRY_DELAY_MS);
			}
		}
	}

	async getIssue(issueKey: string): Promise<TrackerIssue | null> {
		if (this.linctlMissing) {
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
			const raw = await this.readIssue(
				issueKey,
				'retry',
				'linctl binary not found on PATH — Linear issue fetching disabled. Install linctl or check your PATH.',
			);
			if (raw) {
				const issue = parseLinearIssue(raw);
				this.issueCache.set(issueKey, {issue, timestamp: Date.now()});
				this.stateColors.update(issue.state.name, issue.state.color);
				log.debug(`Fetched issue ${issueKey}: ${issue.title}`);
				return issue;
			}
		} catch (err) {
			log.warn(
				`Failed to fetch issue ${issueKey} after ${MAX_RETRIES} attempts`,
				sanitizeSubprocessError(err),
			);
		}

		this.issueCache.set(issueKey, {issue: null, timestamp: Date.now()});
		return null;
	}

	async getIssueLineage(issueKey: string): Promise<IssueLineageLookup> {
		try {
			const raw = await this.readIssue(
				issueKey,
				'give-up',
				'linctl binary not found on PATH — Linear lineage reading disabled. Install linctl or check your PATH.',
			);
			if (!raw) return {kind: 'unavailable'};
			const lineage = linearLineage(raw);
			if (lineage) return {kind: 'lineage', lineage};
			log.warn(`linctl listed no children for ${issueKey}`);
		} catch (err) {
			log.warn(
				`Failed to read the lineage of issue ${issueKey}`,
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

		// Bulk fetch is GraphQL-only: per-workspace CLI fan-out is intentionally
		// not a fallback. A desk with 30+ active worktrees would otherwise spawn
		// 30+ `linctl issue get` subprocesses on every poll, freezing startup
		// for seconds — we'd rather take the loss on a particular tick than pay
		// that bill. linctlMissing, cache-fresh keys, and "no graphql client"
		// all collapse into the same shape: serve what the cache has, mark the
		// rest null. Singletons that genuinely need an issue still go via
		// `getIssue()` (which is still CLI-backed).
		const now = Date.now();
		const missing: string[] = [];
		for (const key of issueKeys) {
			const cached = this.issueCache.get(key);
			if (cached && now - cached.timestamp < CACHE_TTL_MS) {
				if (cached.issue) {
					this.stateColors.update(
						cached.issue.state.name,
						cached.issue.state.color,
					);
				}

				results.set(key, cached.issue);
			} else {
				missing.push(key);
			}
		}

		if (missing.length === 0) return results;

		if (!this.graphql) {
			for (const key of missing) results.set(key, null);
			return results;
		}

		let bulk: Map<string, TrackerIssue | null> | null = null;
		try {
			bulk = await this.graphql(missing);
		} catch (err) {
			log.warn(
				'Bulk Linear GraphQL fetch threw — leaving missing keys null',
				sanitizeSubprocessError(err),
			);
			bulk = null;
		}

		for (const key of missing) {
			const issue = bulk?.get(key) ?? null;
			if (issue) {
				this.issueCache.set(key, {issue, timestamp: Date.now()});
				this.stateColors.update(issue.state.name, issue.state.color);
			}

			results.set(key, issue);
		}

		return results;
	}

	getIssueCached(issueKey: string): TrackerIssue | null {
		return this.issueCache.get(issueKey)?.issue ?? null;
	}

	getWorkflowStateColor(stateName: string): string | null {
		return this.stateColors.get(stateName);
	}

	forgetIssue(issueKey: string): void {
		this.issueCache.delete(issueKey);
	}

	clearCache(): void {
		this.issueCache.clear();
	}

	buildIssueUrl(issueKey: string): string {
		// Prefer the canonical URL returned by Linear (correct workspace slug
		// and the full issue-title suffix). Falls back to the legacy hardcoded
		// slug only when we have no cached issue yet — current behavior for
		// any code path that builds a URL before the issue has been fetched.
		const cachedUrl = this.issueCache.get(issueKey)?.issue?.url;
		if (cachedUrl) return cachedUrl;
		return `https://linear.app/stardust-labs/issue/${issueKey}`;
	}

	async searchAssignedIssues(
		assignee: string | undefined,
		statuses: string[],
	): Promise<TrackerIssue[]> {
		if (this.linctlMissing || statuses.length === 0) {
			return [];
		}

		const seen = new Set<string>();
		const results: TrackerIssue[] = [];

		// linctl --state only accepts one value, so we make one call per status
		for (const status of statuses) {
			const assigneeArgs = assignee ? ['--assignee', assignee] : [];
			log.info(
				`Watchlist query: linctl issue list${assignee ? ` --assignee ${assignee}` : ''} --state "${status}"`,
			);
			try {
				const output = await this.runLinctl(
					['issue', 'list', ...assigneeArgs, '--state', status, '--json'],
					15_000,
					'linctl binary not found on PATH — Linear issue listing disabled.',
				);
				if (output === undefined) return [];

				const parsed = JSON.parse(output) as unknown;
				const rawList = Array.isArray(parsed)
					? (parsed as Array<Record<string, unknown>>)
					: [];
				const issues = rawList.map(raw => parseLinearIssue(raw));
				for (const issue of issues) {
					if (!seen.has(issue.identifier)) {
						seen.add(issue.identifier);
						results.push(issue);
						// Populate caches
						this.issueCache.set(issue.identifier, {
							issue,
							timestamp: Date.now(),
						});
						this.stateColors.update(issue.state.name, issue.state.color);
					}
				}
			} catch (err) {
				log.warn(
					`Failed to list issues for status "${status}"`,
					sanitizeSubprocessError(err),
				);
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
	}

	async setIssueParent(
		issueKey: string,
		parentKey: string,
	): Promise<TrackerWrite> {
		return trackerWrite(
			async () =>
				this.runLinctl(
					['issue', 'update', issueKey, '--parent', parentKey],
					30_000,
					'linctl binary not found on PATH — Linear issue parents cannot be set.',
				),
			'linctl',
		);
	}

	async makeIssueEpic(issueKey: string): Promise<TrackerWrite> {
		return {
			kind: 'unsupported',
			how: `Linear has no epic type, so ${issueKey}'s issue is unchanged`,
		};
	}

	async createComment(issueKey: string, body: string): Promise<boolean> {
		if (this.linctlMissing) {
			return false;
		}

		let lastError: unknown;
		for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
			try {
				const posted = await this.runLinctl(
					['comment', 'create', issueKey, '--body', body],
					30_000,
					'linctl binary not found on PATH — Linear comment posting disabled.',
				);
				return posted !== undefined;
			} catch (err) {
				lastError = err;
				if (attempt < MAX_RETRIES) {
					log.debug(
						`Post comment on ${issueKey} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
					);
					await this.sleepFn(RETRY_DELAY_MS);
				}
			}
		}

		log.warn(
			`Failed to post comment on ${issueKey} after ${MAX_RETRIES} attempts`,
			sanitizeSubprocessError(lastError),
		);
		return false;
	}
}
