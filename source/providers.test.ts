import {test, expect} from 'bun:test';
import {testState} from '../test/helpers/state.ts';
import {trackerIssue} from '../test/helpers/space-fixtures.ts';
import {
	createProviders,
	recordIssueTitles,
	type IssueTrackerConfig,
	type TrackerProviderName,
	type VcsProviderName,
} from './providers/index.ts';
import {IssueReads} from './tracker.ts';

const tracker = (issue_tracker?: IssueTrackerConfig) =>
	createProviders({issue_tracker}).tracker;

// ============================================================================
// Factory
// ============================================================================

test('the tracker is Linear when the settings name none', () => {
	expect(tracker().name).toBe('linear');
});

for (const [config, name] of [
	[{provider: 'linear'}, 'linear'],
	[{provider: 'jira', base_url: 'https://mycompany.atlassian.net'}, 'jira'],
	[{provider: 'beads'}, 'beads'],
] satisfies Array<[IssueTrackerConfig, TrackerProviderName]>) {
	test(`issue_tracker ${config.provider} builds the ${name} tracker`, () => {
		expect(tracker(config).name).toBe(name);
	});
}

test('a Jira tracker needs a base_url', () => {
	expect(() => tracker({provider: 'jira'})).toThrow(/base_url is required/);
});

test('an unknown tracker provider throws', () => {
	expect(() => tracker({provider: 'unknown' as TrackerProviderName})).toThrow(
		/Unknown issue tracker provider/,
	);
});

test('the VCS host is GitHub when the settings name none', () => {
	expect(createProviders({}).vcs.name).toBe('github');
});

test('vcs_host gitlab builds the GitLab host', () => {
	expect(createProviders({vcs_host: {provider: 'gitlab'}}).vcs.name).toBe(
		'gitlab',
	);
});

test('an unknown VCS host provider throws', () => {
	expect(() =>
		createProviders({vcs_host: {provider: 'unknown' as VcsProviderName}}),
	).toThrow(/Unknown VCS host provider/);
});

// The rail follows a branch recorded by link-pr only through the discovery
// it is built with, whichever host the config selects.
for (const provider of ['github', 'gitlab'] as const) {
	test(`the ${provider} host finds workspace repositories with the discovery it was built with`, async () => {
		const asked: string[] = [];
		const {vcs} = createProviders(
			{vcs_host: {provider}},
			{
				async workspaceDiscovery(directory, _host, spaceKey) {
					asked.push(`${spaceKey} ${directory}`);
					return [];
				},
			},
		);
		await vcs.getBulkRailStatus(['KEY-1'], new Map([['KEY-1', '/workspace']]));
		expect(asked).toStrictEqual(['KEY-1 /workspace']);
	});
}

// A tracker knows the color of a state no open issue is in only from the
// colors kept between runs.
for (const config of [
	{provider: 'linear'},
	{provider: 'jira', base_url: 'https://example.com'},
	{provider: 'beads'},
] satisfies IssueTrackerConfig[]) {
	test(`the ${config.provider} tracker loads the stored state colors`, () => {
		const {tracker} = createProviders(
			{issue_tracker: config},
			{
				stateColors: {
					load: () => ({'Stored State': '#123456'}),
					async set() {},
				},
			},
		);
		expect(tracker.getWorkflowStateColor('Stored State')).toBe('#123456');
	});
}

// ============================================================================
// Issue titles
// ============================================================================

// The rail reads every space's issue on each refresh, so an unchanged title
// must not rewrite the space's state.
test('a title read from the tracker is stored when it changed, and a failed read stores nothing', async () => {
	let now = 0;
	const {
		daos: {spaceState},
	} = await testState({clock: () => new Date(now)});

	await recordIssueTitles(spaceState, [
		['STA-1', trackerIssue({title: 'First'})],
		['STA-2', null],
	]);
	const first = spaceState.read('STA-1');
	expect(first?.issueTitle).toBe('First');
	expect(spaceState.read('STA-2')).toBe(null);

	now = 1000;
	await recordIssueTitles(spaceState, [
		['STA-1', trackerIssue({title: 'First'})],
	]);
	await recordIssueTitles(spaceState, [['STA-1', null]]);
	expect(spaceState.read('STA-1')).toStrictEqual(first);

	await recordIssueTitles(spaceState, [
		['STA-1', trackerIssue({title: 'Renamed'})],
	]);
	expect(spaceState.read('STA-1')).toMatchObject({
		issueTitle: 'Renamed',
		updatedAt: new Date(1000).toISOString(),
	});
});

// ============================================================================
// Claiming
// ============================================================================

test('only beads advertises claimIssue', () => {
	// Regression: an unconditional `bd update --claim` at the call site fired
	// for Linear and Jira keys too, handing a remote tracker's key to a local
	// database. Capability lives on the provider so the call site cannot guess.
	expect(tracker({provider: 'beads'}).claimIssue).toBeTruthy();
	expect(tracker({provider: 'linear'}).claimIssue).toBeFalsy();
	expect(
		tracker({provider: 'jira', base_url: 'https://example.com'}).claimIssue,
	).toBeFalsy();
});

test('claiming on a tracker without it resolves false', async () => {
	const {
		daos: {spaceState},
	} = await testState();
	const issues = new IssueReads(tracker({provider: 'linear'}), spaceState);
	expect(await issues.claimIssue('STA-1234')).toBe(false);
});
