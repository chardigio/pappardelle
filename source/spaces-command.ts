// `pappardelle spaces`: every open space with its agent status, cached rail
// state and recap, issue title, PR link and branch summary. The JSON keeps
// the shape of the sous-chef's old gather-spaces.sh, which the board reads,
// and adds title, prUrl and git.

import {readdir} from 'node:fs/promises';
import {
	listPartnerAgents,
	partnerTranscript,
	type AutomationEntry,
	type PartnerEntry,
} from './partner-agents.ts';
import {agentRuns} from './agent-state.ts';
import {readRecentTurns} from './read-command.ts';
import path from 'node:path';
import {pathExists} from './path-exists.ts';
import {
	statusInfo,
	type ClaudeStatus,
	type ClaudeStatusDao,
	type StoredClaudeStatus,
} from './claude-status.ts';
import {resolveAgentProfileName, type PappardelleConfig} from './config.ts';
import type {AgentFacts, TerminalRuntime, TmuxDetails} from './backend-port.ts';
import type {IssueMetaDao} from './issue-meta.ts';
import type {ProgramStatusInfo} from './program-status.ts';
import {baseBranchOf, type SpaceParentDao} from './space-parents.ts';
import {readStations} from './space-parents-sqlite.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import {
	findSpaceTranscript,
	resolveSpaceAgentKind,
	type SpaceStateDao,
} from './space-state.ts';
import type {AgentSessionsDao} from './agent-sessions.ts';
import type {SpaceIdentity, SpaceIdentityDao} from './space-identity.ts';
import {readFileRecord} from './file-record.ts';
import {readJsonFile} from './json-file.ts';
import {parentOf} from './station.ts';
import type {IssueReads} from './tracker.ts';
import {readProcess} from './subprocess.ts';
import {mergeProgramStatus} from './workspace-status.ts';
import type {AutomationConfig} from './partner-automations.ts';
import {runningAutomations} from './automation-groups.ts';
import {
	automationKey,
	parseFailure,
	parseLastRun,
} from './automation-runner.ts';
import {
	automationFailuresPath,
	automationGroupsPath,
	automationLastRunsPath,
} from './tui-marker.ts';

export interface GitSummary {
	base: string;
	ahead: number;
	filesChanged: number;
	insertions: number;
	deletions: number;
	/** New files git doesn't track yet; the line counts leave them out. */
	untracked: number;
}

export type SpaceEntry = {
	name: string;
	status: string;
	currentTool?: string | null;
	lastUpdate?: number | null;
	minutesAgo?: number;
	sessionId?: string | null;
	meta?: unknown;
	pipeline?: unknown;
	unresolvedCommentCount?: unknown;
	prNumber?: unknown;
	recap?: unknown;
	spaceStateUpdatedAt?: unknown;
	pid?: unknown;
	worktreePath?: unknown;
	conversationLog?: string;
	logModified?: number;
	logMinutesAgo?: number;
	tmuxSession: string | null;
	/** The space it was opened under, while that space is open. */
	parent: string | null;
	title: string | null;
	prUrl: string | null;
	git: GitSummary | null;
};

export type SpacesReport =
	| {
			totalSpaces: number;
			spaces: SpaceEntry[];
			/** The configured partner agents, in config order. Absent when there are none. */
			partners?: PartnerEntry[];
			timestamp: number;
			/**
			 * Why the terminal runtime could not be asked which agents run; each
			 * status is then the hook's last record. Absent when it answered.
			 */
			runtimeUnavailable?: string;
	  }
	| {error: string; spaces: []};

export interface SpacesDeps {
	repoName: string;
	registry: Pick<SpaceRegistryDao, 'openSpaces' | 'protectedSpaces' | 'phase'>;
	spaceParents: Pick<SpaceParentDao, 'list'>;
	spaceIdentities: Pick<SpaceIdentityDao, 'get'>;
	claudeStatus: Pick<ClaudeStatusDao, 'readableKey' | 'readState'>;
	runtime: Pick<TerminalRuntime, 'agents'>;
	tmuxDetails: TmuxDetails | null;
	spaceState: Pick<SpaceStateDao, 'read'>;
	issueMeta: Pick<IssueMetaDao, 'read'>;
	agentSessions?: Pick<AgentSessionsDao, 'read'>;
	config?: PappardelleConfig | null;
	home: string;
	/** Claude's projects folder, where a partner's transcript is read. */
	claudeProjectsDir?: string;
	now?: number;
	fetchTitles: (keys: string[]) => Promise<Map<string, string | null>>;
	/** `base` is the branch to compare against, in place of the default branch. */
	gitSummary: (
		worktreePath: string,
		base?: string,
	) => Promise<GitSummary | null>;
	titleTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundTenth(value: number): number {
	return Math.round(value * 10) / 10;
}

/**
 * Claude Code's newest session file in each space's stored worktree, by
 * space. A session in a subdirectory counts for the space whose worktree is
 * its nearest ancestor.
 */
async function sessionsBySpace(
	home: string,
	worktrees: ReadonlyMap<string, string>,
): Promise<Map<string, Record<string, unknown>>> {
	const map = new Map<string, Record<string, unknown>>();
	const dir = path.join(home, '.claude', 'sessions');
	let files: string[];
	try {
		const entries = await readdir(dir);
		files = entries.filter(file => file.endsWith('.json'));
	} catch {
		return map;
	}

	const sessions = await Promise.all(
		files.map(async file => readJsonFile(path.join(dir, file))),
	);
	for (const session of sessions) {
		if (!isRecord(session) || typeof session['cwd'] !== 'string') continue;
		const key = spaceHolding(session['cwd'], worktrees);
		if (!key) continue;
		const existing = map.get(key);
		const started = String(session['startedAt'] ?? '');
		if (!existing || started > String(existing['startedAt'] ?? ''))
			map.set(key, session);
	}

	return map;
}

function spaceHolding(
	cwd: string,
	worktrees: ReadonlyMap<string, string>,
): string | undefined {
	let found: {key: string; depth: number} | undefined;
	for (const [key, worktree] of worktrees) {
		if (cwd !== worktree && !cwd.startsWith(worktree + '/')) continue;
		if (!found || worktree.length > found.depth)
			found = {key, depth: worktree.length};
	}

	return found?.key;
}

function oscStatusLabel(info: ProgramStatusInfo): ClaudeStatus {
	switch (info.status) {
		case 'blocked': {
			return 'waiting_for_approval';
		}

		case 'done':
		case 'idle': {
			return 'waiting_for_input';
		}

		case 'working': {
			return info.tool ? 'running_tool' : 'processing';
		}

		case 'error':
		case 'unknown': {
			return info.status;
		}
	}
}

function spaceStatusFields(
	stored: StoredClaudeStatus,
	facts: AgentFacts | null,
): Pick<SpaceEntry, 'status' | 'currentTool' | 'lastUpdate' | 'sessionId'> {
	const hook = stored.kind === 'state' ? stored.state : null;
	if (facts?.reported?.authoritative) {
		const {reported} = facts;
		const merged = mergeProgramStatus(
			hook ? statusInfo(hook) : null,
			reported,
		)!;
		const status: ClaudeStatus =
			reported.exited || facts.exited
				? 'ended'
				: hook?.status === 'ended' || hook?.status === 'compacting'
					? hook.status
					: oscStatusLabel(merged);
		return {
			status,
			currentTool: status === 'ended' ? null : (merged.tool ?? null),
			lastUpdate: hook
				? Math.max(reported.updatedAt, hook.lastUpdate)
				: reported.updatedAt,
			...(hook ? {sessionId: hook.sessionId} : {}),
		};
	}

	if (hook) {
		return {
			status: hook.status,
			currentTool: hook.currentTool ?? null,
			lastUpdate: hook.lastUpdate,
			sessionId: hook.sessionId,
		};
	}

	return {status: 'no_status'};
}

async function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	fallback: T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.catch(() => fallback),
			new Promise<T>(resolve => {
				timer = setTimeout(() => {
					resolve(fallback);
				}, ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** What the automations child records about a repo's automations, by `automationKey`. */
type AutomationRecords = {
	lastRuns: ReadonlyMap<string, number>;
	failures: ReadonlyMap<string, string>;
	running: ReadonlySet<string>;
};

async function readAutomationRecords(
	home: string,
	repoName: string,
): Promise<AutomationRecords> {
	const root = path.join(home, '.pappardelle', 'repos');
	const [lastRuns, failures, running] = await Promise.all([
		readFileRecord(automationLastRunsPath(root, repoName), parseLastRun),
		readFileRecord(automationFailuresPath(root, repoName), parseFailure),
		runningAutomations(automationGroupsPath(root, repoName)),
	]);
	return {lastRuns, failures, running};
}

function automationEntry(
	partner: string,
	{name, every, when}: AutomationConfig,
	{lastRuns, failures, running}: AutomationRecords,
	now: number,
): AutomationEntry {
	const key = automationKey(partner, name);
	const failure = failures.get(key);
	const failing = failure === undefined ? {} : {failure};
	if (every === undefined)
		return {name, kind: 'long-lived', running: running.has(key), ...failing};
	const lastRun = lastRuns.get(key);
	return {
		name,
		kind: 'scheduled',
		every,
		...(when ? {when} : {}),
		...(lastRun === undefined
			? {}
			: {lastRun, minutesAgo: roundTenth((now - lastRun) / 60_000)}),
		...failing,
	};
}

/** The partner agents, each with its hook's status and whether its agent runs. */
async function gatherPartners(
	deps: SpacesDeps,
	agents: ReadonlyMap<string, AgentFacts>,
	now: number,
): Promise<PartnerEntry[]> {
	const {config, repoName} = deps;
	const partners = listPartnerAgents(config);
	const records = partners.some(partner => partner.automations?.length)
		? await readAutomationRecords(deps.home, repoName)
		: null;
	return Promise.all(
		partners.map(async (agent): Promise<PartnerEntry> => {
			const stored = await deps.claudeStatus.readState(
				await deps.claudeStatus.readableKey(repoName, agent.name),
			);
			const facts = agents.get(agent.name) ?? null;
			const emoji = agent.emoji ?? config?.default_emoji;
			const entry: PartnerEntry = {
				name: agent.name,
				kind: agent.attach ? 'attached' : 'launched',
				...(emoji ? {emoji} : {}),
				...(agent.description ? {description: agent.description} : {}),
				...(agent.attach || !config
					? {}
					: {
							agentProfile:
								agent.agent_profile || resolveAgentProfileName(config),
						}),
				...spaceStatusFields(stored, facts),
				running: facts !== null && agentRuns(facts),
				...(agent.attach
					? {
							tmux: {
								socket: agent.attach.socket,
								session: agent.attach.session,
							},
						}
					: {}),
				...(records && agent.automations?.length
					? {
							automations: agent.automations.map(automation =>
								automationEntry(agent.name, automation, records, now),
							),
						}
					: {}),
			};
			if (entry.lastUpdate)
				entry.minutesAgo = roundTenth((now - entry.lastUpdate) / 60_000);
			const log = await partnerTranscript(
				stored.kind === 'state' ? stored.state : null,
				deps.claudeProjectsDir,
			);
			try {
				const recent = log ? await readRecentTurns(log, 1) : undefined;
				const turn = recent?.turns.at(-1);
				const reply = turn?.replies.at(-1);
				if (turn)
					entry.lastTurn = {
						prompt: turn.prompt,
						...(turn.ts ? {ts: turn.ts} : {}),
						...(reply ? {reply} : {}),
					};
			} catch {
				// A transcript that can't be read leaves the turn out.
			}

			return entry;
		}),
	);
}

export async function gatherSpaces(deps: SpacesDeps): Promise<SpacesReport> {
	const {repoName, home} = deps;
	const now = deps.now ?? Date.now();
	// An agent reads this as the list of spaces. A registry that could not
	// be read must not tell it there are none.
	const unreadable = (error: unknown): SpacesReport => ({
		error: `Could not read the open spaces: ${error instanceof Error ? error.message : String(error)}`,
		spaces: [],
	});
	let keys: string[];
	try {
		keys = deps.registry.openSpaces();
	} catch (error) {
		return unreadable(error);
	}

	const read = readStations(deps);
	if (read.kind === 'unreadable') return unreadable(read.error);
	const {stations} = read;

	const identities = new Map<string, SpaceIdentity>();
	for (const key of keys) {
		const lookup = deps.spaceIdentities.get(key);
		if (lookup.kind === 'identity') identities.set(key, lookup.identity);
	}

	const sessions = await sessionsBySpace(
		home,
		new Map(
			[...identities].map(([key, identity]) => [key, identity.worktreePath]),
		),
	);
	// bd alone can take several seconds on a busy machine; a title is worth the
	// wait for the board, but a hung tracker must not hold it forever.
	const titles = withTimeout(
		deps.fetchTitles(keys),
		deps.titleTimeoutMs ?? 15_000,
		new Map<string, string | null>(),
	);

	const listed = await deps.runtime.agents(repoName);
	const agents =
		listed.kind === 'agents' ? listed.facts : new Map<string, AgentFacts>();

	const entries = await Promise.all(
		keys.map(async (name): Promise<SpaceEntry> => {
			const entry: Partial<SpaceEntry> & {name: string} = {name};
			const identity = identities.get(name);
			const state = deps.spaceState.read(name);
			const {kind} = resolveSpaceAgentKind(name, state, deps.config);
			const stored =
				kind === 'claude'
					? await deps.claudeStatus.readState(
							await deps.claudeStatus.readableKey(repoName, name),
						)
					: ({kind: 'none'} as const);
			Object.assign(entry, spaceStatusFields(stored, agents.get(name) ?? null));

			if (entry.lastUpdate)
				entry.minutesAgo = roundTenth((now - entry.lastUpdate) / 60_000);

			const meta = deps.issueMeta.read(name);
			if (meta) {
				entry.meta = {
					created_by_pappardelle: meta.createdByPappardelle,
					created_at: meta.createdAt,
				};
			}

			if (state) {
				for (const field of [
					'pipeline',
					'unresolvedCommentCount',
					'prNumber',
					'recap',
				] as const) {
					if (field in state) entry[field] = state[field];
				}

				if ('updatedAt' in state) entry.spaceStateUpdatedAt = state.updatedAt;
			}

			const prUrl = state?.prLinks?.at(-1)?.url ?? null;

			if (kind === 'claude') {
				const session = sessions.get(name);
				if (session) {
					entry.pid = session['pid'];
					entry.worktreePath = session['cwd'];
				}
			}

			const worktree = identity?.worktreePath ?? null;
			const log = await findSpaceTranscript({
				issueKey: name,
				worktreePath: worktree,
				state,
				agentSessions: deps.agentSessions,
				config: deps.config,
				home,
			});
			if (log) {
				entry.conversationLog = log.file;
				entry.logModified = log.mtimeMs / 1000;
				entry.logMinutesAgo = roundTenth((now - log.mtimeMs) / 60_000);
			}

			entry.tmuxSession =
				deps.tmuxDetails?.sessions({repo: repoName, key: name})?.agentSession ??
				null;
			entry.parent = parentOf(stations, name);
			entry.prUrl = prUrl;
			// A child's branch started from its parent's, so against the default
			// branch the parent's commits would count as the child's.
			const link = stations.parents.get(name);
			const base = (link && baseBranchOf(link)) ?? undefined;
			entry.git =
				worktree && (await pathExists(worktree))
					? await deps.gitSummary(worktree, base).catch(() => null)
					: null;
			const titleMap = await titles;
			entry.title = titleMap.get(name) ?? null;
			return entry as SpaceEntry;
		}),
	);

	entries.sort((a, b) => (b.lastUpdate ?? 0) - (a.lastUpdate ?? 0));
	const partners = await gatherPartners(deps, agents, now);
	return {
		totalSpaces: keys.length,
		spaces: entries,
		...(partners.length > 0 ? {partners} : {}),
		timestamp: now,
		...(listed.kind === 'unavailable'
			? {runtimeUnavailable: listed.reason}
			: {}),
	};
}

async function git(cwd: string, args: string[]): Promise<string> {
	const stdout = await readProcess('git', args, {cwd, timeoutMs: 5000});
	return stdout.trim();
}

async function refExists(cwd: string, ref: string): Promise<boolean> {
	try {
		await git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
		return true;
	} catch {
		return false;
	}
}

/**
 * The branch to compare against: `recorded` while it exists, else the repo's
 * default branch. A child's recorded base is its parent's branch, which is
 * deleted once the parent merges.
 */
export async function resolveBase(
	cwd: string,
	recorded?: string,
): Promise<string | null> {
	if (recorded !== undefined && (await refExists(cwd, recorded)))
		return recorded;
	try {
		return await git(cwd, ['rev-parse', '--abbrev-ref', 'origin/HEAD']);
	} catch {
		for (const branch of ['main', 'master']) {
			if (await refExists(cwd, branch)) return branch;
		}

		return null;
	}
}

export function parseShortstat(
	text: string,
): Pick<GitSummary, 'filesChanged' | 'insertions' | 'deletions'> {
	const count = (pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? 0);
	return {
		filesChanged: count(/(\d+) files? changed/),
		insertions: count(/(\d+) insertions?\(\+\)/),
		deletions: count(/(\d+) deletions?\(-\)/),
	};
}

/**
 * Commits ahead of the base branch, and the diff from where the branch left
 * it to the working tree, so uncommitted work counts and upstream changes
 * since then don't. The base is `base` while that branch exists, else the
 * repo's default branch.
 */
export async function worktreeGitSummary(
	cwd: string,
	base?: string,
): Promise<GitSummary | null> {
	const against = await resolveBase(cwd, base);
	if (!against) return null;
	const [ahead, mergeBase] = await Promise.all([
		git(cwd, ['rev-list', '--count', `${against}..HEAD`]),
		git(cwd, ['merge-base', against, 'HEAD']),
	]);
	const [stat, untracked] = await Promise.all([
		git(cwd, ['diff', '--shortstat', mergeBase]),
		git(cwd, ['ls-files', '--others', '--exclude-standard']),
	]);
	return {
		base: against,
		ahead: Number(ahead),
		...parseShortstat(stat),
		untracked: untracked ? untracked.split('\n').length : 0,
	};
}

function describeAutomation(automation: AutomationEntry): string {
	const facts =
		automation.kind === 'long-lived'
			? ['long-lived', automation.running ? 'running' : 'not running']
			: [
					`every ${automation.every}`,
					...(automation.when ? [automation.when] : []),
					automation.minutesAgo === undefined
						? 'not run yet'
						: `ran ${age(automation.minutesAgo)}`,
				];
	if (automation.failure) facts.push(`failing: ${automation.failure}`);
	return `${automation.name} (${facts.join(', ')})`;
}

function age(minutes: number | undefined): string {
	if (minutes === undefined) return '-';
	if (minutes < 1) return 'just now';
	if (minutes < 60) return `${Math.round(minutes)}m ago`;
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
	return `${Math.round(minutes / (60 * 24))}d ago`;
}

export function formatSpaces(report: SpacesReport): string {
	if ('error' in report) return report.error;
	const notice =
		report.runtimeUnavailable === undefined
			? []
			: [
					`Could not ask the terminal runtime about the agents (${report.runtimeUnavailable}); each status is the hook's last record`,
				];
	const partners = (report.partners ?? []).map(partner =>
		[
			partner.name,
			`partner (${partner.kind})`,
			partner.running ? partner.status : 'not running',
			age(partner.minutesAgo),
			partner.description ?? '',
			partner.automations
				? `automations: ${partner.automations.map(automation => describeAutomation(automation)).join(', ')}`
				: '',
		]
			.filter(Boolean)
			.join('  '),
	);
	if (report.spaces.length === 0)
		return [...notice, 'No open spaces', ...partners].join('\n');
	const lines = report.spaces.map(space => {
		const recap = isRecord(space.recap) ? space.recap : {};
		const title =
			space.title ??
			(typeof recap['customTitle'] === 'string' ? recap['customTitle'] : '');
		const flags = [
			space.git && space.git.ahead > 0 ? `+${space.git.ahead} commits` : '',
			space.git && space.git.untracked > 0
				? `+${space.git.untracked} new files`
				: '',
			space.pipeline === 'failing' ? '[pipeline red]' : '',
			typeof space.unresolvedCommentCount === 'number' &&
			space.unresolvedCommentCount > 0
				? `[${space.unresolvedCommentCount} unresolved]`
				: '',
		];
		return [space.name, space.status, age(space.minutesAgo), title, ...flags]
			.filter(Boolean)
			.join('  ');
	});
	return [...notice, ...lines, ...partners].join('\n');
}

export async function runSpacesCommand(
	options: Omit<
		SpacesDeps,
		'fetchTitles' | 'gitSummary' | 'now' | 'titleTimeoutMs'
	> & {
		issues: Pick<IssueReads, 'getIssues'>;
		json: boolean;
		out: (text: string) => void;
	},
): Promise<number> {
	const {issues: issueReads, json, out, ...deps} = options;
	const report = await gatherSpaces({
		...deps,
		async fetchTitles(keys) {
			const issues = await issueReads.getIssues(keys);
			return new Map(
				[...issues].map(([key, issue]) => [key, issue?.title ?? null]),
			);
		},
		gitSummary: worktreeGitSummary,
	});
	out(json ? JSON.stringify(report, null, 2) : formatSpaces(report));
	return 'runtimeUnavailable' in report ? 1 : 0;
}
