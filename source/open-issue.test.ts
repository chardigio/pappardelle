import {test, expect} from 'bun:test';
import {openIssueForKey} from './open-issue.ts';

const urlTracker = {
	buildIssueUrl: (issueKey: string) => `https://example.test/${issueKey}`,
};

test('a tracker that shows issues in place is used instead of the browser', async () => {
	const opened: string[] = [];
	const shown: string[] = [];

	const result = await openIssueForKey('bd-a1b2', {
		popupAvailable: true,
		createTracker: () => ({
			...urlTracker,
			openIssue(issueKey: string) {
				shown.push(issueKey);
			},
		}),
		openUrl: (url: string) => opened.push(url),
	});

	expect(shown).toStrictEqual(['bd-a1b2']);
	expect(opened).toStrictEqual([]);
	expect(result).toStrictEqual({ok: true, message: 'Showing bd-a1b2'});
});

test('an in-place tracker with no popup to show in reports it without falling back to the browser', async () => {
	const opened: string[] = [];
	const shown: string[] = [];

	const result = await openIssueForKey('bd-a1b2', {
		popupAvailable: false,
		createTracker: () => ({
			...urlTracker,
			openIssue(issueKey: string) {
				shown.push(issueKey);
			},
		}),
		openUrl: (url: string) => opened.push(url),
	});

	expect(opened).toStrictEqual([]);
	expect(shown).toStrictEqual([]);
	expect(result).toStrictEqual({
		ok: false,
		message: 'Cannot show issue outside tmux',
	});
});

test('a tracker with a web UI opens the issue URL', async () => {
	const opened: string[] = [];

	const result = await openIssueForKey('STA-123', {
		popupAvailable: true,
		createTracker: () => urlTracker,
		openUrl: (url: string) => opened.push(url),
	});

	expect(opened).toStrictEqual(['https://example.test/STA-123']);
	expect(result).toStrictEqual({ok: true, message: 'Opened STA-123'});
});

test('a tracker that cannot be constructed fails without throwing', async () => {
	const result = await openIssueForKey('STA-123', {
		popupAvailable: true,
		createTracker() {
			throw new Error('no tracker configured');
		},
	});

	expect(result).toStrictEqual({ok: false, message: 'Failed to look up issue'});
});

test('a URL that cannot be built fails without throwing', async () => {
	const result = await openIssueForKey('STA-123', {
		popupAvailable: true,
		createTracker: () => ({
			buildIssueUrl() {
				throw new Error('no base_url');
			},
		}),
		openUrl: () => undefined,
	});

	expect(result).toStrictEqual({ok: false, message: 'Failed to look up issue'});
});
