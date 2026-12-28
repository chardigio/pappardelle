import {test, expect} from 'bun:test';
import {unreachable} from '../test/helpers/unreachable.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {clearRecentErrors, getRecentErrors} from './logger.ts';
import {GitHubProvider, type GhExecutor} from './providers/github-provider.ts';

// ============================================================================
// Helpers
// ============================================================================

test('concurrent first lookups share repo discovery and cache the resolved fork', async () => {
	let discoveries = 0;
	const queries: string[] = [];
	const provider = new GitHubProvider(async args => {
		if (args[0] === 'repo') {
			discoveries++;
			expect(args).toStrictEqual([
				'repo',
				'view',
				'--json',
				'nameWithOwner',
				'-q',
				'.nameWithOwner',
			]);
			await delay(30);
			return 'fork-owner/repo\n';
		}
		queries.push(args.join(' '));
		return JSON.stringify({
			data: {
				search: {
					nodes: [
						{
							number: 26,
							url: 'https://github.com/upstream/repo/pull/26',
							changedFiles: 3,
						},
					],
				},
			},
		});
	});
	const [link, , url] = await Promise.all([
		provider.getPRLink('STA-1'),
		provider.getBulkRailStatus(['STA-1']),
		provider.buildPRUrl(26),
	]);
	expect(discoveries).toBe(1);
	expect(link).toStrictEqual({
		number: 26,
		url: 'https://github.com/upstream/repo/pull/26',
	});
	expect(url).toBe('https://github.com/fork-owner/repo/pull/26');
	expect(queries.every(query => query.includes('repo:fork-owner/repo'))).toBe(
		true,
	);
	await provider.getRailStatus('STA-2');
	expect(discoveries).toBe(1);
});

for (const failure of ['error', 'invalid slug'] as const) {
	test(`repo discovery ${failure} rejects the link lookup and backs off before retrying`, async () => {
		let now = 0;
		let discoveries = 0;
		const provider = new GitHubProvider(
			async args => {
				if (args[0] !== 'repo') return makePrListResponse([]);
				discoveries++;
				await delay(10);
				if (discoveries === 1) {
					if (failure === 'error') throw new Error('offline');
					return '';
				}
				return 'owner/repo';
			},
			undefined,
			undefined,
			{now: () => now, linkedAt: () => 0},
		);
		const [link, rail] = await Promise.allSettled([
			provider.getPRLink('STA-1'),
			provider.getBulkRailStatus(['STA-1']),
		]);
		expect(link.status).toBe('rejected');
		expect(rail).toStrictEqual({status: 'fulfilled', value: new Map()});
		expect(discoveries).toBe(1);

		now += 1000;
		const retried = await provider.getBulkRailStatus(['STA-1']);
		expect(retried.size).toBe(0);
		expect(discoveries).toBe(1);

		now += 60_000;
		const recovered = await provider.getBulkRailStatus(['STA-1']);
		expect(recovered.size).toBe(1);
		expect(await provider.buildPRUrl(1)).toBe(
			'https://github.com/owner/repo/pull/1',
		);
		expect(discoveries).toBe(2);
	});
}

test('repo discovery backoff grows with consecutive failures and stays bounded', async () => {
	let now = 0;
	const attempts: number[] = [];
	const provider = new GitHubProvider(
		async () => {
			attempts.push(now);
			throw new Error('offline');
		},
		undefined,
		undefined,
		{now: () => now, linkedAt: () => 0},
	);
	for (; now <= 60 * 60_000; now += 10_000) {
		await provider.getBulkRailStatus(['STA-1']);
	}
	const gaps = attempts.slice(1).map((at, i) => at - attempts[i]!);
	expect(gaps[1]! > gaps[0]!).toBe(true);
	expect(gaps.every(gap => gap <= 5 * 60_000)).toBe(true);
	expect(gaps.at(-1)! >= 4 * 60_000).toBe(true);
});

test('opening a PR looks the repo up again even while polling backs off', async () => {
	let now = 0;
	let discoveries = 0;
	const provider = new GitHubProvider(
		async args => {
			if (args[0] !== 'repo') return makePrListResponse([]);
			discoveries++;
			if (discoveries === 1) throw new Error('gh auth expired');
			return 'owner/repo';
		},
		undefined,
		undefined,
		{now: () => now, linkedAt: () => 0},
	);
	await provider.getBulkRailStatus(['STA-1']);
	now += 1000;
	expect(await provider.getPRLink('STA-1')).toBe(null);
	expect(discoveries).toBe(2);
});

test('a PR linked after a failed lookup ends the polling backoff', async () => {
	let now = 0;
	let linkedAt = 0;
	let discoveries = 0;
	const provider = new GitHubProvider(
		async args => {
			if (args[0] !== 'repo') return makePrListResponse([]);
			discoveries++;
			if (discoveries === 1) throw new Error('gh auth expired');
			return 'owner/repo';
		},
		undefined,
		undefined,
		{now: () => now, linkedAt: () => linkedAt},
	);
	await provider.getBulkRailStatus(['STA-1']);
	now += 1000;
	await provider.getBulkRailStatus(['STA-1']);
	expect(discoveries).toBe(1);
	linkedAt = now;
	now += 1000;
	await provider.getBulkRailStatus(['STA-1']);
	expect(discoveries).toBe(2);
});

test('link lookup retains merged and follow-up PR search semantics', async () => {
	let query = '';
	const provider = new GitHubProvider(async args => {
		query = args.join(' ');
		return makePrListResponse([
			{number: 9, url: 'https://github.com/owner/repo/pull/9', changedFiles: 0},
		]);
	}, 'owner/repo');
	expect(await provider.getPRLink('STA-1')).toStrictEqual({
		number: 9,
		url: 'https://github.com/owner/repo/pull/9',
	});
	expect(query.includes('head:STA-1')).toBe(true);
	expect(query.includes('sort:updated-desc')).toBe(true);
	expect(query.includes('is:open')).toBe(false);
	expect(query.includes('headRefName:')).toBe(false);
});

test('link lookup propagates API failure', async () => {
	const provider = new GitHubProvider(async () => {
		throw new Error('offline');
	}, 'owner/repo');
	await rejectionOf(provider.getPRLink('STA-1')).then(error => {
		expect(error.message).toBe('offline');
	});
});

function makeGhResponse(
	aliases: Record<
		string,
		{
			number?: number;
			mergeable?: string;
			checkContexts?: Array<{
				__typename: string;
				status?: string;
				conclusion?: string | null;
				state?: string;
			}>;
			unresolvedThreads?: number;
		} | null
	>,
): string {
	const nodes: Record<string, unknown> = {};
	for (const [alias, data] of Object.entries(aliases)) {
		if (!data) {
			nodes[alias] = {nodes: []};
			continue;
		}

		const contextNodes = (data.checkContexts ?? []).map(ctx => {
			if (ctx.__typename === 'CheckRun') {
				return {
					__typename: 'CheckRun',
					status: ctx.status,
					conclusion: ctx.conclusion,
				};
			}

			return {__typename: 'StatusContext', state: ctx.state};
		});

		const threadNodes = Array.from(
			{length: data.unresolvedThreads ?? 0},
			() => ({isResolved: false}),
		);

		nodes[alias] = {
			nodes: [
				{
					number: data.number ?? 1,
					mergeable: data.mergeable ?? 'MERGEABLE',
					commits: {
						nodes: [
							{
								commit: {
									statusCheckRollup:
										contextNodes.length > 0
											? {contexts: {nodes: contextNodes}}
											: null,
								},
							},
						],
					},
					reviewThreads: {nodes: threadNodes},
				},
			],
		};
	}

	return JSON.stringify({data: nodes});
}

// ============================================================================
// getBulkRailStatus
// ============================================================================

test('getBulkRailStatus: empty issueKeys returns empty Map', async () => {
	const exec: GhExecutor = async () => {
		unreachable('executor should not be called for empty input');
		return '';
	};
	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus([]);
	expect(result.size).toBe(0);
});

test('getBulkRailStatus: no repo slug returns empty Map without calling executor', async () => {
	let called = false;
	const exec: GhExecutor = async () => {
		called = true;
		return '';
	};
	// null forces the "no slug" path — simulates running outside a GitHub repo
	const provider = new GitHubProvider(exec, null);
	const result = await provider.getBulkRailStatus(['STA-123']);
	expect(result.size).toBe(0);
	expect(called).toBe(false);
});

test('getBulkRailStatus: single issue with passing checks', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {
				number: 42,
				checkContexts: [
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS'},
				],
			},
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-123']);

	expect(result.size).toBe(1);
	const status = result.get('STA-123')!;
	expect(status.pipeline).toBe('passing');
	expect(status.unresolvedCommentCount).toBe(0);
	expect(status.prNumber).toBe(42);
	expect(status.hasConflict).toBe(false);
});

test('getBulkRailStatus: single issue with failing checks', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {
				checkContexts: [
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE'},
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS'},
				],
			},
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-555']);

	const status = result.get('STA-555')!;
	expect(status.pipeline).toBe('failing');
});

test('getBulkRailStatus: single issue with in-progress checks', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {
				checkContexts: [
					{__typename: 'CheckRun', status: 'IN_PROGRESS'},
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS'},
				],
			},
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-100']);

	expect(result.get('STA-100')!.pipeline).toBe('progressing_clean');
});

test('getBulkRailStatus: conflict detected', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {mergeable: 'CONFLICTING'},
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-200']);

	expect(result.get('STA-200')!.hasConflict).toBe(true);
});

test('getBulkRailStatus: unresolved comments counted', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {
				unresolvedThreads: 3,
				checkContexts: [
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS'},
				],
			},
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-300']);

	expect(result.get('STA-300')!.unresolvedCommentCount).toBe(3);
});

test('getBulkRailStatus: branch with no open PR returns pipeline null', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: null,
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-404']);

	const status = result.get('STA-404')!;
	expect(status.pipeline).toBe(null);
	expect(status.unresolvedCommentCount).toBe(0);
});

test('getBulkRailStatus: multiple issues, results mapped to correct keys', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {
				number: 10,
				checkContexts: [
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS'},
				],
			},
			pr1: {
				number: 20,
				checkContexts: [
					{__typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE'},
				],
			},
			pr2: null,
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-1', 'STA-2', 'STA-3']);

	expect(result.size).toBe(3);
	expect(result.get('STA-1')!.pipeline).toBe('passing');
	expect(result.get('STA-1')!.prNumber).toBe(10);
	expect(result.get('STA-2')!.pipeline).toBe('failing');
	expect(result.get('STA-2')!.prNumber).toBe(20);
	expect(result.get('STA-3')!.pipeline).toBe(null);
});

test('getBulkRailStatus: passes all branch names in single query', async () => {
	let capturedArgs: string[] = [];
	const exec: GhExecutor = async (args: string[]) => {
		capturedArgs = args;
		return makeGhResponse({pr0: null, pr1: null});
	};

	const provider = new GitHubProvider(exec, 'myorg/myrepo');
	await provider.getBulkRailStatus(['branch-a', 'branch-b']);

	// Should have made exactly one call
	expect(capturedArgs[0]).toBe('api');
	expect(capturedArgs[1]).toBe('graphql');

	// Query should contain both branch names inside aliased search() qualifiers
	const queryArg = capturedArgs.find(a => a.startsWith('query=')) ?? '';
	expect(queryArg.includes('pr0:')).toBe(true);
	expect(queryArg.includes('pr1:')).toBe(true);
	expect(queryArg.includes('head:branch-a')).toBe(true);
	expect(queryArg.includes('head:branch-b')).toBe(true);
});

test('getBulkRailStatus: total API failure returns empty Map', async () => {
	const exec: GhExecutor = async () => {
		throw new Error('gh: API rate limit exceeded');
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-999']);

	// Returns empty Map — caller keeps existing state
	expect(result.size).toBe(0);
});

test('getBulkRailStatus: partial GraphQL errors warn and still return available data', async () => {
	clearRecentErrors();

	const exec: GhExecutor = async () =>
		JSON.stringify({
			data: {
				pr0: {
					nodes: [
						{
							number: 42,
							mergeable: 'MERGEABLE',
							commits: {
								nodes: [
									{
										commit: {
											statusCheckRollup: {
												contexts: {
													nodes: [
														{
															__typename: 'CheckRun',
															status: 'COMPLETED',
															conclusion: 'SUCCESS',
														},
													],
												},
											},
										},
									},
								],
							},
							reviewThreads: {nodes: []},
						},
					],
				},
				pr1: {nodes: []}, // aliased field empty due to partial error
			},
			errors: [{message: 'Field-level permission denied for STA-2'}],
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-1', 'STA-2']);

	// Partial data is still used
	expect(result.size).toBe(2);
	expect(result.get('STA-1')!.pipeline).toBe('passing');
	expect(result.get('STA-1')!.prNumber).toBe(42);
	expect(result.get('STA-2')!.pipeline).toBe(null);

	// Warning was emitted for the errors field — the headline is a short,
	// stable string and the dynamic error bodies live in `entry.error`, so
	// one entry stays short however many aliases fail at once.
	const warnings = getRecentErrors().filter(
		e =>
			e.level === 'warn' &&
			e.message === 'Partial GraphQL errors in bulk rail status',
	);
	expect(warnings.length).toBe(1);
	expect(warnings[0]!.error!.includes('Field-level permission denied')).toBe(
		true,
	);
});

test('getBulkRailStatus: StatusContext nodes supported', async () => {
	const exec: GhExecutor = async () =>
		makeGhResponse({
			pr0: {
				checkContexts: [
					{__typename: 'StatusContext', state: 'SUCCESS'},
					{__typename: 'StatusContext', state: 'PENDING'},
				],
			},
		});

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.getBulkRailStatus(['STA-77']);

	expect(result.get('STA-77')!.pipeline).toBe('progressing_clean');
});

// ============================================================================
// checkIssueHasPRWithCommits
// ============================================================================

// Build the GraphQL response shape returned by checkIssueHasPRWithCommits' query.
function makePrListResponse(
	prs: Array<{number: number; url: string; changedFiles: number}>,
): string {
	return JSON.stringify({
		data: {search: {nodes: prs}},
	});
}

test('checkIssueHasPRWithCommits: open PR found returns hasPR true with url and number', async () => {
	let capturedArgs: string[] = [];
	const exec: GhExecutor = async (args: string[]) => {
		capturedArgs = args;
		return makePrListResponse([
			{
				number: 42,
				url: 'https://github.com/owner/repo/pull/42',
				changedFiles: 5,
			},
		]);
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.checkIssueHasPRWithCommits('STA-100');

	expect(result.hasPR).toBe(true);
	expect(result.hasCommits).toBe(true);
	expect(result.prNumber).toBe(42);
	expect(result.prUrl).toBe('https://github.com/owner/repo/pull/42');

	// Pin the gh invocation: GraphQL query inlines the branch name into a
	// `head:` search qualifier (prefix match) so follow-up branches resolve
	// from the parent issue key.
	expect(capturedArgs[0]).toBe('api');
	expect(capturedArgs[1]).toBe('graphql');
	const queryArg = capturedArgs.find(a => a.startsWith('query=')) ?? '';
	expect(queryArg.includes('search(')).toBe(true);
	expect(queryArg.includes('head:STA-100')).toBe(true);
});

test('checkIssueHasPRWithCommits: merged PR is found', async () => {
	// Simulate a branch whose only PR has already been merged. The GraphQL
	// query intentionally omits a `states:` filter so merged PRs still
	// surface; this test pins that behavior.
	const exec: GhExecutor = async () =>
		makePrListResponse([
			{
				number: 1092,
				url: 'https://github.com/owner/repo/pull/1092',
				changedFiles: 14,
			},
		]);

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.checkIssueHasPRWithCommits('STA-1078');

	expect(result.hasPR).toBe(true);
	expect(result.hasCommits).toBe(true);
	expect(result.prNumber).toBe(1092);
	expect(result.prUrl).toBe('https://github.com/owner/repo/pull/1092');
});

test('checkIssueHasPRWithCommits: no PR found returns hasPR false', async () => {
	const exec: GhExecutor = async () => makePrListResponse([]);

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.checkIssueHasPRWithCommits('STA-404');

	expect(result.hasPR).toBe(false);
	expect(result.hasCommits).toBe(false);
	expect(result.prNumber).toBe(undefined);
	expect(result.prUrl).toBe(undefined);
});

test('checkIssueHasPRWithCommits: PR with no changed files returns hasCommits false', async () => {
	const exec: GhExecutor = async () =>
		makePrListResponse([
			{
				number: 7,
				url: 'https://github.com/owner/repo/pull/7',
				changedFiles: 0,
			},
		]);

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.checkIssueHasPRWithCommits('STA-7');

	expect(result.hasPR).toBe(true);
	expect(result.hasCommits).toBe(false);
});

test('checkIssueHasPRWithCommits: executor throwing returns hasPR false', async () => {
	const exec: GhExecutor = async () => {
		throw new Error('gh: not authenticated');
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	const result = await provider.checkIssueHasPRWithCommits('STA-500');

	expect(result.hasPR).toBe(false);
	expect(result.hasCommits).toBe(false);
});

test('checkIssueHasPRWithCommits: no repo slug returns hasPR false without calling executor', async () => {
	let called = false;
	const exec: GhExecutor = async () => {
		called = true;
		return '';
	};
	// null forces the "no slug" path — simulates running outside a GitHub repo
	const provider = new GitHubProvider(exec, null);
	const result = await provider.checkIssueHasPRWithCommits('STA-100');

	expect(result.hasPR).toBe(false);
	expect(result.hasCommits).toBe(false);
	expect(called).toBe(false);
});

test('checkIssueHasPRWithCommits: query sorts results by updated-desc', async () => {
	// When a branch matches multiple PRs (e.g. a reused branch name where the
	// first PR was merged long ago and a new PR was just opened), the `g`
	// shortcut would jump to the oldest PR. GitHub's search defaults to
	// best-match ordering, so without an explicit sort we surface stale
	// PRs. The query must include `sort:updated-desc` so we open the PR the
	// user actually worked on most recently.
	let capturedArgs: string[] = [];
	const exec: GhExecutor = async (args: string[]) => {
		capturedArgs = args;
		return makePrListResponse([
			{
				number: 999,
				url: 'https://github.com/owner/repo/pull/999',
				changedFiles: 3,
			},
		]);
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	await provider.checkIssueHasPRWithCommits('STA-reused-branch');

	const queryArg = capturedArgs.find(a => a.startsWith('query=')) ?? '';
	expect(
		queryArg.includes('sort:updated-desc'),
		`expected query to include sort:updated-desc: ${queryArg}`,
	).toBe(true);
});

test('checkIssueHasPRWithCommits: query uses head: prefix so follow-up branches resolve', async () => {
	// Issues often spawn follow-up branches like X-FOLLOW-1 for incremental
	// PRs after the original lands. GraphQL `pullRequests(headRefName: X)`
	// is exact-match on branch name, so those follow-ups would be invisible
	// from the parent issue key. The query must use search's `head:X`
	// qualifier (tokenized prefix match) instead — and must NOT use the
	// exact-match `headRefName:` form.
	let capturedArgs: string[] = [];
	const exec: GhExecutor = async (args: string[]) => {
		capturedArgs = args;
		return makePrListResponse([]);
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	await provider.checkIssueHasPRWithCommits('STA-1079');

	const queryArg = capturedArgs.find(a => a.startsWith('query=')) ?? '';
	expect(
		queryArg.includes('search('),
		`expected GraphQL search() field: ${queryArg}`,
	).toBe(true);
	expect(
		queryArg.includes('head:STA-1079'),
		`expected head:STA-1079 qualifier: ${queryArg}`,
	).toBe(true);
	expect(
		queryArg.includes('headRefName:'),
		`expected no headRefName: (exact match) clause: ${queryArg}`,
	).toBe(false);
});

// ============================================================================
// getRailStatus / getBulkRailStatus — ordering
// ============================================================================

test('getRailStatus: query sorts results by updated-desc and uses head: prefix', async () => {
	// Rail status (pipeline, unresolved comments, merge conflict) must reflect
	// the most recently updated PR for a branch, not the oldest one (which is
	// often a long-ago merged reuse of the same branch name). It must also
	// use search's `head:X` prefix qualifier so follow-up branches resolve.
	let capturedArgs: string[] = [];
	const exec: GhExecutor = async (args: string[]) => {
		capturedArgs = args;
		return makeGhResponse({pr0: null});
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	await provider.getRailStatus('STA-branch-reuse');

	const queryArg = capturedArgs.find(a => a.startsWith('query=')) ?? '';
	expect(queryArg.includes('search(')).toBe(true);
	expect(queryArg.includes('head:STA-branch-reuse')).toBe(true);
	expect(queryArg.includes('is:open')).toBe(true);
	expect(queryArg.includes('sort:updated-desc')).toBe(true);
});

test('getBulkRailStatus: every aliased search sorts by updated-desc and uses head:', async () => {
	let capturedArgs: string[] = [];
	const exec: GhExecutor = async (args: string[]) => {
		capturedArgs = args;
		return makeGhResponse({pr0: null, pr1: null});
	};

	const provider = new GitHubProvider(exec, 'owner/repo');
	await provider.getBulkRailStatus(['STA-1', 'STA-2']);

	const queryArg = capturedArgs.find(a => a.startsWith('query=')) ?? '';
	// Each aliased search() must independently sort + use head: — matching
	// the substrings twice guarantees we didn't only fix the first alias.
	const sortOccurrences = queryArg.split('sort:updated-desc').length - 1;
	expect(
		sortOccurrences,
		`expected sort:updated-desc in both aliased queries, found ${sortOccurrences}: ${queryArg}`,
	).toBe(2);
	expect(queryArg.includes('head:STA-1')).toBe(true);
	expect(queryArg.includes('head:STA-2')).toBe(true);
});

test('a failed repo lookup warns once, not on every poll during its backoff', async () => {
	clearRecentErrors();
	let now = 0;
	const provider = new GitHubProvider(
		async () => {
			throw new Error('offline');
		},
		undefined,
		undefined,
		{now: () => now, linkedAt: () => 0},
	);
	for (; now < 20_000; now += 5000) {
		await provider.getBulkRailStatus(['STA-1']);
	}

	const warnings = getRecentErrors().filter(
		e => e.message === 'Failed to discover GitHub repository',
	);
	expect(warnings.length).toBe(1);
});

test('a repo lookup that keeps failing warns once for the whole run of failures', async () => {
	clearRecentErrors();
	let now = 0;
	const provider = new GitHubProvider(
		async () => {
			throw new Error('gh: command not found');
		},
		undefined,
		undefined,
		{now: () => now, linkedAt: () => 0},
	);
	for (; now < 30 * 60_000; now += 60_000) {
		await provider.getBulkRailStatus(['STA-1']);
	}

	const warnings = getRecentErrors().filter(
		e => e.message === 'Failed to discover GitHub repository',
	);
	expect(warnings.length).toBe(1);
});

test('the repo web URL is built from the repo slug', async () => {
	const provider = new GitHubProvider(async () => {
		unreachable('a known slug needs no gh call');
	}, 'org/repo');
	expect(await provider.getRepoWebUrl()).toBe('https://github.com/org/repo');
});

test('a folder that is not a GitHub repo has no repo web URL', async () => {
	const provider = new GitHubProvider(async () => {
		unreachable('a known slug needs no gh call');
	}, null);
	expect(await provider.getRepoWebUrl()).toBeNull();
});

test('the repo web URL lookup runs again while polling backs off', async () => {
	let fail = true;
	const provider = new GitHubProvider(async () => {
		if (fail) throw new Error('gh unavailable');
		return 'org/repo\n';
	});
	await provider.getRailStatus('STA-1');
	fail = false;
	expect(await provider.getRepoWebUrl()).toBe('https://github.com/org/repo');
});
