import {test, expect} from 'bun:test';
import {
	callerSpace,
	NoTargetSpaceError,
	resolveTargetSpace,
} from './space-target.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';

const resolve = async (raw: string) => `resolved:${raw}`;

test('--space resolves like a typed issue key', async () => {
	expect(
		await resolveTargetSpace({
			flag: '696',
			env: {PAPPARDELLE_SPACE: 'STA-1'},
			resolve,
		}),
	).toBe('resolved:696');
});

test('PAPPARDELLE_SPACE is the exact key and is not normalized', async () => {
	expect(
		await resolveTargetSpace({env: {PAPPARDELLE_SPACE: 'DEMO-2'}, resolve}),
	).toBe('DEMO-2');
});

test('with neither, the caller is told it is not in a workspace', async () => {
	for (const env of [{}, {PAPPARDELLE_SPACE: ' '}]) {
		// eslint-disable-next-line no-await-in-loop
		await rejectionOf(resolveTargetSpace({env, resolve}), NoTargetSpaceError);
	}
});

const checkout = {repoName: 'repo', mainRoot: '/w/repo'};

/** Identities in which every path is in `key`'s worktree. */
const allIn = (key: string) => () => ({
	atPath: async () => ({
		kind: 'identity' as const,
		identity: {
			repo: 'repo',
			key,
			worktreePath: '/w',
			tmux: {socket: 's', agentSession: 'a', companionSession: 'c'},
		},
	}),
});

test('PAPPARDELLE_SPACE names the space wherever the caller runs', async () => {
	expect(
		await callerSpace({
			env: {PAPPARDELLE_SPACE: 'STA-9'},
			cwd: '/w',
			checkout: {kind: 'checkout', checkout},
			identities: allIn('STA-1'),
		}),
	).toStrictEqual({kind: 'env', key: 'STA-9'});
});

test('outside a git checkout only PAPPARDELLE_SPACE names a space', async () => {
	const options = {
		cwd: '/w',
		checkout: {kind: 'not-in-a-repo'} as const,
		identities: allIn('STA-1'),
	};
	expect(await callerSpace({...options, env: {}})).toStrictEqual({
		kind: 'none',
	});
	expect(
		await callerSpace({...options, env: {PAPPARDELLE_SPACE: 'STA-1'}}),
	).toStrictEqual({
		kind: 'env',
		key: 'STA-1',
	});
});
