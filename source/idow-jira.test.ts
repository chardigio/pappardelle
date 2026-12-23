import {test, expect} from 'bun:test';
import {setup, useJira} from '../test/helpers/idow-fixture.ts';

/** The value an argv gives a flag. */
const flag = (args: string[] | undefined, name: string) =>
	args?.[args.indexOf(name) + 1];

for (const [name, teamPrefix, key] of [
	['takes team_prefix, uppercased', 'eng', 'ENG-7'],
	['takes STA when the config sets no team_prefix', undefined, 'STA-7'],
] as const) {
	test(`a bare issue number ${name}`, async () => {
		const fixture = setup();
		const {acliCalls} = useJira(fixture, {team_prefix: teamPrefix});
		await fixture.run({input: '7'});
		expect(acliCalls().map(args => args.slice(0, 4))).toStrictEqual([
			['jira', 'workitem', 'view', key],
		]);
	});
}

for (const [name, profile, project, type] of [
	[
		"its profile's team_prefix and jira.issue_type",
		{team_prefix: 'ops', jira: {issue_type: 'Bug'}},
		'OPS',
		'Bug',
	],
	['the top-level ones when its profile has none', {}, 'ENG', 'Story'],
] as const) {
	test(`a new issue is filed with ${name}`, async () => {
		const fixture = setup();
		const {acliCalls} = useJira(fixture, {
			team_prefix: 'eng',
			issue_tracker: {
				provider: 'jira',
				base_url: 'https://example.atlassian.net',
				default_issue_type: 'Story',
			},
			profiles: {dev: {display_name: 'Dev', ...profile}},
		});
		await fixture.run({input: 'Make workspace startup faster'});
		const [create, ...rest] = acliCalls();
		expect(rest).toStrictEqual([]);
		expect(create?.slice(0, 3)).toStrictEqual(['jira', 'workitem', 'create']);
		expect(flag(create, '--project')).toBe(project);
		expect(flag(create, '--type')).toBe(type);
	});
}
