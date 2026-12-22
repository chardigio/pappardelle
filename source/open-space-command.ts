import {confirm} from './confirm.ts';
import {CURRENT_BRANCH_ARGS} from './git-status.ts';
import type {IssueTrackerProvider} from './providers/types.ts';
import {
	buildNewSessionArgs,
	extractIssueKeyFromIdowOutput,
	idowSkippedAgentOverride,
	IDOW_SKIPPED_AGENT_OVERRIDE,
} from './session-routing.ts';
import type {HighlightDao} from './highlight.ts';
import {createLogger} from './logger.ts';
import {readStations} from './space-parents-sqlite.ts';
import {
	baseBranchOf,
	type SpaceParent,
	type SpaceParentDao,
} from './space-parents.ts';
import type {SpaceRegistryDao} from './space-registry.ts';
import type {StateDaos} from './state-daos.ts';
import type {Unreadable} from './state-db.ts';
import {
	actsFor,
	admitChild,
	mayLeadStation,
	mayLinkChild,
	type Caller,
	type ChildAdmission,
	type ChildRefusal,
	type LeadRefusal,
	type NamedParent,
	type Stations,
} from './station.ts';
import {
	exitCode,
	ProcessError,
	processFailure,
	runProcess,
	startProcess,
	succeeded,
	textChunks,
	type ProcessOutcome,
	signalGroup,
} from './subprocess.ts';

export interface OpenSpaceCommandOptions {
	command: string;
	prompt: string;
	issueKey: string | null;
	resume?: boolean;
	profileName?: string;
	/** Launches the space's agent on this agent profile, which the space keeps. */
	agentProfileName?: string;
	/** The local branch a child space's branch starts from. */
	base?: string;
	/** The partner agent the space idow files an issue for is a child of. */
	partnerParent?: string;
	stationChef?: boolean;
	cwd: string;
	env: NodeJS.ProcessEnv;
	/** Resolves false when the space's agent didn't start after `since`. */
	waitForAgent?: (issueKey: string, since: number) => Promise<boolean>;
	registry: Pick<SpaceRegistryDao, 'add'>;
	/** Called with idow's pid once it runs, before its output is read. */
	onStarted?: (idowPid: number) => Promise<void>;
	/** Asks a running TUI to select the space once it lists it. */
	highlight?: Pick<HighlightDao, 'request'>;
}

const log = createLogger('open-space');

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

async function writeOutput(
	stream: NodeJS.WritableStream,
	text: string,
): Promise<void> {
	return new Promise((resolve, reject) => {
		stream.write(text, error => {
			if (error) reject(error);
			else resolve();
		});
	});
}

export type ConfirmNewIssueDeps = {
	isTTY: boolean;
	confirm: (question: string) => Promise<boolean>;
	printError: (message: string) => void;
};

export type ConfirmNewIssueOutcome = 'proceed' | 'cancelled' | 'rejected';

export async function confirmNewIssue(
	prompt: string,
	yes: boolean,
	deps: ConfirmNewIssueDeps,
): Promise<ConfirmNewIssueOutcome> {
	if (yes) return 'proceed';
	if (!deps.isTTY) {
		deps.printError(
			`"${prompt}" is not a known command or issue key, so opening it would file a new issue.\nPass --yes to file a new issue non-interactively, or run pappardelle --help for commands.`,
		);
		return 'rejected';
	}

	const ok = await deps.confirm(
		`Create a new issue "${prompt}" and open a space? [y/N] `,
	);
	return ok ? 'proceed' : 'cancelled';
}

export function defaultConfirmNewIssueDeps(): ConfirmNewIssueDeps {
	return {
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		confirm,
		printError(message) {
			console.error(message);
		},
	};
}

export type OpenRequest = {
	opener: Caller;
	/** Asked for outright, whatever the issue is. */
	stationChef: boolean;
	sousChefEnabled: boolean;
} & (
	| {issueKey: string; parent: NamedParent | null}
	// A description's issue is filed by idow, so it has no key to check
	// against a parent's issue yet. A partner agent has no issue to check it
	// against, so it alone may be named.
	| {issueKey: null; parent: (NamedParent & {kind: 'partner'}) | null}
);

/** Why an issue was not opened as a child space. */
export type ChildOpenRefusal =
	| ChildRefusal
	| {kind: 'lineage-unavailable'}
	| {kind: 'issue-not-found'}
	| {kind: 'parent-detached'}
	| {kind: 'branch-exists'}
	| GitFailed;

/** git could not say what the parent's worktree holds. */
type GitFailed = {kind: 'git-failed'; failure: string};

export type OpenRefusal =
	| {kind: 'child'; parent: string; reason: ChildOpenRefusal}
	| {kind: 'station-chef'; reason: LeadRefusal};

/**
 * Why an open is an ordinary space: `epic-unknown` when sous-chef mode would
 * have made its issue a station chef had the tracker said it is an epic, `plain`
 * otherwise.
 */
export type OrdinaryReason = 'plain' | 'epic-unknown';

/** An open that goes ahead, as what kind of space. */
export type OpenKind =
	| {kind: 'ordinary'; why: OrdinaryReason}
	| {
			kind: 'child';
			parent: string;
			/** Null when its branch starts from the default branch, under a partner. */
			baseBranch: string | null;
	  }
	/** A description under a partner: idow files the issue, then records the link. */
	| {kind: 'child-to-file'; parent: string}
	| {kind: 'station-chef'};

export type OpenDecision =
	| OpenKind
	| {kind: 'refused'; reason: OpenRefusal}
	| Unreadable;

/** Runs git in a directory. */
export type GitRunner = (
	cwd: string,
	args: string[],
) => Promise<ProcessOutcome>;

export type DecideOpenDeps = {
	daos: Pick<StateDaos, 'registry' | 'spaceIdentities'> & {
		spaceParents: Pick<SpaceParentDao, 'list' | 'record'>;
	};
	tracker: Pick<IssueTrackerProvider, 'getIssueLineage'>;
	git: GitRunner;
};

const GIT_TIMEOUT_MS = 5000;

export const runGit: GitRunner = async (cwd, args) =>
	runProcess('git', args, {cwd, timeoutMs: GIT_TIMEOUT_MS});

function gitFailed(outcome: ProcessOutcome): GitFailed {
	return {kind: 'git-failed', failure: processFailure(outcome)};
}

export async function checkedOutBranch(
	git: GitRunner,
	worktree: string,
): Promise<{kind: 'branch'; branch: string} | {kind: 'detached'} | GitFailed> {
	const outcome = await git(worktree, [...CURRENT_BRANCH_ARGS]);
	if (succeeded(outcome))
		return {kind: 'branch', branch: outcome.stdout.trim()};
	return exitCode(outcome) === 1 ? {kind: 'detached'} : gitFailed(outcome);
}

// git exits 1 for a ref that is not there. Any other failure leaves the
// branch unknown, and it may hold work.
async function findBranch(
	git: GitRunner,
	worktree: string,
	branch: string,
): Promise<{kind: 'exists'} | {kind: 'absent'} | GitFailed> {
	const outcome = await git(worktree, [
		'show-ref',
		'--verify',
		'--quiet',
		`refs/heads/${branch}`,
	]);
	if (succeeded(outcome)) return {kind: 'exists'};
	return exitCode(outcome) === 1 ? {kind: 'absent'} : gitFailed(outcome);
}

type ChildLink =
	| {kind: 'linked'; link: SpaceParent}
	| {kind: 'new'; link: SpaceParent}
	| {kind: 'refused'; reason: ChildOpenRefusal}
	| Unreadable;

/**
 * The link `child` opens under: the one recorded for it, or a new one from
 * the branch its parent has checked out now.
 */
async function linkChild(
	stations: Stations,
	admission: ChildAdmission,
	deps: DecideOpenDeps,
): Promise<ChildLink> {
	const {parent, child} = admission;
	const admitted = admitChild(stations, admission);
	if (admitted.kind !== 'unlinked') return admitted;
	if (admission.parentKind === 'partner')
		return {kind: 'new', link: {key: child, parent, kind: 'partner'}};
	const lineage = await deps.tracker.getIssueLineage(child);
	if (lineage.kind === 'unavailable')
		return {kind: 'refused', reason: {kind: 'lineage-unavailable'}};
	if (lineage.kind === 'not-found')
		return {kind: 'refused', reason: {kind: 'issue-not-found'}};
	const vouched = mayLinkChild(parent, lineage.lineage.parent);
	if (vouched.kind === 'refused') return vouched;

	const identity = deps.daos.spaceIdentities.get(parent);
	if (identity.kind === 'unreadable') return identity;
	if (identity.kind === 'unknown')
		return {kind: 'refused', reason: {kind: 'parent-not-open'}};
	const worktree = identity.identity.worktreePath;
	const checkedOut = await checkedOutBranch(deps.git, worktree);
	if (checkedOut.kind === 'git-failed')
		return {kind: 'refused', reason: checkedOut};
	if (checkedOut.kind === 'detached')
		return {kind: 'refused', reason: {kind: 'parent-detached'}};
	// A branch that is already there was not made from the parent's, and
	// may hold work, so it is neither reused nor reset.
	const taken = await findBranch(deps.git, worktree, child);
	if (taken.kind === 'git-failed') return {kind: 'refused', reason: taken};
	if (taken.kind === 'exists')
		return {kind: 'refused', reason: {kind: 'branch-exists'}};
	return {
		kind: 'new',
		link: {key: child, parent, kind: 'space', baseBranch: checkedOut.branch},
	};
}

/**
 * What opening `issueKey` is: an ordinary space, a child of `parent`, or a
 * station chef. A child's link is recorded here, before idow runs, so the child
 * is its parent's from the moment it is admitted, whatever becomes of the
 * open. A key with a link is that parent's child on every later open, with
 * or without the parent named.
 */
export async function decideOpen(
	request: OpenRequest,
	deps: DecideOpenDeps,
): Promise<OpenDecision> {
	const {issueKey, parent, stationChef} = request;
	if (issueKey === null) {
		if (parent === null) return stationChef ? {kind: 'station-chef'} : PLAIN;
		if (stationChef)
			return {kind: 'refused', reason: {kind: 'station-chef', reason: 'child'}};
		return actsFor(request.opener, parent.key)
			? {kind: 'child-to-file', parent: parent.key}
			: {
					kind: 'refused',
					reason: {
						kind: 'child',
						parent: parent.key,
						reason: {kind: 'not-own-space'},
					},
				};
	}

	const read = readStations(deps.daos);
	if (read.kind === 'unreadable') return read;
	const {stations} = read;
	if (parent === null) {
		if (stationChef) return askedStationChef(stations, issueKey);
		// Naming no parent claims no station, so the link is taken as it is,
		// with nothing asked of the opener or of the parent.
		const link = stations.parents.get(issueKey);
		return link
			? {kind: 'child', parent: link.parent, baseBranch: baseBranchOf(link)}
			: epicStationChef(stations, issueKey, request.sousChefEnabled, deps);
	}

	const identity = deps.daos.spaceIdentities.get(issueKey);
	if (identity.kind === 'unreadable') return identity;
	const linked = await linkChild(
		stations,
		{
			opener: request.opener,
			parent: parent.key,
			parentKind: parent.kind,
			child: issueKey,
			childHasSpace: identity.kind === 'identity',
		},
		deps,
	);
	if (linked.kind === 'unreadable') return linked;
	if (linked.kind === 'refused')
		return {
			kind: 'refused',
			reason: {kind: 'child', parent: parent.key, reason: linked.reason},
		};
	const {link} = linked;
	if (stationChef) {
		const lead = mayLeadStation(
			{...stations, parents: new Map(stations.parents).set(issueKey, link)},
			issueKey,
		);
		if (lead.kind === 'refused')
			return {
				kind: 'refused',
				reason: {kind: 'station-chef', reason: lead.reason},
			};
	}

	if (linked.kind === 'new') {
		if (link.kind === 'space') {
			// The tracker and git took a while to answer, and the parent may have
			// closed since.
			const lookup = deps.daos.registry.phase(link.parent);
			if (lookup.kind === 'unreadable') return lookup;
			if (lookup.kind === 'unknown' || lookup.phase !== 'open')
				return {
					kind: 'refused',
					reason: {
						kind: 'child',
						parent: parent.key,
						reason: {kind: 'parent-not-open'},
					},
				};
		}

		const recorded = await deps.daos.spaceParents.record(link);
		if (recorded.kind === 'refused')
			return {
				kind: 'refused',
				reason: {
					kind: 'child',
					parent: parent.key,
					reason: {kind: recorded.reason},
				},
			};
	}

	return {kind: 'child', parent: parent.key, baseBranch: baseBranchOf(link)};
}

/** An open that asks for a station chef, whatever the issue is. */
function askedStationChef(stations: Stations, issueKey: string): OpenDecision {
	const lead = mayLeadStation(stations, issueKey);
	return lead.kind === 'allowed'
		? {kind: 'station-chef'}
		: {kind: 'refused', reason: {kind: 'station-chef', reason: lead.reason}};
}

const PLAIN = {kind: 'ordinary', why: 'plain'} as const;

/**
 * An epic is a station chef from its first open in sous-chef mode. The mode
 * never refuses an open: an epic that can't lead a station opens as any other
 * space, and so does one the tracker can't vouch for. A key the tracker has no
 * issue for is left to idow, which reports it.
 */
async function epicStationChef(
	stations: Stations,
	issueKey: string,
	sousChefEnabled: boolean,
	deps: DecideOpenDeps,
): Promise<OpenDecision> {
	if (!sousChefEnabled) return PLAIN;
	const identity = deps.daos.spaceIdentities.get(issueKey);
	if (identity.kind === 'unreadable') return identity;
	if (identity.kind === 'identity') return PLAIN;
	const lineage = await deps.tracker.getIssueLineage(issueKey);
	if (lineage.kind === 'not-found') return PLAIN;
	if (lineage.kind === 'unavailable')
		return {kind: 'ordinary', why: 'epic-unknown'};
	if (lineage.lineage.kind !== 'epic') return PLAIN;
	return mayLeadStation(stations, issueKey).kind === 'allowed'
		? {kind: 'station-chef'}
		: PLAIN;
}

export type StationChefMarkRefusal = LeadRefusal | 'not-own-space' | 'no-space';

export type StationChefMark =
	| {kind: 'marked'}
	| {kind: 'already'}
	| {kind: 'refused'; reason: StationChefMarkRefusal}
	| Unreadable;

type MarkDeps = {
	daos: Pick<StateDaos, 'registry' | 'spaceIdentities' | 'spaceState'> & {
		spaceParents: Pick<SpaceParentDao, 'list'>;
	};
};

/**
 * Mark `key` a station chef, so every later launch of its agent opens on the
 * station-chef flow. A space marks only itself; the chef and main mark any.
 */
export async function markStationChef(
	caller: Caller,
	key: string,
	deps: MarkDeps,
): Promise<StationChefMark> {
	const check = checkStationChefMark(caller, key, deps);
	if (check.kind !== 'markable') return check;
	await deps.daos.spaceState.write(key, {stationChef: true});
	return {kind: 'marked'};
}

/** Whether `caller` may mark `key` a station chef, before anything is written. */
function checkStationChefMark(
	caller: Caller,
	key: string,
	{daos}: MarkDeps,
): Exclude<StationChefMark, {kind: 'marked'}> | {kind: 'markable'} {
	if (!actsFor(caller, key)) return {kind: 'refused', reason: 'not-own-space'};
	const read = readStations(daos);
	if (read.kind === 'unreadable') return read;
	const lead = mayLeadStation(read.stations, key);
	if (lead.kind === 'refused') return lead;
	const identity = daos.spaceIdentities.get(key);
	if (identity.kind === 'unreadable') return identity;
	if (identity.kind !== 'identity')
		return {kind: 'refused', reason: 'no-space'};
	const state = daos.spaceState.lookup(key);
	if (state.kind === 'unreadable') return state;
	if (state.kind === 'state' && state.state.stationChef === true)
		return {kind: 'already'};
	return {kind: 'markable'};
}

export type Promotion =
	| {
			kind: 'promoted';
			/** `no-type`: the tracker has no epic type, and `how` says so. */
			epic: {kind: 'made'} | {kind: 'no-type'; how: string};
			stationChef: 'marked' | 'already';
	  }
	| {
			kind: 'refused';
			reason:
				| {kind: 'mark'; reason: StationChefMarkRefusal}
				| {kind: 'tracker'; detail: string};
	  }
	| Unreadable;

/**
 * Make `key`'s issue an epic in the tracker, then mark its space a station
 * chef. Everything that would refuse the mark is checked first, so the
 * tracker is never changed for a space that can't lead a station.
 */
export async function promoteSpace(
	caller: Caller,
	key: string,
	deps: MarkDeps & {tracker: Pick<IssueTrackerProvider, 'makeIssueEpic'>},
): Promise<Promotion> {
	const check = checkStationChefMark(caller, key, deps);
	if (check.kind === 'unreadable') return check;
	if (check.kind === 'refused')
		return {kind: 'refused', reason: {kind: 'mark', reason: check.reason}};
	const epic = await deps.tracker.makeIssueEpic(key);
	if (epic.kind === 'failed')
		return {kind: 'refused', reason: {kind: 'tracker', detail: epic.detail}};
	if (check.kind === 'markable')
		await deps.daos.spaceState.write(key, {stationChef: true});
	return {
		kind: 'promoted',
		epic:
			epic.kind === 'written'
				? {kind: 'made'}
				: {kind: 'no-type', how: epic.how},
		stationChef: check.kind === 'markable' ? 'marked' : 'already',
	};
}

/** What idow is told about an open that goes ahead. */
export function idowOpenFlags(open: OpenKind): {
	base?: string;
	partnerParent?: string;
	stationChef: boolean;
} {
	return {
		base: open.kind === 'child' ? (open.baseBranch ?? undefined) : undefined,
		partnerParent: open.kind === 'child-to-file' ? open.parent : undefined,
		stationChef: open.kind === 'station-chef',
	};
}

/**
 * Count a child as starting from the moment its idow runs, so its parent stays
 * open. idow records the start itself only once it has fetched the issue and
 * made the worktree. The start is idow's from here on, under its pid: it lasts
 * as long as idow does, whatever becomes of this process.
 */
export async function recordChildStart(
	open: OpenKind,
	child: {key: string; idowPid: number},
	registry: Pick<SpaceRegistryDao, 'reserveStart'>,
): Promise<void> {
	if (open.kind !== 'child') return;
	try {
		await registry.reserveStart(child.key, child.idowPid);
	} catch (error) {
		// idow records it again and stops if it can't.
		log.warn(
			`Could not record that ${child.key} is starting`,
			error instanceof Error ? error : undefined,
		);
	}
}

export async function runOpenSpaceCommand(
	options: OpenSpaceCommandOptions,
): Promise<number> {
	const since = Date.now();
	let stdout = '';
	// idow's marker is read below, not shown to whoever reads its output.
	let partialLine = '';
	let code: number | null;
	let signal: NodeJS.Signals | number | null;
	let child: Bun.Subprocess<'inherit', 'pipe', 'inherit'> | undefined;
	let terminationSignal: NodeJS.Signals | undefined;
	const stopChild = (signal: NodeJS.Signals = 'SIGTERM') => {
		if (child?.pid) signalGroup(child, signal);
	};
	const handleOutputError = () => stopChild();
	const handleTermination = (signal: NodeJS.Signals) => {
		terminationSignal = signal;
		stopChild(signal);
	};
	process.stdout.on('error', handleOutputError);
	process.on('SIGINT', handleTermination);
	process.on('SIGTERM', handleTermination);
	process.on('SIGHUP', handleTermination);
	try {
		const args = [
			...(options.resume ? ['--resume'] : []),
			...buildNewSessionArgs(options.prompt, {
				profileName: options.profileName,
				agentProfileName: options.agentProfileName,
				base: options.base,
				partnerParent: options.partnerParent,
				stationChef: options.stationChef,
				inputIsIssueKey: options.issueKey !== null,
			}),
		];
		const started = startProcess(options.command, args, {
			cwd: options.cwd,
			env: options.env,
			// Setup commands must stop with idow when forwarding its output fails.
			detached: true,
			stdin: 'inherit',
			stdout: 'pipe',
			stderr: 'inherit',
		});
		if (started.kind !== 'started')
			throw new ProcessError(options.command, args, started);
		child = started.process;
		const idow = child;
		await options.onStarted?.(idow.pid);
		// Each write is awaited, so a reader slower than idow slows idow down
		// instead of filling this process's memory.
		const forward = async () => {
			for await (const chunk of textChunks(idow.stdout)) {
				stdout += chunk;
				const lines = (partialLine + chunk).split('\n');
				partialLine = lines.pop()!;
				await writeOutput(
					process.stdout,
					lines
						.filter(line => line !== IDOW_SKIPPED_AGENT_OVERRIDE)
						.map(line => `${line}\n`)
						.join(''),
				);
			}

			await writeOutput(
				process.stdout,
				partialLine === IDOW_SKIPPED_AGENT_OVERRIDE ? '' : partialLine,
			);
		};

		await Promise.all([idow.exited, forward()]);
		code = idow.exitCode;
		signal = idow.signalCode;
	} catch (error) {
		stopChild();
		await child?.exited;
		await writeOutput(
			process.stderr,
			`Failed to run idow: ${errorMessage(error)}\n`,
		);
		if (!process.stdout.errored)
			await writeOutput(process.stdout, '').catch(() => {});
		return 1;
	} finally {
		process.stdout.off('error', handleOutputError);
		process.off('SIGINT', handleTermination);
		process.off('SIGTERM', handleTermination);
		process.off('SIGHUP', handleTermination);
		if (terminationSignal) process.kill(process.pid, terminationSignal);
	}

	if (code !== 0) {
		if (signal)
			await writeOutput(process.stderr, `idow terminated by ${signal}\n`);
		return code ?? 1;
	}

	const issueKey = options.issueKey ?? extractIssueKeyFromIdowOutput(stdout);
	if (!issueKey) {
		await writeOutput(
			process.stderr,
			'Workspace setup completed, but could not register the space: no issue key found in idow output\n',
		);
		return 1;
	}

	try {
		await options.registry.add(issueKey);
	} catch (error) {
		await writeOutput(
			process.stderr,
			`Workspace setup completed, but could not register ${issueKey}: ${errorMessage(error)}\n`,
		);
		return 1;
	}

	if (options.highlight) {
		try {
			await options.highlight.request({issueKey, mode: 'select-when-listed'});
		} catch (error) {
			await writeOutput(
				process.stderr,
				`${issueKey} is open, but the TUI could not be asked to select it: ${errorMessage(error)}\n`,
			);
		}
	}

	if (options.agentProfileName && idowSkippedAgentOverride(stdout)) {
		await writeOutput(
			process.stderr,
			`${issueKey}: agent already running, ${options.agentProfileName} not applied\n`,
		);
	}

	if (options.waitForAgent && !(await options.waitForAgent(issueKey, since))) {
		await writeOutput(
			process.stderr,
			`${issueKey} is open, but its agent was not confirmed to start\n`,
		);
		return 3;
	}

	return 0;
}
