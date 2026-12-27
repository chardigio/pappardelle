// What a space is called: its repo and key, its worktree, and the tmux
// sessions it runs in. Decided once, when the space is created, and looked
// up by everything that runs after.

import {realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {pathExists} from './path-exists.ts';
import {sameFile} from './same-file.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import type {Unreadable} from './state-db.ts';

export type SpaceIdentity = {
	repo: string;
	key: string;
	worktreePath: string;
	tmux: {socket: string; agentSession: string; companionSession: string};
};

export type SpaceIdentityLookup =
	| {kind: 'identity'; identity: SpaceIdentity}
	| {kind: 'unknown'}
	| Unreadable;

export type SpaceIdentityList =
	| {kind: 'identities'; identities: SpaceIdentity[]}
	| Unreadable;

export interface SpaceIdentityDao {
	get(key: string): SpaceIdentityLookup;
	/** Every identity of this repo, open or closed, main included. */
	list(): SpaceIdentityList;
	/**
	 * The open space or main whose worktree holds `path`, compared by file
	 * identity (`sameFile`). A path inside a checkout nested in that worktree
	 * belongs to no space.
	 */
	atPath(path: string): Promise<SpaceIdentityLookup>;
	/**
	 * Store a new space's identity. A key that has one keeps it: its sessions
	 * may still run under those names.
	 */
	record(identity: SpaceIdentity): Promise<void>;
	/**
	 * Point main, or a partner agent, which runs in main's checkout, at the
	 * checkout and socket main is in now. Unlike a space's worktree, that
	 * checkout can be moved or cloned again. Every identity stored in the
	 * checkout this one was in follows, such as a partner taken out of the config.
	 */
	moveCheckout(identity: SpaceIdentity): Promise<void>;
	/**
	 * Give stored identities whose session names hold a `#` the names a new
	 * space gets. Recorded before `#` was spelled as `_`, those names were
	 * stored by tmux as something else, so nothing could find their sessions.
	 */
	respellFormatSessions(): Promise<void>;
}

/**
 * tmux 3.6 and older store `.` and `:` in a session name as `_`, and tmux
 * expands formats such as `#S` in a new or renamed session's name, so
 * the repo part of a session name is spelled this way to read back the same
 * on every release.
 */
export function tmuxSessionRepo(repoName: string): string {
	return repoName.replaceAll(/[.:#]/g, '_');
}

/**
 * The kinds of session a space has. `claude` and `lazygit` are what the agent
 * and the companion were called before; the reapers still sweep them.
 */
export const SESSION_KINDS = [
	'agent',
	'companion',
	'claude',
	'lazygit',
] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

/** A space's agent and companion session names. */
export type SpaceSessionNames = {agent: string; companion: string};

/**
 * The start of every session name of this kind in a repo. `claude` is the
 * agent's name before it was renamed to `agent`, still swept by the reapers.
 */
export function sessionPrefix(kind: SessionKind, repoName: string): string {
	return `${kind}-${tmuxSessionRepo(repoName)}-`;
}

/**
 * The session names a space is created with. tmux reads `.` in a target as a
 * window separator, so the key's `.` becomes `_`, and a `_` it already had is
 * doubled to stay distinct.
 */
export function sessionNamesFor(
	issueKey: string,
	repoName: string,
): SpaceSessionNames {
	const key = issueKey.replaceAll('_', '__').replaceAll('.', '_');
	return {
		agent: `${sessionPrefix('agent', repoName)}${key}`,
		companion: `${sessionPrefix('companion', repoName)}${key}`,
	};
}

/** The name a space's agent session had before it was renamed to agent-. */
export function legacyAgentSession(agentSession: string): string {
	return agentSession.replace(/^agent-/, 'claude-');
}

/** The names a space gets when it is created. */
export function newSpaceIdentity(input: {
	repo: string;
	key: string;
	worktreePath: string;
	socket: string;
}): SpaceIdentity {
	const sessions = sessionNamesFor(input.key, input.repo);
	return {
		repo: input.repo,
		key: input.key,
		worktreePath: input.worktreePath,
		tmux: {
			socket: input.socket,
			agentSession: sessions.agent,
			companionSession: sessions.companion,
		},
	};
}

/** The partner agents among a repo's identities: they run in main's checkout. */
export function partnerKeys(identities: readonly SpaceIdentity[]): Set<string> {
	const main = identities.find(({key}) => key === MAIN_WORKTREE_KEY);
	return new Set(
		identities
			.filter(
				identity =>
					identity !== main && identity.worktreePath === main?.worktreePath,
			)
			.map(({key}) => key),
	);
}

/** Where Pappardelle puts a repo's worktrees, one per space. */
export function worktreesDir(home: string, repoName: string): string {
	return path.join(home, '.worktrees', repoName);
}

export function worktreePathFor(
	home: string,
	repoName: string,
	key: string,
): string {
	return path.join(worktreesDir(home, repoName), key);
}

export type WorktreePathLookup = {kind: 'path'; path: string} | Unreadable;

/**
 * Where a space's worktree is: the one stored for it, else where a new space
 * gets its worktree. idow creates it there, and a space closed before its
 * identity was stored has it there.
 */
export function spaceWorktreePath(
	identities: Pick<SpaceIdentityDao, 'get'>,
	home: string,
	repo: string,
	key: string,
): WorktreePathLookup {
	const lookup = identities.get(key);
	if (lookup.kind === 'unreadable') return lookup;
	return {
		kind: 'path',
		path:
			lookup.kind === 'identity'
				? lookup.identity.worktreePath
				: worktreePathFor(home, repo, key),
	};
}

/** What a space created by idow with today's defaults is called. */
export type IdentityDefaults = {
	repo: string;
	home: string;
	socket: string;
	/** The main checkout's root. Throws outside a git checkout. */
	mainRoot: () => string;
};

export function defaultIdentity(
	defaults: IdentityDefaults,
	key: string,
): SpaceIdentity {
	return newSpaceIdentity({
		repo: defaults.repo,
		key,
		worktreePath:
			key === MAIN_WORKTREE_KEY
				? defaults.mainRoot()
				: worktreePathFor(defaults.home, defaults.repo, key),
		socket: defaults.socket,
	});
}

/**
 * The identity whose worktree is `at` or its nearest ancestor. Directories
 * are compared by device and inode, as `sameFile` does, so a path reached
 * through a symlink belongs to the same space.
 */
export async function identityAt(
	at: string,
	identities: readonly SpaceIdentity[],
): Promise<SpaceIdentity | undefined> {
	const byFile = new Map<string, SpaceIdentity>();
	const ids = await Promise.all(
		identities.map(async identity => fileId(identity.worktreePath)),
	);
	for (const [index, id] of ids.entries())
		if (id) byFile.set(id, identities[index]!);

	for await (const directory of directoriesUpFrom(at)) {
		const id = await fileId(directory);
		const found = id ? byFile.get(id) : undefined;
		if (found) return found;
		if (await isCheckoutRoot(directory)) return undefined;
	}

	return undefined;
}

/**
 * Whether `at` is the worktree or below it. Unlike `identityAt`, a checkout
 * nested in the worktree counts: a child repo cloned into a space.
 */
export async function isUnderWorktree(
	worktreePath: string,
	at: string,
): Promise<boolean> {
	for await (const directory of directoriesUpFrom(at))
		if (await sameFile(directory, worktreePath)) return true;
	return false;
}

/** `at` with its links resolved, then each directory above it; none when it doesn't exist. */
async function* directoriesUpFrom(at: string): AsyncGenerator<string> {
	let directory: string;
	try {
		directory = await realpath(at);
	} catch {
		return;
	}

	for (;;) {
		yield directory;
		const parent = path.dirname(directory);
		if (parent === directory) return;
		directory = parent;
	}
}

/**
 * Whether a git checkout or worktree starts here. A path inside one that is
 * nested in a space's worktree (an agent's worktree under the main checkout)
 * is that checkout's, not the space's.
 */
async function isCheckoutRoot(directory: string): Promise<boolean> {
	return pathExists(path.join(directory, '.git'));
}

async function fileId(file: string): Promise<string | undefined> {
	try {
		const {dev, ino} = await stat(file);
		return `${dev}:${ino}`;
	} catch {
		return undefined;
	}
}

/** The spaces whose sessions have an owner, and those sessions' names. */
export type ProtectedSessions = {
	names: ReadonlySet<string>;
	keys: ReadonlySet<string>;
};

export type ProtectedSessionNames =
	| ({kind: 'names'} & ProtectedSessions)
	| {kind: 'missing'; keys: string[]}
	| Unreadable;

/**
 * The session names the reaper keeps: those of every space the registry
 * protects, and main's. A protected space without an identity is `missing`,
 * since reaping without its names would kill its sessions.
 */
export function protectedSessionNames(
	registry: Pick<SpaceRegistryDao, 'protectedSpaces'>,
	identities: Pick<SpaceIdentityDao, 'list'>,
): ProtectedSessionNames {
	const owned = registry.protectedSpaces();
	if (!owned.ok) return {kind: 'unreadable', error: owned.error};
	const listed = identities.list();
	if (listed.kind === 'unreadable') return listed;
	const byKey = new Map(
		listed.identities.map(identity => [identity.key, identity]),
	);
	const names = new Set<string>();
	const missing: string[] = [];
	const keys = new Set([MAIN_WORKTREE_KEY, ...owned.keys]);
	for (const key of keys) {
		const identity = byKey.get(key);
		if (identity) {
			names.add(identity.tmux.agentSession);
			names.add(identity.tmux.companionSession);
		} else {
			missing.push(key);
		}
	}

	return missing.length > 0
		? {kind: 'missing', keys: missing}
		: {kind: 'names', names, keys};
}

/**
 * Record the main space's identity. Main has no idow run of its own: it is
 * recorded by every run that opens a space, and by the TUI when it starts.
 */
export function mainIdentity(main: {
	repo: string;
	mainRoot: string;
	/** The inner tmux server's socket. */
	socket: string;
}): SpaceIdentity {
	return newSpaceIdentity({
		repo: main.repo,
		key: MAIN_WORKTREE_KEY,
		worktreePath: main.mainRoot,
		socket: main.socket,
	});
}
