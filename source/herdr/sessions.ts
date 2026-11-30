// A space's agent and companion as herdr-core terminals.
//
// The tmux versions of these live in tmux.ts and build `new-session` argument
// lists; these build terminals instead. Both start what agent-launch.ts
// prepares, so an agent launched here and one launched under tmux run the
// same command with the same env.
//
// Two tmux behaviours have no herdr equivalent and are intentionally dropped:
//
//   - the startup gate (`wait-for`), which held an agent until the status
//     monitor attached. Status here is read from the terminal's screen, so
//     there is nothing to wait for.
//   - hidden status bars and `destroy-unattached`, which are about tmux's own
//     chrome and session lifecycle.

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	buildShellLaunchArgs,
	reportHeldBack,
	type PreparedLaunch,
	type SpaceRef,
	type StartPolicy,
} from '../agent-launch.ts';
import {getRepoName} from '../config.ts';
import {createLogger} from '../logger.ts';
import {legacyAgentSession, sessionNamesFor} from '../space-identity.ts';
import {MAIN_WORKTREE_KEY} from '../space-utils.ts';
import {coreClient} from './client.ts';
import {describeFailure, type HerdrResult} from './failure.ts';
import {
	findTerminalsByLabels,
	killTerminal,
	lookupTerminal,
	readScreen,
	removeTerminal,
	REPO_LABEL,
	runTerminal,
	sendKeysSync,
	sendText,
	SESSION_LABEL,
	SPACE_LABEL,
	VIEWER_LABEL,
	type Core,
	type TerminalFacts,
} from './terminals.ts';

const log = createLogger('herdr-sessions');

/** The terminal names a space's sessions go by, as tmux names its sessions. */
function sessionNames(issueKey: string, repoName = getRepoName()) {
	const names = sessionNamesFor(issueKey, repoName);
	return {...names, legacyAgent: legacyAgentSession(names.agent)};
}

/**
 * The launch command idow's start-agent-session.sh recorded for a new space,
 * which carries its first prompt. Read once: a later start is a resume.
 */
export function consumePendingAgentCommand(
	repoName: string,
	issueKey: string,
	home = os.homedir(),
): string | null {
	const file = path.join(
		home,
		'.pappardelle',
		'repos',
		repoName,
		'pending-agent',
		`${issueKey}.cmd`,
	);
	try {
		const command = fs.readFileSync(file, 'utf8').trim();
		fs.rmSync(file, {force: true});
		return command || null;
	} catch {
		return null;
	}
}

type Slot = {kind: 'live'} | {kind: 'free'} | {kind: 'blocked'; reason: string};

/**
 * Whether a session's name is free to run. A finished terminal no longer
 * holds the name, but its record would stay behind, so it is removed first.
 */
async function claimSlot(sessionName: string, core: Core): Promise<Slot> {
	const lookup = await lookupTerminal(sessionName, core);
	switch (lookup.kind) {
		case 'found': {
			return {kind: 'live'};
		}

		case 'absent': {
			return {kind: 'free'};
		}

		case 'finished': {
			const removed = await killTerminal(sessionName, core);
			return removed.kind === 'killed'
				? {kind: 'free'}
				: {kind: 'blocked', reason: removed.reason};
		}

		case 'unavailable': {
			return {kind: 'blocked', reason: lookup.reason};
		}
	}
}

/**
 * Run a session's terminal unless a live one holds its name. The policy
 * prepares the launch only when one must be started.
 */
async function ensureTerminal(
	{space, sessionName}: {space: SpaceRef; sessionName: string},
	policy: StartPolicy,
	core: Core,
	run: (launch: PreparedLaunch) => Promise<HerdrResult<TerminalFacts>>,
): Promise<boolean> {
	const slot = await claimSlot(sessionName, core);
	if (slot.kind === 'live') return true;
	if (slot.kind === 'blocked') {
		log.warn(`Could not start ${sessionName}: ${slot.reason}`);
		return false;
	}

	if (policy.kind === 'existing-only') {
		reportHeldBack(space.key);
		return false;
	}

	const prepared = await policy.prepare();
	if (prepared.kind === 'failed') {
		log.warn(`Could not start ${sessionName}: ${prepared.reason}`);
		return false;
	}

	const ran = await run(prepared.launch);
	if (!ran.ok) {
		log.error(
			`Failed to create terminal ${sessionName}: ${describeFailure(ran.failure)}`,
		);
		return false;
	}

	log.info(`Created terminal: ${sessionName}`);
	return true;
}

/**
 * Start a space's agent unless one is already live, with `keep` so a lost
 * program leaves a shell rather than a dead pane.
 */
export async function ensureHerdrAgentSession(
	space: SpaceRef,
	policy: StartPolicy,
	core: Core = coreClient(),
): Promise<boolean> {
	const sessionName = sessionNames(space.key, space.repo).agent;
	return ensureTerminal({space, sessionName}, policy, core, async launch => {
		const pending = consumePendingAgentCommand(space.repo, space.key);
		return runTerminal(
			{
				sessionName,
				spaceKey: space.key,
				kind: 'agent',
				repoName: space.repo,
				argv: pending ? buildShellLaunchArgs(pending, true) : launch.argv,
				cwd: launch.cwd,
				env: launch.env,
				keep: true,
			},
			core,
		);
	});
}

/**
 * Start a space's companion unless one is already live. An empty argv leaves
 * the terminal's own shell, which is what the tmux path does too.
 */
export async function ensureHerdrCompanionSession(
	space: SpaceRef,
	policy: StartPolicy,
	core: Core = coreClient(),
): Promise<boolean> {
	const sessionName = sessionNames(space.key, space.repo).companion;
	return ensureTerminal({space, sessionName}, policy, core, async launch =>
		runTerminal(
			{
				sessionName,
				spaceKey: space.key,
				kind: 'companion',
				repoName: space.repo,
				...(launch.argv.length === 0 ? {} : {argv: launch.argv}),
				cwd: launch.cwd,
				env: launch.env,
				keep: true,
			},
			core,
		),
	);
}

/**
 * Both of a space's terminals, and the legacy name if one is still around.
 * False unless every one is gone, including when the core could not be asked.
 */
export async function killHerdrSpaceSessions(
	issueKey: string,
	repoName?: string,
	core: Core = coreClient(),
): Promise<boolean> {
	const sessions = sessionNames(issueKey, repoName);
	// Keep the agent, as the tmux path does, until the companion is gone:
	// reattaching after a companion failure must not restart the agent.
	for (const session of [
		sessions.companion,
		sessions.agent,
		sessions.legacyAgent,
	]) {
		const killed = await killTerminal(session, core);
		if (killed.kind !== 'killed') {
			log.warn(`Could not kill ${session}: ${killed.reason}`);
			return false;
		}
	}

	return true;
}

/**
 * `pappardelle send`: submit text to a space's agent.
 *
 * hc refuses to type into a program that is waiting on an approval or a
 * question (`blocked`), which is exactly the case Pappardelle's own `prompt`
 * result covers: the keys would answer the dialog instead of reaching the
 * agent. Both report the same thing to the caller.
 */
export async function sendToHerdrAgent(
	issueKey: string,
	text: string,
	options: {repoName?: string; force?: boolean; core?: Core} = {},
): Promise<'sent' | 'no-session' | 'prompt' | 'failed'> {
	const sessionName = sessionNames(issueKey, options.repoName).agent;
	const core = options.core ?? coreClient();
	const lookup = await lookupTerminal(sessionName, core);
	if (lookup.kind === 'unavailable') {
		log.warn(`Could not send to ${sessionName}: ${lookup.reason}`);
		return 'failed';
	}

	if (lookup.kind !== 'found') return 'no-session';
	const sent = await sendText(
		lookup.terminal.address,
		text,
		{force: options.force ?? false},
		core,
	);
	if (sent.ok) return 'sent';
	if (sent.failure.kind === 'blocked') return 'prompt';
	log.warn(
		`Could not send to ${sessionName}: ${describeFailure(sent.failure)}`,
	);
	return 'failed';
}

/**
 * Press keys in a space's agent, synchronously: for the supervision path,
 * which presses keys without awaiting and reports a plain outcome.
 */
export function sendKeysToHerdrAgentSync(
	issueKey: string,
	keys: readonly string[],
	options: {repoName?: string} = {},
): 'sent' | 'no-session' | 'prompt' | 'failed' {
	const sessionName = sessionNames(issueKey, options.repoName).agent;
	try {
		sendKeysSync(sessionName, keys);
		return 'sent';
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/not_found|no terminal/i.test(message)) return 'no-session';
		return /blocked/i.test(message) ? 'prompt' : 'failed';
	}
}

/**
 * The session names of every live Pappardelle terminal, synchronously. The
 * caller matches them against the spaces' stored session names, which scopes
 * them to a repo.
 *
 * hc lists terminals through the core socket, but the supervision callers that
 * ask for this run tmux synchronously, so the listing goes through the `hc`
 * CLI where a blocking spawn is acceptable.
 */
export function listHerdrAgentSessionsSync(): string[] {
	let raw: string;
	try {
		raw = execFileSync('hc', ['ls', '--json'], {
			encoding: 'utf8',
			timeout: 5000,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch (error) {
		log.warn(
			'Could not list herdr-core terminals',
			error instanceof Error ? error : undefined,
		);
		return [];
	}

	let parsed: {terminals?: Array<{labels?: Record<string, string>}>};
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		log.warn(
			'Could not read the herdr-core terminal listing',
			error instanceof Error ? error : undefined,
		);
		return [];
	}

	return (parsed.terminals ?? []).flatMap(
		terminal => terminal.labels?.[SESSION_LABEL] ?? [],
	);
}

/** A space's agent screen, for the parsers that read what it is showing. */
export async function herdrAgentScreen(
	sessionName: string,
	lines = 0,
	core: Core = coreClient(),
): Promise<string | null> {
	const lookup = await lookupTerminal(sessionName, core);
	if (lookup.kind === 'unavailable') {
		log.warn(`Could not read ${sessionName}: ${lookup.reason}`);
		return null;
	}

	if (lookup.kind !== 'found') return null;
	const screen = await readScreen(lookup.terminal.address, lines, core);
	if (screen.ok) return screen.value;
	log.warn(`Could not read ${sessionName}: ${describeFailure(screen.failure)}`);
	return null;
}

/**
 * Terminals left behind by a space that is no longer registered: the herdr
 * equivalent of `cleanupOrphanedInnerSessions`. Only this repo's terminals are
 * considered, so a core shared with other repos is left alone there.
 */
export async function cleanupOrphanedHerdrTerminals(
	repoName: string,
	registered: ReadonlySet<string>,
	core: Core = coreClient(),
): Promise<number> {
	const terminals = await findTerminalsByLabels(
		{[REPO_LABEL]: repoName},
		{all: true},
		core,
	);
	if (!terminals.ok) {
		log.warn(
			`Could not list ${repoName}'s terminals to sweep: ${describeFailure(terminals.failure)}`,
		);
		return 0;
	}

	let swept = 0;
	for (const terminal of terminals.value) {
		const space = terminal.labels[SPACE_LABEL];
		// The main worktree is not in the registry (it is always there, so it is
		// never added), and its agent is the one the rail shows on every launch.
		if (!space || space === MAIN_WORKTREE_KEY || registered.has(space)) {
			continue;
		}

		// A viewer pane's terminal belongs to the window's layout, not to a
		// space. Killing it would empty a pane the rail is drawing into.
		if (terminal.labels[VIEWER_LABEL]) continue;
		const removed = await removeTerminal(terminal, core);
		if (removed.kind === 'killed') {
			swept++;
		} else {
			log.warn(`Could not sweep ${terminal.address}: ${removed.reason}`);
		}
	}

	return swept;
}
