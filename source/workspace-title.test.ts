import {expect, test} from 'bun:test';
import {workspaceTitleRuns} from './workspace-title.ts';

const title = (header: Parameters<typeof workspaceTitleRuns>[0]) =>
	workspaceTitleRuns(header)
		.map(run => run.text)
		.join('');

test('a rail asked to run without panes names only its repo', () => {
	expect(
		title({
			repoName: 'repo',
			isStandalone: false,
			errorCount: 0,
			noticeCount: 0,
		}),
	).toBe('🍝 repo');
});

test('a rail whose panes could not be laid out says it runs standalone', () => {
	expect(
		title({
			repoName: 'repo',
			isStandalone: true,
			errorCount: 2,
			noticeCount: 0,
		}),
	).toBe('🍝 repo · Standalone · ✗ 2 (e)');
});

test('a notice is counted apart from the errors', () => {
	expect(
		title({
			repoName: 'repo',
			isStandalone: false,
			errorCount: 0,
			noticeCount: 1,
		}),
	).toBe('🍝 repo · ℹ 1 (e)');
	expect(
		title({
			repoName: 'repo',
			isStandalone: false,
			errorCount: 2,
			noticeCount: 1,
		}),
	).toBe('🍝 repo · ✗ 2 · ℹ 1 (e)');
});
