import {expect, test} from 'bun:test';
import {workspaceTitleRuns} from './workspace-title.ts';

const title = (header: Parameters<typeof workspaceTitleRuns>[0]) =>
	workspaceTitleRuns(header)
		.map(run => run.text)
		.join('');

test('a rail asked to run without panes names only its repo', () => {
	expect(title({repoName: 'repo', isStandalone: false, errorCount: 0})).toBe(
		'🍝 repo',
	);
});

test('a rail whose panes could not be laid out says it runs standalone', () => {
	expect(title({repoName: 'repo', isStandalone: true, errorCount: 2})).toBe(
		'🍝 repo · Standalone · ✗ 2 (e)',
	);
});
