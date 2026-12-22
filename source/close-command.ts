import type {
	CurrentSpace,
	KillOutcome,
	LiveSpaces,
	TerminalRuntime,
} from './backend-port.ts';
import {selfLaunchArgs} from './runtime.ts';
import {startDetached} from './subprocess.ts';
import type {Checkout} from './space-target.ts';
import type {ConfigRepository} from './config-repository.ts';
import {findPartnerAgent} from './partner-agents.ts';
import {forgetClosedSpace} from './space-cleanup.ts';
import {formatConfigErrors} from './config-errors.ts';
import {confirm} from './confirm.ts';
import {
	deinitSkipped,
	closeHooksDeps,
	runCloseHooks,
	type CloseHooksOutcome,
	type ClosingSpace,
} from './close-space.ts';
import {createLogger} from './logger.ts';
import type {TrackerIssue} from './providers/types.ts';
import {readStations, type StationsLookup} from './space-parents-sqlite.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import type {StateDaos} from './state-daos.ts';
import {MAIN_WORKTREE_KEY, tearDownSpace} from './space-utils.ts';
import {childrenOf} from './station.ts';
import {qaSimulatorCleanup} from './qa-simulator.ts';
import {getWorktreePath} from './tmux.ts';
import type {IssueReads} from './tracker.ts';

// `pappardelle close <space>`: the CLI twin of pressing x in the TUI, for
// agents and scripts that can't answer the TUI's confirm popup. A running TUI
// drops the row on its next registry refresh.

const log = createLogger('close-command');

export type CloseCommandDeps = {
	registry: Pick<
		SpaceRegistryDao,
		'phase' | 'settle' | 'markClosing' | 'reopen' | 'remove'
	>;
	liveSpaces: () => Promise<LiveSpaces>;
	/** Whether a key names a partner agent (`agents:` in the config). */
	isPartnerAgent?: (key: string) => Promise<boolean>;
	stations: () => StationsLookup;
	getIssue: (key: string) => Promise<TrackerIssue | null>;
	worktreePath: (key: string) => Promise<string | null>;
	runHooks: (space: ClosingSpace) => Promise<CloseHooksOutcome>;
	killSpaceSessions: (key: string) => Promise<KillOutcome>;
	cleanup: (key: string) => Promise<boolean>;
	/** The space whose terminal this process runs in. */
	currentSpace: () => Promise<CurrentSpace>;
	// The detached teardown starts here: a hook may have deleted the worktree
	// the close was run from.
	mainRepoRoot: string;
	spawnTeardown: (key: string, cwd: string) => void;
	isTTY: boolean;
	confirm: (question: string) => Promise<boolean>;
	print: (line: string) => void;
	logError: (message: string) => void;
};

export async function runCloseCommand(
	options: {key: string; yes: boolean},
	deps: CloseCommandDeps,
): Promise<number> {
	const {key} = options;
	const refusal = await closeRefusal(key, deps);
	if (refusal) {
		deps.print(refusal);
		return 1;
	}

	if (!options.yes) {
		if (!deps.isTTY) {
			deps.print('close needs --yes when not run from a terminal');
			return 1;
		}

		const ok = await deps.confirm(
			`Close ${key}? Runs pre_workspace_deinit hooks and ends its agent and companion sessions. [y/N] `,
		);
		if (!ok) return 0;
		// A child may have opened while the question waited.
		const since = await closeRefusal(key, deps);
		if (since) {
			deps.print(since);
			return 1;
		}
	}

	const trackerIssue = await deps.getIssue(key).catch(() => null);

	if (!trackerIssue) {
		deps.print(
			`Couldn't load ${key} from the tracker; skipping profile pre_workspace_deinit hooks`,
		);
	}

	deps.print('Running pre_workspace_deinit hooks...');
	const deinit = await deps.runHooks({
		name: key,
		worktreePath: await deps.worktreePath(key),
		trackerIssue,
	});
	switch (deinit.kind) {
		case 'ran': {
			break;
		}

		case 'failed': {
			deps.print(
				`pre_workspace_deinit hook failed: ${deinit.failedCommand ?? 'unknown'}. ${key} is still open`,
			);
			return 1;
		}

		case 'config-invalid': {
			deps.print(`${deinitSkipped(key)}\n${formatConfigErrors(deinit.errors)}`);
			break;
		}
	}

	const current = await deps.currentSpace();
	if (current.kind === 'space' && current.key === key) {
		deps.print('Ending this session; teardown finishes in the background');
		deps.spawnTeardown(key, deps.mainRepoRoot);
		return 0;
	}

	deps.print('Ending sessions...');
	return (await tearDown(key, deps)) ? 0 : 1;
}

// The detached half of a self-close. Its stdio is ignored, so failures go to
// the log.
export async function runCloseTeardown(
	key: string,
	deps: CloseCommandDeps,
): Promise<number> {
	const refusal = await closeRefusal(key, deps);
	if (refusal) {
		deps.logError(refusal);
		return 1;
	}

	return (await tearDown(key, {...deps, print: deps.logError})) ? 0 : 1;
}

/** Why `key` can't be closed, or null when it can. */
async function closeRefusal(
	key: string,
	deps: CloseCommandDeps,
): Promise<string | null> {
	if (key === MAIN_WORKTREE_KEY) return `No open space ${key}`;
	if (await deps.isPartnerAgent?.(key))
		return `${key} is a partner agent, and partner agents are never closed. Remove it from agents: in the config to remove its row`;
	// A setup whose idow died stays starting until something settles it, and
	// no TUI may be running to do that.
	await deps.registry
		.settle({closing: new Set(), liveSpaces: deps.liveSpaces})
		.catch(() => undefined);
	const lookup = deps.registry.phase(key);
	if (lookup.kind === 'unreadable')
		return `Could not read the space registry: ${String(lookup.error)}`;
	if (lookup.kind === 'unknown') return `No open space ${key}`;
	// idow is still setting it up and opens it when it finishes, so a close
	// now would not stick.
	if (lookup.phase === 'starting')
		return `${key} is still being set up; close it once it has opened`;
	const read = deps.stations();
	if (read.kind === 'unreadable')
		return `Could not read the space registry: ${String(read.error)}`;
	// A child's work lands on its parent's branch and its prompts are the
	// parent's to answer, so the parent outlives it. A child idow is still
	// setting up counts: it opens when setup finishes.
	const children = childrenOf(read.stations, key);
	if (children.length > 0)
		return `${key} still has child spaces: ${children.join(', ')}; close them first`;
	// A space left closing by an interrupted close counts, so closing it
	// again finishes the job.
	return null;
}

// The TUI leaves simulator cleanup running in the background; this process
// exits right after teardown, so it waits for the cleanup first.
async function tearDown(key: string, deps: CloseCommandDeps): Promise<boolean> {
	let cleanup: Promise<boolean> | undefined;
	const result = await tearDownSpace(key, {
		markClosing: async closing => deps.registry.markClosing(closing),
		reopen: async reopened => deps.registry.reopen(reopened),
		killSpaceSessions: deps.killSpaceSessions,
		removeSpace: async removed => deps.registry.remove(removed),
		async cleanup(cleanupKey) {
			cleanup = deps.cleanup(cleanupKey);
			return cleanup;
		},
		onKillFailure(failedKey, reason) {
			deps.print(`Failed to end ${failedKey}'s programs: ${reason}`);
		},
	});
	await cleanup?.catch(() => false);
	if (
		result.outcome !== 'mark-failed' &&
		result.outcome !== 'unregister-failed'
	)
		return result.outcome === 'closed';
	const cause =
		result.error instanceof Error ? result.error.message : String(result.error);
	deps.print(
		result.outcome === 'mark-failed'
			? `Could not start closing ${key}: ${cause}. Its sessions were not ended and it is still open`
			: `Ended the sessions of ${key}, but could not remove it from the registry: ${cause}. Run close again to finish`,
	);
	return false;
}

export function defaultCloseCommandDeps(
	daos: StateDaos,
	runtime: TerminalRuntime,
	config: Pick<ConfigRepository, 'current'>,
	issues: Pick<IssueReads, 'getIssue'>,
	checkout: Checkout,
): CloseCommandDeps {
	const repo = checkout.repoName;
	const simulators = qaSimulatorCleanup(daos.registry);
	return {
		registry: daos.registry,
		getIssue: async key => issues.getIssue(key),
		worktreePath: async key => getWorktreePath(daos.spaceIdentities, key),
		async runHooks(space) {
			return runCloseHooks(space, closeHooksDeps(config, checkout));
		},
		async killSpaceSessions(key) {
			return runtime.kill({repo, key});
		},
		async cleanup(key) {
			await forgetClosedSpace(daos, repo, key);
			return simulators.delete(key);
		},
		liveSpaces: async () => runtime.liveSpaces(repo),
		async isPartnerAgent(key) {
			const {load} = config.current();
			return (
				load.kind === 'valid' &&
				findPartnerAgent(load.config, key) !== undefined
			);
		},
		stations: () => readStations(daos),
		currentSpace: async () => runtime.currentSpace(repo),
		mainRepoRoot: checkout.mainRoot,
		spawnTeardown(key, cwd) {
			startDetached(
				process.execPath,
				[...selfLaunchArgs(), 'close', key, '--yes', '--teardown-only'],
				{cwd},
			);
		},
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		async confirm(question) {
			return confirm(question);
		},
		print(line) {
			console.log(line);
		},
		logError(message) {
			log.error(message);
		},
	};
}
