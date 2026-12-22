import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import type {ClaudeSessionState} from './claude-status.ts';
import type {PappardelleConfig} from './config.ts';
import type {AgentFacts} from './backend-port.ts';
import type {ProgramStatusInfo} from './program-status.ts';
import {newSpaceIdentity} from './space-identity.ts';
import {processStarted} from './process-tree.ts';
import {stateDbPath} from './state-db.ts';
import {claudeProjectDir} from './space-state.ts';
import {
	formatSpaces,
	gatherSpaces,
	parseShortstat,
	worktreeGitSummary,
	type SpaceEntry,
	type SpacesDeps,
} from './spaces-command.ts';
import {
	testState,
	writeClaudeStatus,
	type TestState,
	recordAgentSessions,
} from '../test/helpers/state.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {tmuxDetails} from './tmux-details.ts';

const REPO = 'test-repo';

const states = new Map<string, TestState>();

async function tempHome(options: {clock?: () => Date} = {}): Promise<string> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papp-spaces-'));
	teardown(() => {
		states.delete(home);
		fs.rmSync(home, {recursive: true, force: true});
	});
	states.set(
		home,
		await testState({
			repo: REPO,
			stateDir: path.join(home, '.pappardelle'),
			home,
			...options,
		}),
	);
	return home;
}

/** The stores a process run with this home directory would read. */
const stores = (home: string) => states.get(home)!.daos;

/** The stores, a runtime with no agent running, and tmux names from the stored identities. */
function spacesDeps(home: string) {
	const daos = stores(home);
	return {
		...daos,
		runtime: {
			agents: async () => ({
				kind: 'agents' as const,
				facts: new Map<string, AgentFacts>(),
			}),
		},
		tmuxDetails: tmuxDetails({
			identities: daos.spaceIdentities,
			runner: () => unreachable('spaces lists no panes'),
		}),
	};
}

function writeJson(file: string, data: unknown): void {
	fs.mkdirSync(path.dirname(file), {recursive: true});
	fs.writeFileSync(
		file,
		typeof data === 'string' ? data : JSON.stringify(data),
	);
}

const statusKey = (key: string, repo = REPO) => `${repo}-${key}`;

/** A status as the hook reports it. */
async function writeStatus(
	home: string,
	workspaceName: string,
	state: Partial<ClaudeSessionState> &
		Pick<ClaudeSessionState, 'status' | 'lastUpdate'>,
): Promise<void> {
	await writeClaudeStatus(states.get(home)!, {
		sessionId: 'session',
		workspaceName,
		...state,
	});
}

/** Open spaces as idow opens them: named, then registered. */
async function openSpaces(home: string, keys: string[]): Promise<void> {
	for (const key of keys) {
		await recordIdentity(home, key);
		await stores(home).registry.add(key);
	}
}

/** A session as the session hook records it. */
function recordAgentSession(
	home: string,
	key: string,
	agentProfile: string,
	session: {sessionId: string; pid: number},
): void {
	recordAgentSessions(stateDbPath(path.join(home, '.pappardelle')), REPO, key, {
		[agentProfile]: session,
	});
}

async function gather(
	home: string,
	overrides: Partial<SpacesDeps> = {},
): Promise<SpaceEntry[]> {
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		home,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
		...overrides,
	});
	if ('error' in report) throw new Error(report.error);
	return report.spaces;
}

test('a registry that cannot be read reports the failure and its cause, not that there are no spaces', async () => {
	const home = await tempHome();
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		registry: {
			...stores(home).registry,
			openSpaces() {
				throw new Error('database is locked');
			},
		},
		home,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	expect(report).toStrictEqual({
		error: 'Could not read the open spaces: database is locked',
		spaces: [],
	});
});

test('a runtime that cannot be asked about the agents is said, in the report and the text, not read as none running', async () => {
	const home = await tempHome();
	const now = Date.now();
	await openSpaces(home, ['STA-100']);
	await writeStatus(home, statusKey('STA-100'), {
		status: 'processing',
		lastUpdate: now,
	});
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		runtime: {
			agents: async () => ({
				kind: 'unavailable' as const,
				reason: 'hc is not installed',
			}),
		},
		home,
		now,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	expect(report).toMatchObject({
		runtimeUnavailable: 'hc is not installed',
		spaces: [{name: 'STA-100', status: 'processing'}],
	});
	expect(formatSpaces(report).split('\n')[0]).toBe(
		"Could not ask the terminal runtime about the agents (hc is not installed); each status is the hook's last record",
	);
});

test('status is what the hook last recorded, however old', async () => {
	const home = await tempHome();
	const now = Date.now();
	await openSpaces(home, ['STA-100', 'STA-200']);
	await writeStatus(home, statusKey('STA-100'), {
		status: 'processing',
		currentTool: 'Bash',
		// Older than the TUI's active-status timeout; the board still sees it.
		lastUpdate: now - 3 * 60 * 60_000,
		sessionId: 'sess-abc',
	});
	const spaces = await gather(home, {now});
	const byName = new Map(spaces.map(space => [space.name, space]));
	expect(byName.get('STA-100')).toMatchObject({
		status: 'processing',
		currentTool: 'Bash',
		sessionId: 'sess-abc',
		minutesAgo: 180,
	});
	expect(byName.get('STA-200')?.status).toBe('no_status');
});

test('another repo with a space of the same key does not supply its status', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-1']);
	await writeStatus(home, statusKey('STA-1', 'other-repo'), {
		status: 'waiting_for_approval',
		lastUpdate: Date.now(),
	});
	const before = await gather(home);
	expect(before[0]?.status).toBe('no_status');
	await writeStatus(home, statusKey('STA-1'), {
		status: 'ended',
		lastUpdate: Date.now(),
	});
	const after = await gather(home);
	expect(after[0]?.status).toBe('ended');
});

test('metadata, rail state and the newest PR link are included', async () => {
	const home = await tempHome({
		clock: () => new Date('2026-04-21T05:00:00.000Z'),
	});
	const daos = stores(home);
	await openSpaces(home, ['STA-350']);
	await daos.issueMeta.markCreated('STA-350');
	const link = (number: number) => ({
		host: 'example.com',
		project: 'user/repo',
		localBranch: `branch-${number}`,
		remoteBranch: 'published',
		url: `https://example.com/pr/${number}`,
		number,
	});
	await daos.spaceState.write('STA-350', {
		pipeline: 'failing',
		unresolvedCommentCount: 4,
		prNumber: 777,
		recap: {customTitle: 'refactor auth'},
	});
	await daos.spaceState.addPrLink('STA-350', link(1));
	await daos.spaceState.addPrLink('STA-350', link(2));
	const [space] = await gather(home);
	expect(space).toMatchObject({
		meta: {created_by_pappardelle: true, created_at: '2026-04-21T05:00:00Z'},
		pipeline: 'failing',
		unresolvedCommentCount: 4,
		prNumber: 777,
		recap: {customTitle: 'refactor auth'},
		spaceStateUpdatedAt: '2026-04-21T05:00:00.000Z',
		prUrl: 'https://example.com/pr/2',
	});
});

test('rail fields are absent for a space with no stored state', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-360']);
	for (const space of await gather(home)) {
		expect('pipeline' in space).toBe(false);
		expect('recap' in space).toBe(false);
		expect(space.prUrl).toBe(null);
	}
});

// The board reads this report. A space's state is only rewritten when it
// changes, so `spaceStateUpdatedAt` is the time of the last change, not of the
// last poll.
test('the report is what the polls left, timed by the last change', async () => {
	const report = async () => {
		let now = '2026-04-21T05:00:00.000Z';
		const home = await tempHome({clock: () => new Date(now)});
		const daos = stores(home);
		await openSpaces(home, ['NEW-1', 'OLD-2', 'IDLE-3']);
		await daos.issueMeta.markCreated('NEW-1');
		await daos.spaceState.write('NEW-1', {profile: 'dev'});
		await daos.spaceState.write('IDLE-3', {profile: 'dev'});
		const poll = async () =>
			daos.spaceState.writeMany([
				{
					key: 'NEW-1',
					patch: {
						pipeline: 'failing',
						unresolvedCommentCount: 4,
						prNumber: 777,
						hasConflict: true,
						recap: {customTitle: 'refactor auth', lastPrompt: 'go on'},
					},
				},
				{
					key: 'OLD-2',
					patch: {
						pipeline: null,
						unresolvedCommentCount: 0,
						prNumber: undefined,
						hasConflict: false,
					},
				},
			]);
		await poll();
		await daos.spaceState.addPrLink('NEW-1', {
			host: 'github.com',
			project: 'user/repo',
			localBranch: 'NEW-1',
			remoteBranch: 'published',
			url: 'https://github.com/user/repo/pull/777',
			number: 777,
		});
		now = '2026-04-21T06:00:00.000Z';
		await poll();
		const spaces = await gather(home, {now: 0});
		return {
			updatedAt: Object.fromEntries(
				spaces.map(space => [space.name, space.spaceStateUpdatedAt]),
			),
			rest: spaces.map(({spaceStateUpdatedAt, ...rest}) => rest),
		};
	};

	const database = await report();
	expect(database.rest.find(space => space.name === 'NEW-1')).toMatchObject({
		meta: {created_by_pappardelle: true, created_at: '2026-04-21T05:00:00Z'},
		pipeline: 'failing',
		prNumber: 777,
		prUrl: 'https://github.com/user/repo/pull/777',
	});
	const polledWithoutPr = database.rest.find(space => space.name === 'OLD-2')!;
	expect(polledWithoutPr.pipeline).toBe(null);
	expect('prNumber' in polledWithoutPr).toBe(false);
	expect(
		'pipeline' in database.rest.find(space => space.name === 'IDLE-3')!,
	).toBe(false);
	expect(database.updatedAt).toStrictEqual({
		'NEW-1': '2026-04-21T05:00:00.000Z',
		'OLD-2': '2026-04-21T05:00:00.000Z',
		'IDLE-3': '2026-04-21T05:00:00.000Z',
	});
});

test('a session belongs to the space whose stored worktree holds it', async () => {
	const home = await tempHome();
	const worktree = path.join(home, 'checkouts', 'login');
	await stores(home).spaceIdentities.record({
		repo: REPO,
		key: 'STA-410',
		worktreePath: worktree,
		tmux: {
			socket: 'pappardelle_inner',
			agentSession: `agent-${REPO}-STA-410`,
			companionSession: `companion-${REPO}-STA-410`,
		},
	});
	await openSpaces(home, ['STA-410']);
	writeJson(path.join(home, '.claude', 'sessions', 'login.json'), {
		pid: 33_333,
		cwd: `${worktree}/src`,
	});
	const [space] = await gather(home);
	expect(space!.pid).toBe(33_333);
});

test('sessions match on the full worktree prefix and the newest wins', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-400', 'STA-500']);
	const sessions = path.join(home, '.claude', 'sessions');
	writeJson(path.join(sessions, 'stale.json'), {
		pid: 11_111,
		cwd: `${home}/.worktrees/${REPO}/STA-400`,
		startedAt: '2026-01-01T00:00:00Z',
	});
	writeJson(path.join(sessions, 'fresh.json'), {
		pid: 22_222,
		cwd: `${home}/.worktrees/${REPO}/STA-400/sub`,
		startedAt: '2026-04-01T00:00:00Z',
	});
	writeJson(path.join(sessions, 'other-repo.json'), {
		pid: 99_999,
		cwd: `${home}/.worktrees/${REPO}-api/STA-500`,
	});
	const spaces = await gather(home);
	const byName = new Map(spaces.map(s => [s.name, s]));
	expect(byName.get('STA-400')?.pid).toBe(22_222);
	expect(byName.get('STA-500')?.pid).toBe(undefined);
});

test('a session file that cannot be read does not hide the sessions beside it', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-400']);
	const sessions = path.join(home, '.claude', 'sessions');
	writeJson(path.join(sessions, 'half-written.json'), '{"pid": 11111, "cwd"');
	fs.mkdirSync(path.join(sessions, 'directory.json'));
	writeJson(path.join(sessions, 'whole.json'), {
		pid: 22_222,
		cwd: `${home}/.worktrees/${REPO}/STA-400`,
	});
	const [space] = await gather(home);
	expect(space!.pid).toBe(22_222);
});

test('the newest top-level jsonl is the conversation log', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-800']);
	const encoded = `${home}/.worktrees/${REPO}/STA-800`
		.replaceAll('/', '-')
		.replaceAll('.', '-');
	const dir = path.join(home, '.claude', 'projects', encoded);
	writeJson(path.join(dir, 'old.jsonl'), '{}');
	writeJson(path.join(dir, 'new.jsonl'), '{}');
	const past = new Date(Date.now() - 60_000);
	fs.utimesSync(path.join(dir, 'old.jsonl'), past, past);
	const [space] = await gather(home);
	expect(space!.conversationLog).toBe(path.join(dir, 'new.jsonl'));
	expect(typeof space!.logMinutesAgo).toBe('number');
});

test('spaces sort by last update and carry tmux session names', async () => {
	const home = await tempHome();
	const now = Date.now();
	await openSpaces(home, ['STA-OLD', 'STA-NEW', 'a.b_c']);
	const status = async (key: string, ago: number) =>
		writeStatus(home, statusKey(key), {
			status: 'ended',
			lastUpdate: now - ago,
		});
	await status('STA-OLD', 60_000);
	await status('STA-NEW', 0);
	const spaces = await gather(home, {now});
	expect(spaces.map(s => s.name)).toStrictEqual([
		'STA-NEW',
		'STA-OLD',
		'a.b_c',
	]);
	expect(spaces[2]!.tmuxSession).toBe(`agent-${REPO}-a_b__c`);
});

test('titles come from the tracker, and null when it fails or is slow', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-1']);
	const [found] = await gather(home, {
		fetchTitles: async () => new Map([['STA-1', 'Fix auth']]),
	});
	expect(found!.title).toBe('Fix auth');
	const [failed] = await gather(home, {
		async fetchTitles() {
			throw new Error('offline');
		},
	});
	expect(failed!.title).toBe(null);
	const [slow] = await gather(home, {
		titleTimeoutMs: 20,
		fetchTitles: async () =>
			new Promise(resolve => {
				setTimeout(() => {
					resolve(new Map([['STA-1', 'late']]));
				}, 500);
			}),
	});
	expect(slow!.title).toBe(null);
});

function git(cwd: string, ...args: string[]): void {
	execFileSync('git', args, {
		cwd,
		stdio: 'ignore',
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 't',
			GIT_AUTHOR_EMAIL: 't@t',
			GIT_COMMITTER_NAME: 't',
			GIT_COMMITTER_EMAIL: 't@t',
		},
	});
}

test('the git summary counts commits ahead of main and the diff since the branch point', async () => {
	const home = await tempHome();
	const repo = path.join(home, 'repo');
	fs.mkdirSync(repo);
	git(repo, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'base');
	git(repo, 'checkout', '-qb', 'work');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
	git(repo, 'commit', '-qam', 'two');
	fs.writeFileSync(path.join(repo, 'b.txt'), 'new\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'b');
	// Upstream moves on after the branch point; it must not count.
	git(repo, 'checkout', '-q', 'main');
	fs.writeFileSync(path.join(repo, 'c.txt'), 'upstream\n');
	git(repo, 'add', '.');
	git(repo, 'commit', '-qm', 'upstream');
	git(repo, 'checkout', '-q', 'work');
	fs.writeFileSync(path.join(repo, 'new.txt'), 'not added\n');
	expect(await worktreeGitSummary(repo)).toStrictEqual({
		base: 'main',
		ahead: 2,
		filesChanged: 2,
		insertions: 2,
		deletions: 0,
		untracked: 1,
	});
});

test('a child names its open parent and is compared against the branch it started from', async () => {
	const home = await tempHome();
	await openSpaces(home, ['EPIC-1', 'KID-1']);
	await stores(home).spaceParents.record({
		key: 'KID-1',
		parent: 'EPIC-1',
		kind: 'space',
		baseBranch: 'epic',
	});
	const worktree = path.join(home, '.worktrees', REPO, 'KID-1');
	fs.mkdirSync(worktree, {recursive: true});
	git(worktree, 'init', '-q', '-b', 'main');
	const commit = (file: string) => {
		fs.writeFileSync(path.join(worktree, file), 'line\n');
		git(worktree, 'add', '.');
		git(worktree, 'commit', '-qm', file);
	};

	commit('base.txt');
	git(worktree, 'checkout', '-qb', 'epic');
	commit('epic.txt');
	git(worktree, 'checkout', '-qb', 'kid');
	commit('kid.txt');

	const space = async (name: string) => {
		const spaces = await gather(home, {gitSummary: worktreeGitSummary});
		return spaces.find(space => space.name === name)!;
	};

	const underParent = await space('KID-1');
	expect(underParent.parent).toBe('EPIC-1');
	// Against main the parent's commit would count as the child's.
	expect(underParent.git).toStrictEqual({
		base: 'epic',
		ahead: 1,
		filesChanged: 1,
		insertions: 1,
		deletions: 0,
		untracked: 0,
	});
	const parent = await space('EPIC-1');
	expect(parent.parent).toBe(null);

	await stores(home).registry.remove('EPIC-1');
	const orphaned = await space('KID-1');
	expect(orphaned.parent).toBe(null);
	expect(orphaned.git?.base).toBe('epic');

	// The parent merged and its branch was deleted: the child's work is what
	// the default branch lacks.
	git(worktree, 'branch', '-qD', 'epic');
	const merged = await space('KID-1');
	expect(merged.git).toStrictEqual({
		base: 'main',
		ahead: 2,
		filesChanged: 2,
		insertions: 2,
		deletions: 0,
		untracked: 0,
	});
});

test('parseShortstat reads each count, singular or plural, and missing ones as 0', () => {
	expect(
		parseShortstat(' 3 files changed, 120 insertions(+), 45 deletions(-)'),
	).toStrictEqual({filesChanged: 3, insertions: 120, deletions: 45});
	expect(parseShortstat(' 1 file changed, 1 deletion(-)')).toStrictEqual({
		filesChanged: 1,
		insertions: 0,
		deletions: 1,
	});
	expect(parseShortstat('')).toStrictEqual({
		filesChanged: 0,
		insertions: 0,
		deletions: 0,
	});
});

test('text output puts one space per line with its flags', () => {
	const text = formatSpaces({
		totalSpaces: 1,
		timestamp: 0,
		spaces: [
			{
				name: 'STA-1',
				status: 'waiting_for_input',
				minutesAgo: 12,
				tmuxSession: 'claude-r-STA-1',
				parent: null,
				title: 'Fix auth',
				prUrl: null,
				git: {
					base: 'main',
					ahead: 3,
					filesChanged: 1,
					insertions: 1,
					deletions: 0,
					untracked: 2,
				},
				pipeline: 'failing',
				unresolvedCommentCount: 2,
			},
		],
	});
	expect(text).toBe(
		'STA-1  waiting_for_input  12m ago  Fix auth  +3 commits  +2 new files  [pipeline red]  [2 unresolved]',
	);
});

test('an agent still reporting under the bare status name is read until it reports under the qualified one', async () => {
	const home = await tempHome();
	await openSpaces(home, ['STA-1']);
	await writeStatus(home, 'STA-1', {
		status: 'processing',
		lastUpdate: Date.now(),
	});
	const before = await gather(home);
	expect(before[0]?.status).toBe('processing');
	await writeStatus(home, statusKey('STA-1'), {
		status: 'ended',
		lastUpdate: Date.now(),
	});
	const after = await gather(home);
	expect(after[0]?.status).toBe('ended');
});

async function recordIdentity(home: string, key: string) {
	const worktree = path.join(home, '.worktrees', REPO, key);
	const identity = newSpaceIdentity({
		repo: REPO,
		key,
		worktreePath: worktree,
		socket: 'pappardelle_inner',
	});
	await stores(home).spaceIdentities.record(identity);
	return {identity, worktree};
}

function writeStaleClaudeLog(home: string, worktree: string): void {
	writeJson(
		path.join(
			claudeProjectDir(worktree, path.join(home, '.claude', 'projects')),
			'old.jsonl',
		),
		'{}',
	);
}

async function setupOscSpaces(
	home: string,
	specs: Array<{
		key: string;
		info: ProgramStatusInfo;
		updatedAt: number;
		authoritative?: boolean;
		exited?: boolean;
		dead?: boolean;
	}>,
): Promise<Pick<SpacesDeps, 'runtime'>> {
	await openSpaces(
		home,
		specs.map(spec => spec.key),
	);
	const facts = new Map<string, AgentFacts>(
		specs.map(spec => [
			spec.key,
			{
				reported: {
					info: spec.info,
					authoritative: spec.authoritative ?? true,
					exited: spec.exited ?? false,
					atShell: false,
					generation: `g-${spec.key}`,
					updatedAt: spec.updatedAt,
				},
				cwd: null,
				currentCommand: null,
				exited: spec.dead ?? false,
				startedAtMs: null,
				pid: null,
			},
		]),
	);
	return {runtime: {agents: async () => ({kind: 'agents', facts})}};
}

test('OSC program status reports Claude-vocabulary status and minutesAgo for agy and Codex spaces without Claude hooks', async () => {
	const home = await tempHome();
	const now = 1_700_000_600_000;
	const osc = await setupOscSpaces(home, [
		{
			key: 'AGY-IDLE',
			info: {status: 'idle', app: 'antigravity'},
			updatedAt: now - 2 * 60_000,
		},
		{
			key: 'AGY-DONE',
			info: {status: 'done', app: 'antigravity'},
			updatedAt: now - 5 * 60_000,
		},
		{
			key: 'CODEX-WORK',
			info: {status: 'working', app: 'codex'},
			updatedAt: now - 0.5 * 60_000,
		},
		{
			key: 'CODEX-TOOL',
			info: {status: 'working', tool: 'Bash', app: 'codex'},
			updatedAt: now - 0.2 * 60_000,
		},
		{
			key: 'AGY-PERM',
			info: {status: 'blocked', kind: 'permission', app: 'antigravity'},
			updatedAt: now - 60_000,
		},
		{
			key: 'AGY-Q',
			info: {status: 'blocked', kind: 'question', app: 'antigravity'},
			updatedAt: now - 3 * 60_000,
		},
	]);

	const spaces = await gather(home, {now, ...osc});
	const byName = new Map(spaces.map(s => [s.name, s]));
	expect(byName.get('AGY-IDLE')).toMatchObject({
		status: 'waiting_for_input',
		minutesAgo: 2,
	});
	expect(byName.get('AGY-DONE')).toMatchObject({
		status: 'waiting_for_input',
		minutesAgo: 5,
	});
	expect(byName.get('CODEX-WORK')).toMatchObject({
		status: 'processing',
		minutesAgo: 0.5,
	});
	expect(byName.get('CODEX-TOOL')).toMatchObject({
		status: 'running_tool',
		currentTool: 'Bash',
		minutesAgo: 0.2,
	});
	expect(byName.get('AGY-PERM')).toMatchObject({
		status: 'waiting_for_approval',
		minutesAgo: 1,
	});
	expect(byName.get('AGY-Q')).toMatchObject({
		status: 'waiting_for_approval',
		minutesAgo: 3,
	});
	expect(spaces.map(s => s.name)).toStrictEqual([
		'CODEX-TOOL',
		'CODEX-WORK',
		'AGY-PERM',
		'AGY-IDLE',
		'AGY-Q',
		'AGY-DONE',
	]);
});

test('non-authoritative OSC snapshots fall back to Claude hook or no_status', async () => {
	const home = await tempHome();
	const now = 1_700_000_000_000;
	const osc = await setupOscSpaces(home, [
		{
			key: 'STA-CLAUDE',
			info: {status: 'unknown'},
			updatedAt: now,
			authoritative: false,
		},
		{
			key: 'STA-NEW',
			info: {status: 'unknown'},
			updatedAt: now,
			authoritative: false,
		},
	]);
	await writeStatus(home, statusKey('STA-CLAUDE'), {
		status: 'running_tool',
		currentTool: 'Edit',
		lastUpdate: now - 60_000,
	});

	const spaces = await gather(home, {now, ...osc});
	const byName = new Map(spaces.map(s => [s.name, s]));
	expect(byName.get('STA-CLAUDE')).toMatchObject({
		status: 'running_tool',
		currentTool: 'Edit',
	});
	expect(byName.get('STA-NEW')?.status).toBe('no_status');
});

test('agy and Codex spaces ignore leftover Claude hook status and Claude session files', async () => {
	const home = await tempHome();
	const now = 1_700_000_000_000;
	const daos = stores(home);
	await openSpaces(home, ['AGY-SWITCHED', 'CODEX-SWITCHED']);
	for (const [key, profile] of [
		['AGY-SWITCHED', 'agy'],
		['CODEX-SWITCHED', 'codex'],
	] as const) {
		const {worktree} = await recordIdentity(home, key);
		await writeStatus(home, statusKey(key), {
			status: 'running_tool',
			currentTool: 'Bash',
			sessionId: `stale-claude-${key}`,
			lastUpdate: now - 30_000,
		});
		writeJson(path.join(home, '.claude', 'sessions', `${key}.json`), {
			pid: 99_999,
			cwd: worktree,
		});
		writeStaleClaudeLog(home, worktree);
		await daos.spaceState.write(key, {
			agentProfile: {name: profile, isClaude: false},
		});
	}

	const spaces = await gather(home, {now});
	for (const space of spaces) {
		expect(space.status).toBe('no_status');
		expect(space.currentTool).toBeUndefined();
		expect(space.lastUpdate).toBeUndefined();
		expect(space.sessionId).toBeUndefined();
		expect(space.pid).toBeUndefined();
		expect(space.worktreePath).toBeUndefined();
		expect(space.conversationLog).toBeUndefined();
	}
});

test('agy spaces expose their transcript as conversationLog and never fall back to stale Claude logs', async () => {
	const home = await tempHome();
	const now = 1_700_000_000_000;
	const daos = stores(home);
	await openSpaces(home, ['AGY-WITH-LOG', 'AGY-NO-LOG']);
	for (const key of ['AGY-WITH-LOG', 'AGY-NO-LOG']) {
		const {worktree} = await recordIdentity(home, key);
		writeStaleClaudeLog(home, worktree);
	}

	await daos.spaceState.write('AGY-WITH-LOG', {
		agentProfile: {name: 'argon', isClaude: false},
	});
	await daos.spaceState.write('AGY-NO-LOG', {
		agentProfile: {name: 'agy', isClaude: false},
	});
	recordAgentSession(home, 'AGY-WITH-LOG', 'argon', {
		sessionId: 'conv-123',
		pid: 42,
	});
	const agyLog = path.join(
		home,
		'.gemini',
		'antigravity-cli',
		'brain',
		'conv-123',
		'.system_generated',
		'logs',
		'transcript.jsonl',
	);
	fs.mkdirSync(path.dirname(agyLog), {recursive: true});
	fs.writeFileSync(agyLog, '{"type":"USER_INPUT","content":"hi"}\n');
	const config: PappardelleConfig = {
		version: 1,
		team_prefix: 'STA',
		agent_profiles: {argon: {command: 'agy'}},
		profiles: {dev: {display_name: 'Dev'}},
	};

	const spaces = await gather(home, {now, config});
	const byName = new Map(spaces.map(s => [s.name, s]));
	expect(byName.get('AGY-WITH-LOG')?.conversationLog).toBe(agyLog);
	expect(typeof byName.get('AGY-WITH-LOG')?.logMinutesAgo).toBe('number');
	expect(byName.get('AGY-NO-LOG')?.conversationLog).toBeUndefined();
});

test('exited OSC snapshots and dead panes report ended, and Claude ended/compacting hooks win over OSC', async () => {
	const home = await tempHome();
	const now = 1_700_000_000_000;
	const osc = await setupOscSpaces(home, [
		{
			key: 'OSC-EXITED',
			info: {status: 'idle', app: 'antigravity'},
			updatedAt: now - 10_000,
			exited: true,
		},
		{
			key: 'PANE-DEAD',
			info: {status: 'idle', app: 'antigravity'},
			updatedAt: now - 10_000,
			dead: true,
		},
		{
			key: 'CLAUDE-ENDED',
			info: {status: 'idle', app: 'antigravity'},
			updatedAt: now - 10_000,
		},
		{
			key: 'CLAUDE-COMPACT',
			info: {status: 'working', app: 'claude-code'},
			updatedAt: now - 10_000,
		},
	]);
	await writeStatus(home, statusKey('CLAUDE-ENDED'), {
		status: 'ended',
		lastUpdate: now - 5000,
	});
	await writeStatus(home, statusKey('CLAUDE-COMPACT'), {
		status: 'compacting',
		lastUpdate: now - 5000,
	});

	const spaces = await gather(home, {now, ...osc});
	const byName = new Map(spaces.map(s => [s.name, s]));
	expect(byName.get('OSC-EXITED')?.status).toBe('ended');
	expect(byName.get('PANE-DEAD')?.status).toBe('ended');
	expect(byName.get('CLAUDE-ENDED')?.status).toBe('ended');
	expect(byName.get('CLAUDE-COMPACT')?.status).toBe('compacting');
});

test('the board lists partner agents beside the spaces: their kind, hook status, whether they run, and their own last turn', async () => {
	const home = await tempHome();
	const now = Date.now();
	await openSpaces(home, ['STA-100']);
	const botCwd = path.join(home, 'bots');
	await writeStatus(home, statusKey('trotbot'), {
		status: 'waiting_for_input',
		lastUpdate: now - 60_000,
		sessionId: 'bot-session',
		cwd: botCwd,
	});
	const projects = path.join(home, '.claude', 'projects');
	writeJson(
		path.join(
			projects,
			botCwd.replaceAll('/', '-').replaceAll('.', '-'),
			'bot-session.jsonl',
		),
		[
			{type: 'user', message: {content: 'who races tonight?'}},
			{
				type: 'assistant',
				message: {content: [{type: 'text', text: 'Three horses.'}]},
			},
		]
			.map(line => JSON.stringify(line))
			.join('\n'),
	);
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		runtime: {
			agents: async () => ({
				kind: 'agents' as const,
				facts: new Map<string, AgentFacts>([
					[
						'trotbot',
						{
							reported: null,
							cwd: botCwd,
							currentCommand: 'claude',
							exited: false,
							startedAtMs: null,
							pid: 1,
						},
					],
				]),
			}),
		},
		config: testConfig({
			agents: {
				trotbot: {
					emoji: '🐴',
					description: 'Racing chat bot',
					attach: {socket: 'trotbot', session: 'trotbot'},
				},
				reviewer: {},
			},
		}),
		home,
		claudeProjectsDir: projects,
		now,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	if ('error' in report) throw new Error(report.error);
	// A partner is not a space: it has no issue, worktree or PR.
	expect(report.spaces.map(space => space.name)).toEqual(['STA-100']);
	expect(report.totalSpaces).toBe(1);
	expect(report.partners).toEqual([
		{
			name: 'trotbot',
			kind: 'attached',
			emoji: '🐴',
			description: 'Racing chat bot',
			status: 'waiting_for_input',
			currentTool: null,
			lastUpdate: now - 60_000,
			sessionId: 'bot-session',
			running: true,
			tmux: {socket: 'trotbot', session: 'trotbot'},
			minutesAgo: 1,
			lastTurn: {prompt: 'who races tonight?', reply: 'Three horses.'},
		},
		{
			name: 'reviewer',
			kind: 'launched',
			agentProfile: 'claude',
			status: 'no_status',
			running: false,
		},
	]);
	expect(formatSpaces(report)).toContain(
		'trotbot  partner (attached)  waiting_for_input',
	);
	expect(formatSpaces(report)).toContain(
		'reviewer  partner (launched)  not running',
	);
});

test('a partner whose agent is back at its shell is not running', async () => {
	const home = await tempHome();
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		runtime: {
			agents: async () => ({
				kind: 'agents' as const,
				facts: new Map<string, AgentFacts>([
					[
						'reviewer',
						{
							reported: {
								info: {status: 'idle'},
								authoritative: true,
								exited: false,
								atShell: true,
								generation: 'g',
								updatedAt: 0,
							},
							cwd: home,
							currentCommand: 'zsh',
							exited: false,
							startedAtMs: null,
							pid: 1,
						},
					],
				]),
			}),
		},
		config: testConfig({agents: {reviewer: {}}}),
		home,
		now: Date.now(),
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	if ('error' in report) throw new Error(report.error);
	expect(report.partners?.[0]?.running).toBe(false);
});

test("a partner's automations are listed with their schedule, when a scheduled one last started, whether a long-lived one runs, and why one is failing", async () => {
	const home = await tempHome();
	const now = Date.now();
	const record = (name: string, content: unknown) => {
		writeJson(
			path.join(home, '.pappardelle', 'repos', REPO, name),
			JSON.stringify(content),
		);
	};

	record('automations.json', {
		'reviewer/new-prs': now - 3 * 60_000,
		'other/digest': now,
	});
	record('automation-failures.json', {
		'reviewer/new-prs': 'exit 2: glab: 401',
		'reviewer/feed': 'exit 1',
		'other/digest': 'exit 1',
	});
	record('automation-groups.json', {
		[process.pid]: {
			key: 'reviewer/inbox',
			started: await processStarted(process.pid),
		},
		// Left by a child that was killed, its pid since given to another process.
		[process.ppid]: {key: 'reviewer/feed', started: 'before a reboot'},
	});
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		config: testConfig({
			agents: {
				reviewer: {
					automations: [
						{
							name: 'new-prs',
							run: 'a',
							every: '5m',
							when: 'weekdays 09:00-18:00',
						},
						{name: 'digest', run: 'b', every: '1h'},
						{name: 'inbox', run: 'c'},
						{name: 'feed', run: 'd'},
					],
				},
			},
		}),
		home,
		now,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	if ('error' in report) throw new Error(report.error);
	expect(report.partners?.[0]?.automations).toEqual([
		{
			name: 'new-prs',
			kind: 'scheduled',
			every: '5m',
			when: 'weekdays 09:00-18:00',
			lastRun: now - 3 * 60_000,
			minutesAgo: 3,
			failure: 'exit 2: glab: 401',
		},
		{name: 'digest', kind: 'scheduled', every: '1h'},
		{name: 'inbox', kind: 'long-lived', running: true},
		{name: 'feed', kind: 'long-lived', running: false, failure: 'exit 1'},
	]);
	expect(formatSpaces(report)).toContain(
		'automations: new-prs (every 5m, weekdays 09:00-18:00, ran 3m ago, failing: exit 2: glab: 401), digest (every 1h, not run yet), inbox (long-lived, running), feed (long-lived, not running, failing: exit 1)',
	);
});

test('a config with no agents leaves partners off the board', async () => {
	const home = await tempHome();
	const report = await gatherSpaces({
		repoName: REPO,
		...spacesDeps(home),
		home,
		fetchTitles: async () => new Map(),
		gitSummary: async () => null,
	});
	expect('partners' in report).toBe(false);
});
