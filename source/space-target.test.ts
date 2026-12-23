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
import {recordPartnerIdentities} from './partner-agents.ts';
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
	const startTui = async (mainRoot: string) => {
		const {spaceIdentities} = daos('repo');
		const move = async (identity: ReturnType<typeof newSpaceIdentity>) =>
			spaceIdentities.moveWithMain(identity);
		const main = {repo: 'repo', key: 'main', worktreePath: mainRoot};
		await move(newSpaceIdentity({...main, socket: 's'}));
		await recordPartnerIdentities(
			move,
			{agents: {bot: {}}},
			{repo: 'repo', mainRoot, socket: 's'},
		);
	};

	await startTui(at('repo'));
	await record('repo', 'STA-1', at('trees', 'STA-1'));
	await record('repo', 'STA-2', at('trees', 'STA-2'));
	await record('other', 'main', at('repo', 'other'));
	/** What is left of `key`'s environment for a server started in `cwd`. */
	const left = async (key: string, cwd: string, repoName = 'repo') => {
		const env: NodeJS.ProcessEnv = {
			...sessionEnv(key, 'repo', at('repo'), 'rex'),
			HOME: '/home/me',
		};
		await dropOthersEnv({
			env,
			cwd,
			checkout: {
				kind: 'checkout',
				checkout: {repoName, repoRoot: cwd, mainRoot: cwd},
			},
			identities: repo => daos(repo).spaceIdentities,
		});
		return env;
	};

	const all = (key: string) => ({
		...sessionEnv(key, 'repo', at('repo'), 'rex'),
		HOME: '/home/me',
	});
	return {at, startTui, left, all};
}

test("another space's environment is dropped where a space or main is recorded", async () => {
	const {at, left} = await twoRepos();
	const dropped = {PAPPARDELLE_BACKEND: 'rex', HOME: '/home/me'};
	expect(await left('STA-1', at('trees', 'STA-2'))).toStrictEqual(dropped);
	expect(await left('STA-1', at('repo', 'src'))).toStrictEqual(dropped);
	expect(await left('main', at('trees', 'STA-1'))).toStrictEqual(dropped);
	expect(await left('bot', at('trees', 'STA-1'))).toStrictEqual(dropped);
});

test("another repo's environment is dropped with its backend, also in a repo nested in its main checkout", async () => {
	const {at, left} = await twoRepos();
	const nested = at('repo', 'other');
	for (const key of ['STA-1', 'main', 'bot'])
		expect(await left(key, nested, 'other')).toStrictEqual({HOME: '/home/me'});
	expect(await left('STA-1', at('elsewhere'), 'elsewhere')).toStrictEqual({
		HOME: '/home/me',
	});
});

test('a session in its own worktree keeps its environment, a partner in the main checkout too', async () => {
	const {at, left, all} = await twoRepos();
	expect(await left('STA-1', at('trees', 'STA-1', 'src'))).toStrictEqual(
		all('STA-1'),
	);
	expect(await left('main', at('repo'))).toStrictEqual(all('main'));
	expect(await left('bot', at('repo'))).toStrictEqual(all('bot'));
});

test('a partner keeps its name in a main checkout that moved', async () => {
	const {at, startTui, left} = await twoRepos();
	await startTui(at('moved', 'repo'));
	expect(await left('bot', at('moved', 'repo'))).toMatchObject({
		PAPPARDELLE_SPACE: 'bot',
	});
});

test('where nobody is recorded, a space keeps its helpers and the child repos in its worktree', async () => {
	const {at, left, all} = await twoRepos();
	expect(await left('STA-1', at('by-hand'))).toStrictEqual(all('STA-1'));
	const child = at('trees', 'STA-1', 'child');
	at('trees', 'STA-1', 'child', '.git');
	expect(await left('STA-1', child, 'child')).toStrictEqual(all('STA-1'));
});

test('a name with no stored identity is kept', async () => {
	const {at, left, all} = await twoRepos();
	expect(await left('crabby', at('repo'))).toStrictEqual(all('crabby'));
});
