import path from 'node:path';
import {NotInGitRepoError} from './config-errors.ts';
import {sameFile} from './same-file.ts';
import {
	isUnderWorktree,
	type SpaceIdentityDao,
	type SpaceIdentityLookup,
} from './space-identity.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {runProcessSync, succeeded} from './subprocess.ts';
import {callerFromEnv} from './supervise-log.ts';

export class NoTargetSpaceError extends Error {
	constructor() {
		super('Not in a Pappardelle workspace; pass --space KEY');
	}
}

/**
 * The space a companion verb acts on: --space when given, else the space
 * this process runs in. A --space value is typed by hand, so it resolves like
 * any issue key (`696` gains the team prefix). PAPPARDELLE_SPACE is already
 * the exact key and is used as is. The main space has no PAPPARDELLE_SPACE,
 * so it is only reachable with --space main.
 */
export async function resolveTargetSpace(options: {
	flag?: string;
	env: NodeJS.ProcessEnv;
	resolve: (raw: string) => Promise<string>;
}): Promise<string> {
	if (options.flag?.trim()) return options.resolve(options.flag);
	const own = options.env['PAPPARDELLE_SPACE']?.trim();
	if (!own) throw new NoTargetSpaceError();
	return own;
}

/**
 * A git checkout: the root of its working tree, which inside a linked
 * worktree is the worktree itself, the root of its main checkout, and the
 * name of the repo they belong to.
 */
export type Checkout = {repoName: string; repoRoot: string; mainRoot: string};

/** The repo a process runs for, and its main checkout when the process runs in it. */
export type RepoOfProcess = Pick<Checkout, 'repoName'> &
	Partial<Pick<Checkout, 'mainRoot'>>;

/** Where the process runs: a checkout, a bare repository, which has no working tree, or outside git. */
export type CheckoutLookup =
	| {kind: 'checkout'; checkout: Checkout}
	| {kind: 'bare'; repoName: string; mainRoot: string}
	| {kind: 'not-in-a-repo'};

/** What `git rev-parse` prints for these flags here, or null when it fails. */
export type GitRevParse = (flags: string[]) => string | null;

const gitRevParse: GitRevParse = flags => {
	const result = runProcessSync('git', ['rev-parse', ...flags]);
	return succeeded(result) ? result.stdout.trim() : null;
};

/**
 * The checkout the process runs in, read once at start-up. The repo is named
 * after the directory holding its `.git`, which a linked worktree shares with
 * its main checkout.
 */
export function readCheckout(
	env: NodeJS.ProcessEnv,
	revParse: GitRevParse = gitRevParse,
): CheckoutLookup {
	const absolute = ['--path-format=absolute', '--git-common-dir'];
	// One git process answers both in a working tree; a bare repository fails
	// --show-toplevel, so it is asked again for the common directory alone.
	const [commonDir, repoRoot] = (
		revParse([...absolute, '--show-toplevel']) ??
		revParse(absolute) ??
		''
	).split('\n');
	if (!commonDir) return {kind: 'not-in-a-repo'};
	const gitDir = commonDir.replace(/\/+$/, '');
	const repoName = path.basename(path.dirname(gitDir));
	const mainRoot = namedMainRoot(env) ?? path.dirname(gitDir);
	return repoRoot
		? {kind: 'checkout', checkout: {repoName, repoRoot, mainRoot}}
		: {kind: 'bare', repoName, mainRoot};
}

/**
 * The main checkout whoever created this workspace named, so a worktree
 * session, or idow running from anywhere, is told it.
 */
export function namedMainRoot(env: NodeJS.ProcessEnv): string | undefined {
	return env['PAPPARDELLE_MAIN_REPO_ROOT'] || undefined;
}

/** The repo's name, which a bare repository has too. */
export function repoNameOf(lookup: CheckoutLookup): string | undefined {
	switch (lookup.kind) {
		case 'checkout': {
			return lookup.checkout.repoName;
		}

		case 'bare': {
			return lookup.repoName;
		}

		case 'not-in-a-repo': {
			return undefined;
		}
	}
}

/** The main checkout's root, which a bare repository has too. Throws outside git. */
export function mainRootOf(lookup: CheckoutLookup): string {
	switch (lookup.kind) {
		case 'checkout': {
			return lookup.checkout.mainRoot;
		}

		case 'bare': {
			return lookup.mainRoot;
		}

		case 'not-in-a-repo': {
			throw new NotInGitRepoError();
		}
	}
}

/** The checkout, for what can't run outside one. */
export function requireCheckout(lookup: CheckoutLookup): Checkout {
	if (lookup.kind !== 'checkout') throw new NotInGitRepoError();
	return lookup.checkout;
}

export type CallerSpace =
	| {kind: 'env'; key: string}
	| {kind: 'cwd'; key: string; checkout: Checkout}
	| {kind: 'none'};

/**
 * The space the caller is in: PAPPARDELLE_SPACE, else the space whose
 * worktree holds `cwd`. Codex starts MCP servers with a filtered environment,
 * and an agent started by hand in a worktree never had PAPPARDELLE_SPACE; both
 * run in the space's directory. Outside a git checkout only PAPPARDELLE_SPACE
 * names a space.
 */
export async function callerSpace(options: {
	env: NodeJS.ProcessEnv;
	cwd: string;
	checkout: CheckoutLookup;
	/** The identities of a repo's spaces. */
	identities: (repo: string) => Pick<SpaceIdentityDao, 'atPath'>;
}): Promise<CallerSpace> {
	const own = options.env['PAPPARDELLE_SPACE']?.trim();
	if (own) return {kind: 'env', key: own};
	if (options.checkout.kind !== 'checkout') return {kind: 'none'};
	const {checkout} = options.checkout;
	const found = await options.identities(checkout.repoName).atPath(options.cwd);
	return found.kind === 'identity'
		? {kind: 'cwd', key: found.identity.key, checkout}
		: {kind: 'none'};
}

/**
 * The repo of the session `env` comes from. One started in a nested repo has a
 * git dir that names that repo, so its own space's repo is in its environment.
 */
export function sessionRepo<T extends string | undefined>(
	env: NodeJS.ProcessEnv,
	repoName: T,
): string | T {
	return env['PAPPARDELLE_REPO']?.trim() || repoName;
}

/**
 * Takes another space's variables out of `env`, so the directory names the
 * space. OpenCode's shared service starts every directory's MCP server with
 * the environment of the agent that started the service.
 */
export async function dropOthersEnv(options: {
	env: NodeJS.ProcessEnv;
	cwd: string;
	checkout: CheckoutLookup;
	/** The identities of a repo's spaces. */
	identities: (repo: string) => Pick<SpaceIdentityDao, 'get' | 'atPath'>;
}): Promise<void> {
	const {env, cwd, checkout, identities} = options;
	const named = callerFromEnv(env);
	if (named.kind !== 'space' || checkout.kind !== 'checkout') return;
	const {repoName} = checkout.checkout;
	const sameRepo = sessionRepo(env, repoName) === repoName;
	const belongs = await belongsAt(cwd, {
		key: named.key,
		sameRepo,
		own: identities(sessionRepo(env, repoName)),
		here: await identities(repoName).atPath(cwd),
	});
	if (belongs) return;

	delete env['PAPPARDELLE_SPACE'];
	delete env['PAPPARDELLE_REPO'];
	// The other session's may be from before the main checkout moved.
	env['PAPPARDELLE_MAIN_REPO_ROOT'] = checkout.checkout.mainRoot;
	// A rail started on another backend for one run hands it to its own repo.
	if (!sameRepo) delete env['PAPPARDELLE_BACKEND'];
}

/**
 * Whether a session of `key` may be running at `cwd`, where `here` is the
 * space or main stored for it, if any. A key with no identity in a directory
 * of its repo may be a session Pappardelle didn't start.
 */
async function belongsAt(
	cwd: string,
	session: {
		key: string;
		sameRepo: boolean;
		own: Pick<SpaceIdentityDao, 'get'>;
		here: SpaceIdentityLookup;
	},
): Promise<boolean> {
	const {key, sameRepo, own, here} = session;
	const identity = own.get(key);
	if (identity.kind !== 'identity') return sameRepo || here.kind !== 'identity';
	const {worktreePath} = identity.identity;
	// A space's agent may work in a worktree it made. A partner is stored in the
	// main checkout.
	if (sameRepo)
		return (
			here.kind !== 'identity' ||
			sameFile(worktreePath, here.identity.worktreePath)
		);
	const isMain = key === MAIN_WORKTREE_KEY;
	const main = own.get(MAIN_WORKTREE_KEY);
	// An attach partner may run in a repo of its own. A launched one has its own
	// server, so its name never reaches another repo.
	if (
		!isMain &&
		main.kind === 'identity' &&
		main.identity.worktreePath === worktreePath
	)
		return true;
	// A child repo cloned into a space is the space's, even with a main stored.
	return (
		(here.kind !== 'identity' ||
			(!isMain && here.identity.key === MAIN_WORKTREE_KEY)) &&
		isUnderWorktree(worktreePath, cwd)
	);
}
