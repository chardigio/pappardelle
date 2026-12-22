import fs from 'node:fs';
import {fixedConfig} from './memory-config-source.ts';
import os from 'node:os';
import {isDeepStrictEqual} from '../../source/deep-equal.ts';
import type {ClaudeSessionState} from '../../source/claude-status.ts';
import {INNER_SOCKET} from '../../source/program-status-monitor.ts';
import {
	newSpaceIdentity,
	worktreePathFor,
	type SpaceIdentity,
	type SpaceIdentityDao,
} from '../../source/space-identity.ts';
import {createStateDaos, type StateDaos} from '../../source/state-daos.ts';
import {prepareStateDb} from '../../source/state-prepare.ts';
import {
	closeStateDb,
	openStateDb,
	stateDbPath,
	statusSocketPath,
} from '../../source/state-db.ts';
import {readStateSettings} from '../../source/state-env.ts';
import {tmuxSpaces, type TmuxSpaces} from '../../source/tmux.ts';
import type {PappardelleConfig} from '../../source/config.ts';
import type {Checkout} from '../../source/space-target.ts';
import {sendHookEvent, serveTestHub} from './status-daemon.ts';
import {stateDirPrefix} from './temp-dir.ts';
import {teardown, type Cleanup} from './teardown.ts';
import {until} from './wait.ts';

/** The repo a test's spaces belong to unless it names another. */
export const TEST_REPO = 'repo';

/** A checkout of `repoName` at the test's working directory. */
export function testCheckout(repoName = TEST_REPO): Checkout {
	return {repoName, repoRoot: process.cwd(), mainRoot: process.cwd()};
}

export type TestState = {
	daos: StateDaos;
	repo: string;
	stateDir: string;
	/** The inner server the spaces' names are on. */
	innerSocket: string;
};

/**
 * Stores on a temp directory of the test's own, with `spaces` open and named
 * as idow names them. A status daemon's hub serves the directory's socket
 * from this process, so nothing the test reads or sends status through
 * starts a daemon.
 */
export async function testState(
	options: {
		repo?: string;
		/** A directory to keep the state in, in place of a new temp directory. */
		stateDir?: string;
		spaces?: string[];
		clock?: () => Date;
		home?: string;
		innerSocket?: string;
		mainRoot?: () => string;
		/** Where to undo it, for state a whole file shares; the test's end by default. */
		cleanup?: Cleanup;
	} = {},
): Promise<TestState> {
	const cleanup = options.cleanup ?? teardown;
	const repo = options.repo ?? TEST_REPO;
	const stateDir =
		options.stateDir ?? fs.realpathSync(fs.mkdtempSync(stateDirPrefix()));
	fs.mkdirSync(stateDir, {recursive: true});
	serveTestHub(statusSocketPath(stateDir), cleanup);
	const innerSocket = options.innerSocket ?? INNER_SOCKET;
	const place = {
		stateDir,
		home: options.home,
		innerSocket,
		mainRoot: options.mainRoot,
	};
	await prepareStateDb(place);
	const daos = createStateDaos({repo, clock: options.clock, ...place});
	cleanup(async () => {
		daos.disconnectStatusDaemon();
		await closeStateDb(stateDbPath(stateDir));
		fs.rmSync(stateDir, {recursive: true, force: true});
	});
	if (options.spaces) {
		openSpaces(
			stateDbPath(stateDir),
			options.spaces.map(key =>
				newSpaceIdentity({
					repo,
					key,
					worktreePath: worktreePathFor(
						options.home ?? os.homedir(),
						repo,
						key,
					),
					socket: innerSocket,
				}),
			),
		);
	}

	return {daos, repo, stateDir, innerSocket};
}

/**
 * Open each space in one write, named as `identities` say, as the registry's
 * and the identities' own writes would leave them.
 */
function openSpaces(
	dbPath: string,
	identities: readonly SpaceIdentity[],
): void {
	const {db} = openStateDb(dbPath);
	db.transaction(() => {
		const open = db.query(
			`INSERT INTO spaces (repo, key, state, owner_pid) VALUES (?, ?, 'open', NULL)`,
		);
		const name = db.query(
			`INSERT INTO space_identities
				(repo, key, worktree_path, tmux_socket, agent_session, companion_session)
			VALUES (?, ?, ?, ?, ?, ?)`,
		);
		for (const {repo, key, worktreePath, tmux} of identities) {
			open.run(repo, key);
			name.run(
				repo,
				key,
				worktreePath,
				tmux.socket,
				tmux.agentSession,
				tmux.companionSession,
			);
		}
	})();
}

const STATUS_ARRIVAL_TIMEOUT_MS = 5000;

/**
 * Report a hook status the way the hook does, as a line to the status
 * daemon. Returns once the state's stores read it.
 */
export async function writeClaudeStatus(
	state: TestState,
	reported: ClaudeSessionState,
): Promise<void> {
	await sendHookEvent(statusSocketPath(state.stateDir), reported);
	// What arrives has no key for a field that was left undefined.
	const sent = Object.fromEntries(
		Object.entries(reported).filter(([, value]) => value !== undefined),
	);
	await until(
		async () => {
			const stored = await state.daos.claudeStatus.readState(
				reported.workspaceName,
			);
			return stored.kind === 'state' && isDeepStrictEqual(stored.state, sent);
		},
		{
			what: `the status of ${reported.workspaceName} to reach the stores`,
			timeoutMs: STATUS_ARRIVAL_TIMEOUT_MS,
			intervalMs: 2,
		},
	);
}

/** `testState`, with what tmux.ts reads of its spaces. */
export type TestTmuxState = TestState & {spaces: TmuxSpaces};

export async function testTmuxState({
	config = null,
	...options
}: Parameters<typeof testState>[0] & {
	config?: PappardelleConfig | null;
} = {}): Promise<TestTmuxState> {
	const state = await testState(options);
	return {
		...state,
		spaces: tmuxSpaces({
			daos: state.daos,
			config: fixedConfig(config),
			checkout: testCheckout(state.repo),
			innerSocket: state.innerSocket,
		}),
	};
}

/** What tmux.ts reads of spaces when a test needs only their names. */
export function spacesNamedBy(
	spaceIdentities: Pick<SpaceIdentityDao, 'get' | 'list'>,
	innerSocket = INNER_SOCKET,
): TmuxSpaces {
	const {dbPath} = readStateSettings(process.env);
	return tmuxSpaces({
		daos: {spaceIdentities, dbPath} as unknown as TmuxSpaces['daos'],
		config: fixedConfig(),
		checkout: testCheckout(),
		innerSocket,
	});
}

/**
 * Record identities for `keys` as idow records them when it opens a space:
 * the worktree under `~/.worktrees` and the names the creation rule gives.
 */
export async function recordIdentities(
	state: TestState,
	keys: readonly string[],
	home = os.homedir(),
): Promise<void> {
	for (const key of keys) {
		await state.daos.spaceIdentities.record(
			newSpaceIdentity({
				repo: state.repo,
				key,
				worktreePath: worktreePathFor(home, state.repo, key),
				socket: state.innerSocket,
			}),
		);
	}
}

/**
 * `testTmuxState` for a test file whose spaces were opened by idow, for its
 * `beforeAll`.
 */
export async function testTmuxSpaces(
	repo: string,
	keys: readonly string[],
	cleanup?: Cleanup,
): Promise<TestTmuxState> {
	const state = await testTmuxState({repo, cleanup});
	await recordIdentities(state, keys);
	return state;
}

/**
 * An identity store holding `keys` as idow names them, for code that takes
 * the store as a dependency. `keys` is read on each call, so a test can add
 * spaces as it goes.
 */
export function idowIdentities(
	repo: string,
	keys: () => readonly string[],
): Pick<SpaceIdentityDao, 'get' | 'list'> {
	const identity = (key: string) =>
		newSpaceIdentity({
			repo,
			key,
			worktreePath: `/w/${key}`,
			socket: 'pappardelle_inner',
		});
	return {
		get: key =>
			keys().includes(key)
				? {kind: 'identity', identity: identity(key)}
				: {kind: 'unknown'},
		list: () => ({
			kind: 'identities',
			identities: keys().map(key => identity(key)),
		}),
	};
}

export type RecordedSession = {
	sessionId: string;
	pid?: number | null;
	started?: string | null;
};

/**
 * Replace a space's agent sessions in the database at `dbPath` as the agent's
 * hook records them, which no store method does. A string is a session id.
 */
export function recordAgentSessions(
	dbPath: string,
	repo: string,
	key: string,
	sessions: Record<string, RecordedSession | string>,
): void {
	const {db} = openStateDb(dbPath);
	db.transaction(() => {
		db.query('DELETE FROM agent_sessions WHERE repo = ? AND key = ?').run(
			repo,
			key,
		);
		const insert = db.query(
			`INSERT INTO agent_sessions (repo, key, agent_profile, session_id, pid, started)
			VALUES (?, ?, ?, ?, ?, ?)`,
		);
		for (const [profile, session] of Object.entries(sessions)) {
			const {
				sessionId,
				pid = 1,
				started = null,
			} = typeof session === 'string' ? {sessionId: session} : session;
			insert.run(repo, key, profile, sessionId, pid, started);
		}
	})();
}
