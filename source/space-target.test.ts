import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {
	callerSpace,
	dropOthersEnv,
	NoTargetSpaceError,
	readCheckout,
	resolveTargetSpace,
	type GitRevParse,
} from './space-target.ts';
import {newSpaceIdentity} from './space-identity.ts';
import {sessionEnv} from './spawn-env.ts';
import {stateDaosByRepo} from './state-daos.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {testState} from '../test/helpers/state.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';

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
		await rejectionOf(resolveTargetSpace({env, resolve}), NoTargetSpaceError);
	}
});

const checkout = {repoName: 'repo', repoRoot: '/w/repo', mainRoot: '/w/repo'};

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

/** `git rev-parse` answering as git does in a checkout of /r/app, or a bare /r/app.git. */
const revParseIn =
	(where: {toplevel?: string; commonDir: string}): GitRevParse =>
	flags => {
		if (flags.includes('--show-toplevel'))
			return where.toplevel ? `${where.commonDir}\n${where.toplevel}` : null;
		return where.commonDir;
	};

test('a linked worktree is named for its main checkout and keeps its own root', () => {
	expect(
		readCheckout(
			{},
			revParseIn({commonDir: '/r/app/.git', toplevel: '/w/app/STA-1'}),
		),
	).toStrictEqual({
		kind: 'checkout',
		checkout: {repoName: 'app', repoRoot: '/w/app/STA-1', mainRoot: '/r/app'},
	});
});

test('the main checkout is its own main root', () => {
	expect(
		readCheckout(
			{},
			revParseIn({commonDir: '/r/app/.git/', toplevel: '/r/app'}),
		),
	).toStrictEqual({
		kind: 'checkout',
		checkout: {repoName: 'app', repoRoot: '/r/app', mainRoot: '/r/app'},
	});
});

test('PAPPARDELLE_MAIN_REPO_ROOT names the main checkout for a workspace', () => {
	const lookup = readCheckout(
		{PAPPARDELLE_MAIN_REPO_ROOT: '/elsewhere/app'},
		revParseIn({commonDir: '/r/app/.git', toplevel: '/w/app/STA-1'}),
	);
	expect(lookup.kind === 'checkout' && lookup.checkout.mainRoot).toBe(
		'/elsewhere/app',
	);
});

test('a bare repository has a name and a main root but no checkout', () => {
	expect(readCheckout({}, revParseIn({commonDir: '/r/app.git'})).kind).toBe(
		'bare',
	);
});

test('outside git there is no repo', () => {
	expect(readCheckout({}, () => null)).toStrictEqual({kind: 'not-in-a-repo'});
});

/**
 * `repo` and `other`, each with a main checkout and an open space, and
 * partner `bot` in `repo`. The directories are real; git is not asked.
 */
async function twoRepos() {
	const root = tempDir('papp-others-');
	const {stateDir} = await testState();
	const daos = stateDaosByRepo({stateDir, home: root, mainRoot: () => root});
	const at = (...parts: string[]) => {
		const directory = path.join(root, ...parts);
		fs.mkdirSync(directory, {recursive: true});
		return directory;
	};

	const record = async (repo: string, key: string, worktreePath: string) => {
		const {spaceIdentities, registry} = daos(repo);
		await spaceIdentities.record(
			newSpaceIdentity({repo, key, worktreePath, socket: 's'}),
		);
		if (key !== 'main') await registry.add(key);
	};
	await record('repo', 'main', at('repo'));
	await daos('repo').spaceIdentities.record(
		newSpaceIdentity({
			repo: 'repo',
			key: 'bot',
			worktreePath: at('repo'),
			socket: 's',
		}),
	);
	await record('repo', 'STA-1', at('trees', 'STA-1'));
	await record('repo', 'STA-2', at('trees', 'STA-2'));
	await record('other', 'main', at('repo', 'other'));
	const all = (key: string): NodeJS.ProcessEnv => ({
		...sessionEnv(key, 'repo', at('repo'), 'rex'),
		HOME: '/home/me',
	});
	/** What is left of `key`'s environment for a server started in `cwd`. */
	const left = async (key: string, cwd: string, repoName = 'repo') => {
		const env = all(key);
		await dropOthersEnv({
			env,
			cwd,
			checkout: {
				kind: 'checkout',
				checkout: {repoName, repoRoot: cwd, mainRoot: '/from-git'},
			},
			identities: repo => daos(repo).spaceIdentities,
		});
		return env;
	};

	return {at, record, left, all};
}

test("another space's environment is dropped where a space or main is recorded", async () => {
	const {at, left} = await twoRepos();
	const dropped = {
		PAPPARDELLE_MAIN_REPO_ROOT: '/from-git',
		PAPPARDELLE_BACKEND: 'rex',
		HOME: '/home/me',
	};
	expect(await left('STA-1', at('trees', 'STA-2'))).toStrictEqual(dropped);
	expect(await left('STA-1', at('repo', 'src'))).toStrictEqual(dropped);
	expect(await left('main', at('trees', 'STA-1'))).toStrictEqual(dropped);
	expect(await left('bot', at('trees', 'STA-1'))).toStrictEqual(dropped);
});

test("another repo's environment is dropped with its backend, also in a repo nested in its main checkout", async () => {
	const {at, left} = await twoRepos();
	const dropped = {
		PAPPARDELLE_MAIN_REPO_ROOT: '/from-git',
		HOME: '/home/me',
	};
	const nested = at('repo', 'other');
	for (const key of ['STA-1', 'main'])
		expect(await left(key, nested, 'other')).toStrictEqual(dropped);
	expect(await left('STA-1', at('elsewhere'), 'elsewhere')).toStrictEqual(
		dropped,
	);
});

test('a session in its own worktree keeps its environment, a partner in the main checkout too', async () => {
	const {at, left, all} = await twoRepos();
	expect(await left('STA-1', at('trees', 'STA-1', 'src'))).toStrictEqual(
		all('STA-1'),
	);
	expect(await left('main', at('repo'))).toStrictEqual(all('main'));
	expect(await left('bot', at('repo'))).toStrictEqual(all('bot'));
});

test('an attach partner keeps its name in a repo of its own, one with a main of its own too', async () => {
	const {at, record, left, all} = await twoRepos();
	const own = at('bots', 'bot');
	expect(await left('bot', own, 'bot')).toStrictEqual(all('bot'));

	await record('bot', 'main', own);
	expect(await left('bot', own, 'bot')).toStrictEqual(all('bot'));
});

test('a space keeps its helpers and the child repos in its worktree, one with a main of its own too', async () => {
	const {at, record, left, all} = await twoRepos();
	expect(await left('STA-1', at('by-hand'))).toStrictEqual(all('STA-1'));
	const child = at('trees', 'STA-1', 'child');
	at('trees', 'STA-1', 'child', '.git');
	expect(await left('STA-1', child, 'child')).toStrictEqual(all('STA-1'));

	await record('child', 'main', child);
	expect(await left('STA-1', child, 'child')).toStrictEqual(all('STA-1'));
});

test("a name with no stored identity is kept in its repo and dropped in another repo's main", async () => {
	const {at, left, all} = await twoRepos();
	expect(await left('crabby', at('repo'))).toStrictEqual(all('crabby'));
	expect(await left('crabby', at('repo', 'other'), 'other')).not.toHaveProperty(
		'PAPPARDELLE_SPACE',
	);
});
