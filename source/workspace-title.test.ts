import {expect, test} from 'bun:test';
import {terminalColor} from './tui-style.ts';
import {diagnosticsBadgeRuns, workspaceTitleRuns} from './workspace-title.ts';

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

const badge = (header: Parameters<typeof diagnosticsBadgeRuns>[0]) =>
	diagnosticsBadgeRuns(header)
		.map(run => run.text)
		.join('');

test('a rail with nothing wrong shows no badge', () => {
	expect(
		diagnosticsBadgeRuns({isStandalone: false, errorCount: 0, noticeCount: 0}),
	).toEqual([]);
});

test('the badge spells out the errors in red', () => {
	const runs = diagnosticsBadgeRuns({
		isStandalone: false,
		errorCount: 2,
		noticeCount: 0,
	});
	expect(badge({isStandalone: false, errorCount: 2, noticeCount: 0})).toBe(
		'2 errors (e)',
	);
	expect(runs[0]!.fg).toEqual(terminalColor('red'));
	expect(badge({isStandalone: false, errorCount: 1, noticeCount: 0})).toBe(
		'1 error (e)',
	);
});

test('the badge lists every state, and is yellow with no errors', () => {
	expect(badge({isStandalone: true, errorCount: 2, noticeCount: 1})).toBe(
		'Standalone · 2 errors · 1 notice (e)',
	);
	const runs = diagnosticsBadgeRuns({
		isStandalone: false,
		errorCount: 0,
		noticeCount: 3,
	});
	expect(runs.map(run => run.text).join('')).toBe('3 notices (e)');
	expect(runs[0]!.fg).toEqual(terminalColor('yellow'));
});
