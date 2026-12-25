import {test, expect, beforeAll, afterAll} from 'bun:test';
import {unreachable} from '../test/helpers/unreachable.ts';
import {tearDownSpace} from './space-utils.ts';
import {innerKillSession, killSpaceSessions, innerTmuxArgs} from './tmux.ts';
import {testTmuxSpaces, type TestTmuxState} from '../test/helpers/state.ts';
import {tmuxResult} from './tmux-result.ts';
import {
	answering,
	NOT_FOUND,
	tmuxRefused,
} from '../test/helpers/process-outcome.ts';

const stateTeardowns: Array<() => unknown> = [];
let state: TestTmuxState;
beforeAll(async () => {
	state = await testTmuxSpaces('fixture', ['A'], fn => stateTeardowns.push(fn));
});
afterAll(async () => {
	for (const step of stateTeardowns.reverse()) await step();
});

test('kill targets exact inner sessions without probing first', async () => {
	const calls: string[][] = [];
	expect(
		await innerKillSession(
			'claude-repo-A',
			'pappardelle_inner',
			answering(async args => {
				calls.push(args);
				return '';
			}),
		),
	).toEqual({kind: 'killed'});
	expect(calls).toStrictEqual([
		innerTmuxArgs(
			['kill-session', '-t', '=claude-repo-A:'],
			'pappardelle_inner',
		),
	]);
});

for (const stderr of [
	"can't find session: claude-repo-A",
	'no server running on /tmp/test-socket',
	'error connecting to /tmp/test-socket (No such file or directory)',
	'server exited unexpectedly',
	'no current target',
]) {
	test(`already absent sessions close successfully: ${stderr}`, async () => {
		expect(
			await innerKillSession('claude-repo-A', 'pappardelle_inner', async () =>
				tmuxRefused(stderr),
			),
		).toEqual({kind: 'killed'});
	});
}

for (const [name, result, kind] of [
	['missing tmux', tmuxResult(NOT_FOUND), 'unavailable'],
	[
		'permission denied',
		tmuxRefused('error connecting to /tmp/socket (Permission denied)'),
		'failed',
	],
	[
		'timed out',
		tmuxResult({
			kind: 'timed-out',
			timeoutMs: 5000,
			stdout: '',
			stderr: "can't find session: A",
		}),
		'unavailable',
	],
] as const) {
	test(`real kill failures are reported: ${name}`, async () => {
		const killed = await innerKillSession(
			'claude-repo-A',
			'pappardelle_inner',
			async () => result,
		);
		expect(killed.kind).toBe(kind);
	});
}

test('a failed session kill does not schedule simulator cleanup', async () => {
	const calls: string[][] = [];
	const result = await tearDownSpace('A', {
		async markClosing() {},
		async reopen() {},
		async killSpaceSessions(key) {
			return killSpaceSessions(state.spaces, key, {
				run: answering(async args => {
					calls.push(args);
					if (args.includes('=companion-fixture-A:'))
						return tmuxRefused('kill failed');
					return '';
				}),
			});
		},
		removeSpace() {
			unreachable('failed kill must remain registered');
		},
		onKillFailure() {},
		async cleanup() {
			unreachable('workspace is still open');
			return true;
		},
	});
	expect(result.outcome).toBe('kill-failed');
	// The companion's splits are listed first, then the companion is killed.
	expect(calls.length).toBe(2);
	expect(calls[0]!.includes('list-sessions')).toBe(true);
	expect(calls[1]!.includes('=companion-fixture-A:')).toBe(true);
});

test('successful session close returns while simulator cleanup is still pending', async () => {
	let finish = (_success: boolean) => {};
	const cleaning = new Promise<boolean>(resolve => {
		finish = resolve;
	});
	let started = false;
	const result = await tearDownSpace('A', {
		async markClosing() {},
		async reopen() {},
		async killSpaceSessions() {
			return {kind: 'killed'};
		},
		async removeSpace() {
			await Promise.resolve();
		},
		onKillFailure() {
			unreachable('kill should succeed');
		},
		async cleanup() {
			started = true;
			return cleaning;
		},
	});
	expect(result.outcome).toBe('closed');
	expect(started).toBe(true);
	finish(false);
	await cleaning;
});

test('simulator cleanup rejection is nonfatal to session close', async () => {
	const result = await tearDownSpace('A', {
		async markClosing() {},
		async reopen() {},
		async killSpaceSessions() {
			return {kind: 'killed'};
		},
		removeSpace() {},
		onKillFailure() {
			unreachable('kill should succeed');
		},
		async cleanup() {
			throw new Error('xcrun failed');
		},
	});
	expect(result.outcome).toBe('closed');
});
