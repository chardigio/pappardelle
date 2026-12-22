import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {mainRootOf, readCheckout} from '../space-target.ts';
import {issueKeyPrefix} from '../issue-utils.ts';
import {createLogger, dismissRecentErrors} from '../logger.ts';
import {sanitizeSubprocessError} from '../sanitize-error.ts';
import {
	ProcessError,
	isTimeout,
	runProcess,
	stdoutOf,
	succeeded,
	type ProcessOutcome,
} from '../subprocess.ts';
import {viewIssue} from '../popup/issue-viewer.ts';
import {unwrapBeadsJson} from './beads-json.ts';
import {pLimit} from './concurrency.ts';
import {StateColorCache} from './state-color-cache.ts';
import {trackerWrite} from './tracker-write.ts';
import type {
	IssueLineage,
	IssueLineageLookup,
	IssueTrackerProvider,
	OnTimeout,
	TrackerIssue,
	TrackerState,
	TrackerProviderName,
	TrackerWrite,
} from './types.ts';

const log = createLogger('beads-provider');
const CACHE_TTL_MS = 60_000;
export const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;
// Long enough that a missing bd isn't spawned on every rail poll.
const BD_MISSING_RETRY_MS = 30_000;
const BD_MISSING_WARNING = `bd binary not found on PATH — beads is unavailable until it is, checked every ${BD_MISSING_RETRY_MS / 1000} s. Install beads or check your PATH.`;

// `bd list`/`bd ready` cap results (50 and 100 respectively) unless told not to.
// The rail and the watchlist both want the complete set.
const NO_LIMIT = ['-n', '0'];

const NON_WORK_TYPES = [
	'--exclude-type',
	'epic,convoy,molecule,event,merge-request',
];

interface CacheEntry {
	issue: TrackerIssue | null;
	timestamp: number;
}

/**
 * Beads status -> color. Beads exposes no per-status color of its own. These
 * are ANSI names rather than hex so they follow the user's terminal theme.
 */
const BEADS_STATUS_COLORS: Record<string, string> = {
	open: 'gray',
	in_progress: 'blue',
	blocked: 'yellow',
	deferred: 'magenta',
	closed: 'green',
	pinned: 'yellowBright',
	hooked: 'magentaBright',
};

const FALLBACK_STATUS_COLOR = 'gray';

/** Best effort — a temp directory that outlives us is harmless, a throw is not. */
async function removeQuietly(dir: string | undefined): Promise<void> {
	if (!dir) return;
	try {
		await rm(dir, {recursive: true, force: true});
	} catch {
		// Nothing useful to do about a temp directory we cannot remove.
	}
}

export function normalizeBeadsStatus(status: string): string {
	return status.trim().toLowerCase().replace(/\s+/g, '_');
}

const READY_STATUSES = new Set(['open']);

export function unreachableReadyStatuses(statuses: string[]): string[] {
	return statuses.filter(s => {
		const normalized = normalizeBeadsStatus(s);
		return normalized !== '' && !READY_STATUSES.has(normalized);
	});
}

/**
 * `auto_remove_when_done` keys off the Linear-flavored state types in
 * `auto-remove.ts` (`completed`/`canceled`), so beads' terminal status has to
 * be reported under that name. Every other status passes through verbatim —
 * beads supports user-defined statuses via its `status.custom` config key and
 * an unknown one must never throw.
 */
export function beadsStateType(status: string): string {
	return status === 'closed' ? 'completed' : status;
}

export function beadsStateName(status: string): string {
	return status
		.split('_')
		.map(word => (word ? word[0]!.toUpperCase() + word.slice(1) : word))
		.join(' ');
}

/**
 * `bd statuses --json` lists built-in and custom statuses with a category;
 * `done` is the category for terminal ones. Custom statuses declared in the
 * old `name,name` config form carry no category.
 */
// bd's agent-workflow statuses: hooked attaches an issue to an agent's hook and
// pinned keeps it open indefinitely. Neither is something to leave behind when
// closing a workspace.
const UNPICKABLE_STATUSES = new Set(['hooked', 'pinned']);

export function parseBeadsStatuses(
	payload: Record<string, unknown> | undefined,
): TrackerState[] {
	const entries = [
		payload?.['built_in_statuses'],
		payload?.['custom_statuses'],
	].flatMap(list => (Array.isArray(list) ? (list as unknown[]) : []));
	const states: TrackerState[] = [];
	for (const entry of entries) {
		if (entry === null || typeof entry !== 'object') continue;
		const {name, category} = entry as {name?: unknown; category?: unknown};
		if (typeof name !== 'string' || !name) continue;
		if (UNPICKABLE_STATUSES.has(name)) continue;
		states.push({
			id: name,
			name: beadsStateName(name),
			done: category === 'done',
		});
	}

	return states;
}

export function beadsIssuePrefix(issueId: string): string {
	const prefix = issueKeyPrefix(issueId);
	return prefix === issueId.split('.')[0] ? '' : prefix;
}

/**
 * `bd --json` is schema'd but not validated by us, so every field is read
 * through here: a row that arrives with a number where a string belongs
 * degrades to the default rather than throwing halfway through a batch and
 * taking the rest of the list with it.
 */
function stringField(raw: Record<string, unknown>, key: string): string {
	const value = raw[key];
	return typeof value === 'string' ? value : '';
}

export function mapBeadsIssue(raw: Record<string, unknown>): TrackerIssue {
	const identifier = stringField(raw, 'id');
	const status = stringField(raw, 'status') || 'open';
	const prefix = beadsIssuePrefix(identifier);

	const rawLabels = raw['labels'];
	const labels = Array.isArray(rawLabels)
		? (rawLabels as unknown[]).filter((l): l is string => typeof l === 'string')
		: undefined;

	return {
		identifier,
		title: stringField(raw, 'title'),
		state: {
			name: beadsStateName(status),
			type: beadsStateType(status),
			color: BEADS_STATUS_COLORS[status] ?? FALLBACK_STATUS_COLOR,
		},
		project: prefix ? {name: prefix, key: prefix} : null,
		labels,
		createdAt: stringField(raw, 'created_at') || undefined,
	};
}

const EPIC_ISSUE_TYPE = 'epic';

// The error `bd show` puts in its JSON on stdout for an ID it has no issue
// for; stderr only has a note for people.
const NO_SUCH_ISSUE = 'no issues found matching the provided IDs';

function bdFoundNoIssue(err: unknown): boolean {
	if (!(err instanceof ProcessError) || err.outcome.kind !== 'exited')
		return false;
	try {
		return unwrapBeadsJson(err.outcome.stdout).some(
			row => row['error'] === NO_SUCH_ISSUE,
		);
	} catch {
		return false;
	}
}

export function beadsLineage(
	raw: Record<string, unknown>,
): IssueLineage | null {
	const issueType = stringField(raw, 'issue_type');
	if (!issueType) return null;
	return {
		kind: issueType === EPIC_ISSUE_TYPE ? 'epic' : 'issue',
		parent: stringField(raw, 'parent') || null,
	};
}

export function buildIssuePopupArgv(
	mainRoot: string,
	issueKey: string,
): string[] {
	return ['bd', '-C', mainRoot, 'show', `--id=${issueKey}`, '--long'];
}

export type CliExecutor = (
	command: string,
	args: string[],
	options: {timeoutMs: number; cwd: string; env: NodeJS.ProcessEnv},
) => Promise<ProcessOutcome>;

export type SleepFn = (ms: number) => Promise<void>;

export type BeadsProviderOptions = {
	execCli?: CliExecutor;
	sleepFn?: SleepFn;
	stateColorCache?: StateColorCache;
	resolveCwd?: () => string;
	now?: () => number;
};

type ShownIssue =
	| {kind: 'row'; row: Record<string, unknown>}
	| {kind: 'no-row'}
	| {kind: 'bd-missing'};

export class BeadsProvider implements IssueTrackerProvider {
	get name(): TrackerProviderName {
		return 'beads';
	}

	private readonly issueCache = new Map<string, CacheEntry>();
	private states: TrackerState[] | undefined;
	private readonly stateColors: StateColorCache;
	private readonly execCli: CliExecutor;
	private readonly sleepFn: SleepFn;
	private readonly resolveCwd: () => string;
	private readonly now: () => number;
	/** When bd was last found missing, during an outage. */
	private bdMissingAt: number | undefined;
	// A registry entry whose bead was deleted fails on every refresh, so only
	// its first failure in a run reaches the rail's error list.
	private readonly failingIssues = new Set<string>();
	private currentUserCache?: Promise<string | undefined>;

	constructor({
		execCli = runProcess,
		sleepFn = Bun.sleep,
		stateColorCache = new StateColorCache(),
		resolveCwd = () => mainRootOf(readCheckout(process.env)),
		now = Date.now,
	}: BeadsProviderOptions = {}) {
		this.execCli = execCli;
		this.sleepFn = sleepFn;
		this.stateColors = stateColorCache;
		this.resolveCwd = resolveCwd;
		this.now = now;
	}

	/**
	 * Every `bd` call runs from the main repo root — not the worktree, which
	 * carries its own checked-out `.beads/` that bd would auto-discover — so
	 * all workspaces read and write the one canonical database. Asks for the
	 * enveloped JSON so the shape stays stable across the 2.0 default flip.
	 * Only stdout is parsed: pre-2.0 releases put a deprecation notice for
	 * bare `--json` on stderr.
	 *
	 * Resolves undefined when bd isn't installed. Any other failure throws a
	 * ProcessError.
	 */
	private async runBd(
		args: string[],
		timeout: number,
	): Promise<string | undefined> {
		const outcome = await this.execCli('bd', args, {
			timeoutMs: timeout,
			cwd: this.resolveCwd(),
			env: {...process.env, BD_JSON_ENVELOPE: '1'},
		});
		if (outcome.kind === 'not-found') {
			if (this.bdMissingAt === undefined) log.warn(BD_MISSING_WARNING);
			this.bdMissingAt = this.now();
			return undefined;
		}

		if (this.bdMissingAt !== undefined) {
			this.bdMissingAt = undefined;
			dismissRecentErrors(entry => entry.message === BD_MISSING_WARNING);
			log.info('bd binary found on PATH again — beads is available');
		}

		return stdoutOf('bd', args, outcome);
	}

	private cachedIssues(issueKeys: string[]): Map<string, TrackerIssue | null> {
		return new Map(issueKeys.map(key => [key, this.getIssueCached(key)]));
	}

	private cache(issue: TrackerIssue, requestedKey?: string): void {
		const entry = {issue, timestamp: this.now()};
		this.issueCache.set(issue.identifier, entry);
		if (requestedKey && requestedKey !== issue.identifier) {
			this.issueCache.set(requestedKey, entry);
		}

		this.stateColors.update(issue.state.name, issue.state.color);
	}

	private bdStillMissing(): boolean {
		return (
			this.bdMissingAt !== undefined &&
			this.now() - this.bdMissingAt < BD_MISSING_RETRY_MS
		);
	}

	/**
	 * What `bd show` gave for one issue. Throws once the retries are spent, or
	 * at the first timeout when `onTimeout` is `give-up`.
	 */
	private async showIssue(
		issueKey: string,
		onTimeout: OnTimeout,
	): Promise<ShownIssue> {
		for (let attempt = 1; ; attempt++) {
			try {
				// `--id=` rather than a positional: an ID whose prefix starts with
				// a dash reaches bd's flag parser as a flag ("unknown shorthand
				// flag: 'e' in -eird-xyz"). Subcommands with no --id take `--`
				// instead; see closeIssue.
				const output = await this.runBd(
					['show', `--id=${issueKey}`, '--json'],
					20_000,
				);
				if (output === undefined) return {kind: 'bd-missing'};
				const rows = unwrapBeadsJson(output);
				const row = rows.find(r => r['id'] === issueKey) ?? rows[0];
				return row ? {kind: 'row', row} : {kind: 'no-row'};
			} catch (err) {
				if (bdFoundNoIssue(err) || attempt === MAX_RETRIES) throw err;
				if (onTimeout === 'give-up' && isTimeout(err)) throw err;
				log.debug(
					`bd show ${issueKey} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
				);
				await this.sleepFn(RETRY_DELAY_MS);
			}
		}
	}

	async getIssue(issueKey: string): Promise<TrackerIssue | null> {
		if (this.bdStillMissing()) return this.getIssueCached(issueKey);

		const cached = this.issueCache.get(issueKey);
		if (cached && this.now() - cached.timestamp < CACHE_TTL_MS) {
			if (cached.issue) {
				this.stateColors.update(
					cached.issue.state.name,
					cached.issue.state.color,
				);
			}

			return cached.issue;
		}

		try {
			const shown = await this.showIssue(issueKey, 'retry');
			if (shown.kind === 'bd-missing') return this.getIssueCached(issueKey);
			if (shown.kind === 'row') {
				const issue = mapBeadsIssue(shown.row);
				this.failingIssues.delete(issueKey);
				this.cache(issue, issueKey);
				log.debug(`Fetched beads issue ${issueKey}: ${issue.title}`);
				return issue;
			}
		} catch (err) {
			const message = `Failed to fetch beads issue ${issueKey} after ${MAX_RETRIES} attempts`;
			const error = sanitizeSubprocessError(err);
			if (this.failingIssues.has(issueKey)) {
				log.info(`${message}: ${error.message}`);
			} else {
				this.failingIssues.add(issueKey);
				log.warn(message, error);
			}
		}

		this.issueCache.set(issueKey, {issue: null, timestamp: this.now()});
		return null;
	}

	async getIssueLineage(issueKey: string): Promise<IssueLineageLookup> {
		if (this.bdStillMissing()) return {kind: 'unavailable'};
		try {
			const shown = await this.showIssue(issueKey, 'give-up');
			if (shown.kind === 'bd-missing') return {kind: 'unavailable'};
			const lineage = shown.kind === 'row' ? beadsLineage(shown.row) : null;
			if (lineage) return {kind: 'lineage', lineage};
			log.warn(`bd show gave no issue type for ${issueKey}`);
		} catch (err) {
			if (bdFoundNoIssue(err)) return {kind: 'not-found'};
			log.warn(
				`Failed to read the lineage of beads issue ${issueKey}`,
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
		if (this.bdStillMissing()) return this.cachedIssues(issueKeys);

		try {
			const output = await this.runBd(
				['list', `--id=${issueKeys.join(',')}`, '--json', ...NO_LIMIT],
				30_000,
			);
			if (output === undefined) return this.cachedIssues(issueKeys);

			const found = new Set<string>();

			for (const row of unwrapBeadsJson(output)) {
				const issue = mapBeadsIssue(row);
				if (!issue.identifier) continue;
				found.add(issue.identifier);
				results.set(issue.identifier, issue);
				this.cache(issue);
			}

			const unresolved = issueKeys.filter(key => !found.has(key));
			if (unresolved.length > 0) {
				const fetched = await pLimit(
					unresolved.map(
						key => async () =>
							this.getIssue(key).then(
								issue => [key, issue] as [string, TrackerIssue | null],
							),
					),
					3,
				);
				for (const entry of fetched) {
					if (entry) results.set(entry[0], entry[1]);
				}
			}

			return results;
		} catch {
			log.debug('Batch bd list failed, falling back to individual fetches');
		}

		const fetched = await pLimit(
			issueKeys.map(
				key => async () =>
					this.getIssue(key).then(
						issue => [key, issue] as [string, TrackerIssue | null],
					),
			),
			3,
		);
		for (const entry of fetched) {
			if (entry) results.set(entry[0], entry[1]);
		}

		return results;
	}

	getIssueCached(issueKey: string): TrackerIssue | null {
		return this.issueCache.get(issueKey)?.issue ?? null;
	}

	getWorkflowStateColor(stateName: string): string | null {
		return (
			this.stateColors.get(stateName) ??
			BEADS_STATUS_COLORS[stateName.toLowerCase().replace(/\s+/g, '_')] ??
			null
		);
	}

	clearCache(): void {
		this.issueCache.clear();
	}

	/**
	 * Beads issues are local — there is nothing to open in a browser. The rail's
	 * `o` key goes through `openIssue()` instead; this stays empty so any caller
	 * that still reaches for a URL degrades to "no link" rather than launching a
	 * browser at a bogus address.
	 */
	buildIssueUrl(): string {
		return '';
	}

	openIssue(issueKey: string): void {
		viewIssue(buildIssuePopupArgv(this.resolveCwd(), issueKey), issueKey);
	}

	async searchAssignedIssues(
		assignee: string | undefined,
		statuses: string[],
	): Promise<TrackerIssue[]> {
		if (this.bdStillMissing()) return [];

		const args = ['ready', '--json', ...NO_LIMIT, ...NON_WORK_TYPES];
		const who = assignee === 'me' ? await this.currentUser() : assignee;
		if (who) args.push('--assignee', who);

		const wanted = new Set(statuses.map(s => normalizeBeadsStatus(s)));
		log.info(
			`Watchlist query: bd ready${who ? ` --assignee ${who}` : ''}${
				wanted.size > 0 ? ` (statuses: ${statuses.join(', ')})` : ''
			}`,
		);

		const unreachable = unreachableReadyStatuses(statuses);
		if (unreachable.length > 0) {
			log.warn(
				`issue_watchlist.statuses includes ${unreachable.join(', ')}, which \`bd ready\` never returns — it excludes in_progress, blocked, deferred and hooked issues. Those statuses will match nothing.`,
			);
		}

		try {
			const output = await this.runBd(args, 30_000);
			if (output === undefined) return [];

			const results: TrackerIssue[] = [];

			for (const row of unwrapBeadsJson(output)) {
				const issue = mapBeadsIssue(row);
				if (!issue.identifier) continue;
				if (
					wanted.size > 0 &&
					!wanted.has(normalizeBeadsStatus(issue.state.type)) &&
					!wanted.has(normalizeBeadsStatus(issue.state.name))
				) {
					continue;
				}

				results.push(issue);
				this.cache(issue);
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
			log.warn('Failed to search beads issues', sanitizeSubprocessError(err));
			return [];
		}
	}

	async listReadyIssues(): Promise<TrackerIssue[]> {
		if (this.bdStillMissing()) return [];

		try {
			const output = await this.runBd(['ready', '--json', ...NO_LIMIT], 10_000);
			if (output === undefined) return [];

			const results: TrackerIssue[] = [];

			for (const row of unwrapBeadsJson(output)) {
				const issue = mapBeadsIssue(row);
				if (!issue.identifier) continue;
				results.push(issue);
				this.cache(issue);
			}

			return results;
		} catch (err) {
			log.warn(
				'Failed to list ready beads issues',
				sanitizeSubprocessError(err),
			);
			return [];
		}
	}

	async closeIssue(issueKey: string): Promise<boolean> {
		if (this.bdStillMissing()) return false;

		try {
			// `close`, `update` and `comments add` take the ID positionally and
			// offer no --id escape, so `--` is what stops a dash-led prefix from
			// being parsed as a flag. Same hazard getIssue guards with `--id=`.
			const closed = await this.runBd(['close', '--', issueKey], 30_000);
			if (closed === undefined) return false;
			this.issueCache.delete(issueKey);
			return true;
		} catch (err) {
			log.warn(
				`Failed to close beads ${issueKey}`,
				sanitizeSubprocessError(err),
			);
			return false;
		}
	}

	async claimIssue(issueKey: string): Promise<boolean> {
		if (this.bdStillMissing()) return false;

		try {
			const claimed = await this.runBd(
				['update', '--claim', '--', issueKey],
				30_000,
			);
			if (claimed === undefined) return false;
			this.issueCache.delete(issueKey);
			return true;
		} catch (err) {
			log.warn(
				`Failed to claim beads ${issueKey}`,
				sanitizeSubprocessError(err),
			);
			return false;
		}
	}

	async listStates(): Promise<TrackerState[]> {
		if (this.states) return this.states;
		if (this.bdStillMissing()) return [];

		try {
			const output = await this.runBd(['statuses', '--json'], 10_000);
			if (output === undefined) return [];
			const [payload] = unwrapBeadsJson(output);
			const states = parseBeadsStatuses(payload);
			// Statuses only change through `bd config`, so one read per session.
			if (states.length > 0) this.states = states;
			return states;
		} catch (err) {
			log.warn('Failed to list beads statuses', sanitizeSubprocessError(err));
			return [];
		}
	}

	async setIssueState(issueKey: string, stateId: string): Promise<boolean> {
		// `bd update --status=closed` skips what `bd close` enforces, such as
		// refusing while a blocker is still open.
		if (stateId === 'closed') return this.closeIssue(issueKey);
		if (this.bdStillMissing()) return false;

		try {
			const updated = await this.runBd(
				['update', `--status=${stateId}`, '--', issueKey],
				30_000,
			);
			if (updated === undefined) return false;
			this.issueCache.delete(issueKey);
			return true;
		} catch (err) {
			log.warn(
				`Failed to set beads ${issueKey} to ${stateId}`,
				sanitizeSubprocessError(err),
			);
			return false;
		}
	}

	async setIssueParent(
		issueKey: string,
		parentKey: string,
	): Promise<TrackerWrite> {
		return this.update(issueKey, `--parent=${parentKey}`);
	}

	async makeIssueEpic(issueKey: string): Promise<TrackerWrite> {
		return this.update(issueKey, '--type=epic');
	}

	private async update(issueKey: string, flag: string): Promise<TrackerWrite> {
		const written = await trackerWrite(
			async () => this.runBd(['update', flag, '--', issueKey], 30_000),
			'bd',
		);
		if (written.kind === 'written') this.issueCache.delete(issueKey);
		return written;
	}

	async createComment(issueKey: string, body: string): Promise<boolean> {
		if (this.bdStillMissing()) return false;

		// Via a file rather than an argv entry: comment bodies are whole Q&A
		// transcripts, well past a comfortable argument length.
		// Staged inside a private 0700 directory rather than at a name derived
		// from pid and clock: `os.tmpdir()` is shared and world-writable on
		// Linux, where a predictable path lets another user pre-plant a symlink
		// that the write would follow.
		let bodyDir: string | undefined;
		let bodyPath: string | undefined;
		try {
			bodyDir = await mkdtemp(path.join(os.tmpdir(), 'pappardelle-beads-'));
			bodyPath = path.join(bodyDir, 'comment.md');
			await writeFile(bodyPath, body, {mode: 0o600});
		} catch (err) {
			log.warn(
				'Failed to stage beads comment body',
				sanitizeSubprocessError(err),
			);
			// mkdtemp can succeed and the write still fail (ENOSPC, a restrictive
			// umask). The finally below belongs to the *next* try, so without this
			// the private directory is orphaned on every failed AskUserQuestion.
			await removeQuietly(bodyDir);
			return false;
		}

		try {
			let lastError: unknown;
			for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
				try {
					const posted = await this.runBd(
						['comments', 'add', '-f', bodyPath, '--', issueKey],
						30_000,
					);
					return posted !== undefined;
				} catch (err) {
					lastError = err;
					if (attempt < MAX_RETRIES) {
						log.debug(
							`Post comment on beads ${issueKey} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
						);
						await this.sleepFn(RETRY_DELAY_MS);
					}
				}
			}

			log.warn(
				`Failed to post comment on beads ${issueKey} after ${MAX_RETRIES} attempts`,
				sanitizeSubprocessError(lastError),
			);
			return false;
		} finally {
			await removeQuietly(bodyDir);
		}
	}

	private async currentUser(): Promise<string | undefined> {
		this.currentUserCache ??= this.resolveCurrentUser();
		return this.currentUserCache;
	}

	private async resolveCurrentUser(): Promise<string | undefined> {
		const fromEnv = process.env['BEADS_ACTOR']?.trim();
		if (fromEnv) return fromEnv;

		const gitName = await this.execCli('git', ['config', 'user.name'], {
			timeoutMs: 5000,
			cwd: this.resolveCwd(),
			env: process.env,
		});
		const name = succeeded(gitName) ? gitName.stdout.trim() : '';
		if (name) return name;

		return process.env['USER'] ?? process.env['LOGNAME'] ?? undefined;
	}
}
