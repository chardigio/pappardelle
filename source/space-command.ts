// `pappardelle space get` and `space list`: what a space is, answered from
// the stores, so agents, hooks and scripts stop deriving session names,
// worktree paths and state file locations from the issue key themselves.

import {parseArgs} from 'node:util';
import {errorMessage} from './error-message.ts';
import type {TerminalBackendName} from './backend.ts';
import type {
	AgentFactsLookup,
	SpacePanes,
	TerminalBackend,
	TmuxSessions,
	Unavailable,
} from './backend-port.ts';
import {createBackend, processBackendDeps, type Settings} from './backends.ts';
import {SPACE_HELP, SPACE_USAGE} from './cli-args.ts';
import {
	checkAgentProfile,
	DEFAULT_RESOLVED_AGENT_PROFILE,
	getNamedAgentProfile,
	getSpaceAgentProfile,
	roleLaunch,
	sousChefLaunch,
	unknownAgentProfileMessage,
	type ConfigLoad,
	type PappardelleConfig,
} from './config.ts';
import {inlineConfigErrors} from './config-errors.ts';
import {currentConfig, type ConfigRepository} from './config-repository.ts';
import {readCurrentBranch} from './git-status.ts';
import type {ProgramStatusInfo} from './program-status.ts';
import type {PipelineStatus} from './providers/types.ts';
import {readStations, type StationsLookup} from './space-parents-sqlite.ts';
import type {SpacePhase} from './space-registry.ts';
import {spaceRole, type SpaceRole} from './space-role.ts';
import type {SpaceState} from './space-state.ts';
import {
	callerSpace,
	mainRootOf,
	namedMainRoot,
	repoNameOf,
	type CheckoutLookup,
} from './space-target.ts';
import {compareSpaceNames, MAIN_WORKTREE_KEY} from './space-utils.ts';
import {parentOf} from './station.ts';
import {stateDaosByRepo, type StateDaos} from './state-daos.ts';
import type {Unreadable} from './state-db.ts';
import {readProcess} from './subprocess.ts';
import {mergeProgramStatus} from './workspace-status.ts';

const STATUS_FIELDS = [
	'status',
	'app',
	'kind',
	'tool',
	'activity',
	'progress',
	'title',
	'message',
	'source',
] as const;

export type SpaceStatus = Pick<
	ProgramStatusInfo,
	(typeof STATUS_FIELDS)[number]
>;

export type SpaceRecord = {
	repo: string;
	key: string;
	/** `closed` when the space is not open but its state is still stored. */
	phase: SpacePhase | 'closed';
	/** The space it was opened under, while that space is open. */
	parent: string | null;
	role: SpaceRole;
	/** The first prompt its role launches its agent on, at every launch. */
	launchPrompt: string | null;
	title: string | null;
	/** Null, as `tmux` is, for a space closed before identities were stored. */
	worktreePath: string | null;
	branch: string | null;
	profile: string | null;
	/** Agent profile to its recorded session id. */
	agentSessions: Record<string, string>;
	/** Null under backends that run no tmux sessions. */
	tmux: TmuxSessions | null;
	panes: {agent: string | null; companion: string | null};
	prNumber: number | null;
	prLinks: Array<{url: string; number: number; remoteBranch: string}>;
	pipeline: PipelineStatus | null;
	unresolvedCommentCount: number | null;
	status: SpaceStatus | null;
	/**
	 * Why the terminal runtime could not be asked about the agent; `status` is
	 * then the hook's last record. Null when it answered or was not asked.
	 */
	runtimeUnavailable: string | null;
};

/**
 * The parts of a record read only when asked for: each starts a process, or
 * reads a store whose failure must not fail lookups that don't need it.
 */
export type SpaceGroup = 'panes' | 'branch' | 'status' | 'agentSessions';
const ALL_GROUPS: ReadonlySet<SpaceGroup> = new Set([
	'panes',
	'branch',
	'status',
	'agentSessions',
]);

/** When the terminal runtime could not be asked what runs in a space. */
const RUNTIME_UNAVAILABLE_EXIT = 4;

export type SpaceLookup =
	| {kind: 'space'; record: SpaceRecord}
	| {kind: 'unknown'}
	/** The registry lacks the key, and the runtime could not say whether it is starting. */
	| Unavailable
	| Unreadable;

export type SpaceDaos = Pick<
	StateDaos,
	| 'registry'
	| 'spaceParents'
	| 'spaceIdentities'
	| 'spaceState'
	| 'agentSessions'
	| 'claudeStatus'
>;

/** What `pappardelle space` asks of a repo's backend. */
export type SpaceBackend = Pick<TerminalBackend, 'runtime' | 'tmuxDetails'>;

export type SpaceCommandDeps = {
	/** The checkout the command runs in. */
	checkout: () => CheckoutLookup;
	daos: (repo: string) => SpaceDaos;
	env: NodeJS.ProcessEnv;
	cwd: string;
	backend: (repo: string) => Promise<SpaceBackend>;
	/** The branch checked out in a directory; null when detached or missing. */
	gitBranch: (directory: string) => Promise<string | null>;
	/** A typed issue key as Pappardelle normalizes it. */
	resolveKey: (raw: string) => Promise<string>;
	/** The config, read only for a space whose role or prompt depends on it. */
	config: () => Promise<ConfigLoad>;
	out: (text: string) => void;
	err: (text: string) => void;
};

/** Where a space's record is read: its key, in its repo. */
type SpaceAt = {key: string; repo: string};

/**
 * The space a record is read for. `agentProfile` is the one an open is about
 * to launch it on, which the space has not recorded yet.
 */
type RecordOf = SpaceAt & {agentProfile?: string};

type PhaseLookup =
	| {kind: 'phase'; phase: SpaceRecord['phase']}
	| {kind: 'unknown'}
	| Unavailable
	| Unreadable;

async function storedPhase(
	{key, repo}: SpaceAt,
	daos: SpaceDaos,
	backend: SpaceBackend,
	state: SpaceState | null,
): Promise<PhaseLookup> {
	if (key === MAIN_WORKTREE_KEY) return {kind: 'phase', phase: 'open'};
	const lookup = daos.registry.phase(key);
	if (lookup.kind !== 'unknown') return lookup;
	// The registry lacks a space idow is still setting up wherever idow does
	// not register it as it starts: without lifecycle records it is added only
	// once idow finishes, and idow run by hand never registers it. A running
	// agent is what shows such a space exists.
	const agent = await backend.runtime.agentFacts({repo, key});
	if (agent.kind === 'unavailable') return agent;
	if (agent.kind === 'agent' && !agent.facts.exited)
		return {kind: 'phase', phase: 'starting'};
	return state ? {kind: 'phase', phase: 'closed'} : {kind: 'unknown'};
}

function statusOf(info: ProgramStatusInfo | null): SpaceStatus | null {
	if (!info) return null;
	const status: Record<string, unknown> = {};
	for (const field of STATUS_FIELDS) {
		if (info[field] !== undefined) status[field] = info[field];
	}

	return status as SpaceStatus;
}

/**
 * What a space is to the others, and the prompt that role launches its agent
 * on: the agent profile an open is about to launch, else the space's own.
 * Only main's role and a station chef's prompt depend on the config; an invalid
 * one holds the prompt back, as it does the launch.
 */
async function roleOf(
	{key, agentProfile}: Pick<RecordOf, 'key' | 'agentProfile'>,
	state: SpaceState | null,
	parent: string | null,
	readConfig: () => Promise<ConfigLoad>,
): Promise<Pick<SpaceRecord, 'role' | 'launchPrompt'>> {
	const marks = {stationChef: state?.stationChef === true, parent};
	const load =
		key === MAIN_WORKTREE_KEY || marks.stationChef
			? await readConfig()
			: undefined;
	const config = load?.kind === 'valid' ? load.config : null;
	const role = spaceRole(key, sousChefLaunch(config) !== undefined, marks);
	if (!load || load.kind === 'invalid') return {role, launchPrompt: null};
	const launchedIn = (config: PappardelleConfig) =>
		agentProfile === undefined
			? getSpaceAgentProfile(config, key, state)
			: getNamedAgentProfile(
					config,
					agentProfile,
					state?.issueTitle,
					state?.profile,
				);
	const profile = config ? launchedIn(config) : DEFAULT_RESOLVED_AGENT_PROFILE;
	return {
		role,
		launchPrompt: roleLaunch(role, config, profile).prompt ?? null,
	};
}

/**
 * How a record reads what runs: for one space on its own, or for each space
 * from one listing of the repo's agents and one of the tmux panes.
 */
type RunningReads = {
	facts: (space: SpaceAt) => Promise<AgentFactsLookup>;
	/** Null under backends that run no tmux sessions. */
	panes: ((space: SpaceAt) => SpacePanes) | null;
	stations: () => StationsLookup;
};

async function oneSpaceReads(
	deps: SpaceCommandDeps,
	repo: string,
): Promise<RunningReads> {
	const backend = await deps.backend(repo);
	return {
		facts: async space => backend.runtime.agentFacts(space),
		panes: backend.tmuxDetails?.panes() ?? null,
		stations: () => readStations(deps.daos(repo)),
	};
}

export async function spaceRecord(
	{key, repo, agentProfile}: RecordOf,
	deps: SpaceCommandDeps,
	groups: ReadonlySet<SpaceGroup>,
	given?: RunningReads,
): Promise<SpaceLookup> {
	const reads = given ?? (await oneSpaceReads(deps, repo));
	const daos = deps.daos(repo);
	const backend = await deps.backend(repo);
	const space = {key, repo};
	const stateLookup = daos.spaceState.lookup(key);
	if (stateLookup.kind === 'unreadable') return stateLookup;
	const state = stateLookup.kind === 'state' ? stateLookup.state : null;
	const identityLookup = daos.spaceIdentities.get(key);
	if (identityLookup.kind === 'unreadable') return identityLookup;
	const identity =
		identityLookup.kind === 'identity' ? identityLookup.identity : null;
	const phase = await storedPhase(space, daos, backend, state);
	if (phase.kind !== 'phase') return phase;
	const stations = reads.stations();
	if (stations.kind === 'unreadable') return stations;
	const agentSessions = groups.has('agentSessions')
		? daos.agentSessions.sessions(key)
		: {kind: 'sessions' as const, sessions: {}};
	if (agentSessions.kind === 'unreadable') return agentSessions;

	const branch =
		identity && groups.has('branch')
			? await deps.gitBranch(identity.worktreePath)
			: null;
	const panes =
		reads.panes && groups.has('panes')
			? reads.panes(space)
			: {agent: null, companion: null};
	let status: ProgramStatusInfo | null = null;
	let runtimeUnavailable: string | null = null;
	if (groups.has('status')) {
		const facts = await reads.facts(space);
		if (facts.kind === 'unavailable') runtimeUnavailable = facts.reason;
		status = mergeProgramStatus(
			await daos.claudeStatus.read(
				await daos.claudeStatus.readableKey(repo, key),
			),
			facts.kind === 'agent' ? facts.facts.reported : null,
		);
	}

	const parent = parentOf(stations.stations, key);
	return {
		kind: 'space',
		record: {
			repo,
			key,
			phase: phase.phase,
			parent,
			...(await roleOf({key, agentProfile}, state, parent, deps.config)),
			title: state?.issueTitle ?? null,
			worktreePath: identity?.worktreePath ?? null,
			branch,
			profile: state?.profile ?? null,
			agentSessions: agentSessions.sessions,
			tmux: backend.tmuxDetails?.sessions(space) ?? null,
			panes,
			prNumber: state?.prNumber ?? null,
			prLinks: (state?.prLinks ?? []).map(({url, number, remoteBranch}) => ({
				url,
				number,
				remoteBranch,
			})),
			pipeline: state?.pipeline ?? null,
			unresolvedCommentCount: state?.unresolvedCommentCount ?? null,
			status: statusOf(status),
			runtimeUnavailable,
		},
	};
}

const STORED = 'stored';
/** `agentSessions` is keyed by agent profile, so any one name below it is a path. */
const ANY_KEY = 'any-key';
type SchemaNode =
	| SpaceGroup
	| typeof STORED
	| typeof ANY_KEY
	| {[field: string]: SchemaNode};

/** The paths `--field` accepts, and the group each one needs. */
const SCHEMA: SchemaNode = {
	repo: STORED,
	key: STORED,
	phase: STORED,
	parent: STORED,
	role: STORED,
	launchPrompt: STORED,
	title: STORED,
	worktreePath: STORED,
	branch: 'branch',
	profile: STORED,
	agentSessions: ANY_KEY,
	tmux: {
		socket: STORED,
		socketFlag: STORED,
		agentSession: STORED,
		companionSession: STORED,
		legacyAgentSession: STORED,
		agentTarget: STORED,
		companionTarget: STORED,
	},
	panes: {agent: 'panes', companion: 'panes'},
	prNumber: STORED,
	prLinks: STORED,
	pipeline: STORED,
	unresolvedCommentCount: STORED,
	status: Object.fromEntries(
		STATUS_FIELDS.map(field => [field, 'status' as const]),
	),
	runtimeUnavailable: 'status',
};

function leafGroups(node: SchemaNode): SpaceGroup[] {
	if (node === STORED) return [];
	if (node === ANY_KEY) return ['agentSessions'];
	if (typeof node === 'string') return [node];
	return Object.values(node).flatMap(inner => leafGroups(inner));
}

/** The groups a field path needs, or null when no record has the path. */
function groupsOf(path: string): SpaceGroup[] | null {
	const parts = path.split('.');
	let node = SCHEMA;
	for (const [index, part] of parts.entries()) {
		if (node === ANY_KEY)
			return index === parts.length - 1 && part ? leafGroups(node) : null;
		if (typeof node === 'string' || !Object.hasOwn(node, part)) return null;
		node = node[part]!;
	}

	return leafGroups(node);
}

function valueAt(record: SpaceRecord, path: string): unknown {
	let value: unknown = record;
	for (const part of path.split('.')) {
		value =
			value && typeof value === 'object'
				? (value as Record<string, unknown>)[part]
				: undefined;
	}

	return value ?? null;
}

function fieldText(value: unknown): string {
	if (value === null) return '';
	return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function plainLines(value: unknown, prefix: string): string[] {
	if (Array.isArray(value)) {
		return [
			`${prefix}: ${value.map(item => (item as {url: string}).url).join(' ')}`,
		];
	}

	if (value && typeof value === 'object') {
		return Object.entries(value).flatMap(([field, inner]) =>
			plainLines(inner, prefix ? `${prefix}.${field}` : field),
		);
	}

	return [`${prefix}: ${fieldText(value ?? null)}`];
}

function table(records: SpaceRecord[]): string {
	const rows = [
		['KEY', 'PHASE', 'STATUS', 'BRANCH', 'TITLE'],
		...records.map(record => [
			record.key,
			record.phase,
			record.status?.status ?? '',
			record.branch ?? '',
			record.title ?? '',
		]),
	];
	const widths = rows[0]!.map((_, column) =>
		Math.max(...rows.map(row => row[column]!.length)),
	);
	return rows
		.map(row =>
			row
				.map((cell, column) =>
					column === row.length - 1 ? cell : cell.padEnd(widths[column]!),
				)
				.join('  ')
				.trimEnd(),
		)
		.join('\n');
}

function usage(deps: SpaceCommandDeps, message?: string): number {
	if (message) deps.err(message);
	deps.err(SPACE_USAGE);
	return 2;
}

const NOT_IN_A_REPO =
	"Not in a git repository; run it from a checkout of the space's repo";

type Target =
	| ({kind: 'space'; typed: boolean} & SpaceAt)
	| {kind: 'not-in-a-space'}
	| {kind: 'not-in-a-repo'};

/** The space to answer for, and the repo it belongs to. */
async function target(
	raw: string | undefined,
	deps: SpaceCommandDeps,
): Promise<Target> {
	const checkout = deps.checkout();
	if (raw !== undefined) {
		const repo = repoNameOf(checkout);
		return repo === undefined
			? {kind: 'not-in-a-repo'}
			: {kind: 'space', key: raw, repo, typed: true};
	}
	const caller = await callerSpace({
		env: deps.env,
		cwd: deps.cwd,
		checkout,
		identities: repo => deps.daos(repo).spaceIdentities,
	});
	if (caller.kind === 'none') return {kind: 'not-in-a-space'};
	if (caller.kind === 'cwd')
		return {
			kind: 'space',
			key: caller.key,
			repo: caller.checkout.repoName,
			typed: false,
		};
	// A session started in a nested repo has a git dir that names that repo,
	// so its own space's repo comes from its environment.
	const repo = deps.env['PAPPARDELLE_REPO']?.trim() || repoNameOf(checkout);
	return repo === undefined
		? {kind: 'not-in-a-repo'}
		: {kind: 'space', key: caller.key, repo, typed: false};
}

async function runGet(args: string[], deps: SpaceCommandDeps): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({
			args,
			allowPositionals: true,
			options: {
				json: {type: 'boolean'},
				field: {type: 'string', multiple: true},
				'agent-profile': {type: 'string'},
			},
		});
	} catch (error) {
		return usage(deps, errorMessage(error));
	}

	const {values, positionals} = parsed;
	if (positionals.length > 1) return usage(deps, 'space get takes one KEY');
	const fields = values.field ?? [];
	const groups = new Set<SpaceGroup>();
	for (const field of fields) {
		const needed = field ? groupsOf(field) : null;
		if (!needed) return usage(deps, `No field ${field || '(empty)'}`);
		for (const group of needed) groups.add(group);
	}

	const agentProfile = values['agent-profile'];
	if (agentProfile !== undefined) {
		const load = await deps.config();
		const check =
			load.kind === 'valid'
				? checkAgentProfile(load.config, agentProfile)
				: undefined;
		if (check?.kind === 'unknown')
			return usage(deps, unknownAgentProfileMessage(agentProfile, check.names));
	}

	const wanted = fields.length > 0 ? groups : ALL_GROUPS;
	const space = await target(positionals[0], deps);
	if (space.kind === 'not-in-a-repo') {
		deps.err(NOT_IN_A_REPO);
		return 1;
	}

	if (space.kind === 'not-in-a-space') {
		deps.err('Not in a Pappardelle space; pass a KEY');
		return 1;
	}

	const read = {...space, agentProfile};
	let lookup = await spaceRecord(read, deps, wanted);
	// A key as typed (`5`, `sta-5`) is no stored key, and the runtime is asked
	// whether it is starting before Pappardelle's own resolution is tried.
	if (
		(lookup.kind === 'unknown' || lookup.kind === 'unavailable') &&
		space.typed
	) {
		const resolved = await deps.resolveKey(space.key);
		if (resolved !== space.key) {
			const again = await spaceRecord({...read, key: resolved}, deps, wanted);
			if (again.kind !== 'unknown' || lookup.kind === 'unknown') lookup = again;
		}
	}

	if (lookup.kind === 'unknown') {
		deps.err(`No space ${space.key}`);
		return 1;
	}

	if (lookup.kind === 'unreadable') {
		deps.err(
			`Could not read the state of ${space.key}: ${errorMessage(lookup.error)}`,
		);
		return 3;
	}

	if (lookup.kind === 'unavailable') {
		deps.err(
			`Could not ask the terminal runtime whether ${space.key} is starting: ${lookup.reason}`,
		);
		return RUNTIME_UNAVAILABLE_EXIT;
	}

	const {record} = lookup;
	if (fields.length === 1) deps.out(fieldText(valueAt(record, fields[0]!)));
	else if (fields.length > 1)
		deps.out(
			JSON.stringify(
				Object.fromEntries(
					fields.map(field => [field, valueAt(record, field)]),
				),
			),
		);
	else if (values.json) deps.out(JSON.stringify(record, null, 2));
	else deps.out(plainLines(record, '').join('\n'));
	if (record.runtimeUnavailable === null) return 0;
	deps.err(
		`Could not ask the terminal runtime about ${record.key}'s agent; its status is the hook's last record: ${record.runtimeUnavailable}`,
	);
	return RUNTIME_UNAVAILABLE_EXIT;
}

async function runList(
	args: string[],
	deps: SpaceCommandDeps,
): Promise<number> {
	let json: boolean | undefined;
	try {
		({
			values: {json},
		} = parseArgs({args, options: {json: {type: 'boolean'}}}));
	} catch (error) {
		return usage(deps, errorMessage(error));
	}

	const repo = repoNameOf(deps.checkout());
	if (repo === undefined) {
		deps.err(NOT_IN_A_REPO);
		return 1;
	}

	let open: string[];
	try {
		open = deps.daos(repo).registry.openSpaces();
	} catch (error) {
		deps.err(`Could not read the open spaces: ${errorMessage(error)}`);
		return 3;
	}

	const keys = [MAIN_WORKTREE_KEY, ...open.sort(compareSpaceNames)];
	const backend = await deps.backend(repo);
	const listing = backend.runtime.agents(repo);
	const stations = readStations(deps.daos(repo));
	const reads: RunningReads = {
		async facts({key}) {
			const listed = await listing;
			if (listed.kind === 'unavailable') return listed;
			const facts = listed.facts.get(key);
			return facts ? {kind: 'agent', facts} : {kind: 'no-session'};
		},
		panes: backend.tmuxDetails?.panes() ?? null,
		stations: () => stations,
	};
	const lookups = await Promise.all(
		keys.map(async key => spaceRecord({key, repo}, deps, ALL_GROUPS, reads)),
	);
	const records: SpaceRecord[] = [];
	const unreadable: string[] = [];
	for (const [index, lookup] of lookups.entries()) {
		if (lookup.kind === 'unreadable')
			unreadable.push(
				`Could not read the state of ${keys[index]!}: ${errorMessage(lookup.error)}`,
			);
		else if (lookup.kind === 'space') records.push(lookup.record);
	}

	deps.out(json ? JSON.stringify(records, null, 2) : table(records));
	for (const line of unreadable) deps.err(line);
	if (unreadable.length > 0) return 3;
	const listed = await listing;
	if (listed.kind !== 'unavailable') return 0;
	deps.err(
		`Could not ask the terminal runtime about the agents; each status is the hook's last record: ${listed.reason}`,
	);
	return RUNTIME_UNAVAILABLE_EXIT;
}

/**
 * Exit codes: 0, 1 for no such space, 2 for usage, 3 when a store cannot be
 * read, 4 when the terminal runtime could not be asked.
 */
export async function runSpaceCommand(
	argv: string[],
	deps: SpaceCommandDeps,
): Promise<number> {
	const [verb, ...args] = argv;
	if (verb === '--help' || verb === '-h' || args.includes('--help')) {
		deps.out(SPACE_HELP);
		return 0;
	}

	if (verb === 'get') return runGet(args, deps);
	if (verb === 'list') return runList(args, deps);
	return usage(deps);
}

export async function gitBranch(directory: string): Promise<string | null> {
	try {
		return await readCurrentBranch(async args => {
			const stdout = await readProcess('git', args, {
				cwd: directory,
				timeoutMs: 5000,
			});
			return stdout.trim();
		});
	} catch {
		return null;
	}
}

/**
 * The checkout for `--repo`, which idow passes from wherever it runs: only
 * the main checkout has to be known, as PAPPARDELLE_MAIN_REPO_ROOT names it.
 */
function namedRepo(
	repoName: string,
	here: CheckoutLookup,
	env: NodeJS.ProcessEnv,
): CheckoutLookup {
	const mainRoot =
		namedMainRoot(env) ??
		(here.kind === 'not-in-a-repo' ? undefined : mainRootOf(here));
	if (mainRoot === undefined) return {kind: 'not-in-a-repo'};
	const repoRoot = here.kind === 'checkout' ? here.checkout.repoRoot : mainRoot;
	return {kind: 'checkout', checkout: {repoName, repoRoot, mainRoot}};
}

export function defaultSpaceCommandDeps(options: {
	settings: Settings;
	/** The repo to answer for, in place of the one the checkout names. */
	repo?: string;
	resolveKey: (raw: string) => Promise<string>;
	/** The configured backend, read only when a record needs it. */
	backendName: () => Promise<TerminalBackendName>;
	config: () => Promise<ConfigRepository>;
	/** The checkout this process runs in. */
	checkout: CheckoutLookup;
	env: NodeJS.ProcessEnv;
}): SpaceCommandDeps {
	const {settings, repo, resolveKey, backendName, config, checkout, env} =
		options;
	const mainRoot =
		checkout.kind === 'not-in-a-repo' ? undefined : mainRootOf(checkout);
	const daos = stateDaosByRepo({settings: settings.state});
	const backends = new Map<string, Promise<SpaceBackend>>();
	let load: Promise<ConfigLoad> | undefined;
	return {
		async config() {
			load ??= (async () => {
				const {load: read} = await currentConfig(config);
				if (read.kind === 'invalid')
					console.error(
						`.pappardelle.yml is invalid: ${inlineConfigErrors(read.errors)}`,
					);
				return read;
			})();
			return load;
		},
		checkout: () =>
			repo === undefined ? checkout : namedRepo(repo, checkout, env),
		daos,
		async backend(forRepo) {
			const known = backends.get(forRepo);
			if (known) return known;
			const backend = (async () =>
				createBackend(
					await backendName(),
					await processBackendDeps(daos(forRepo), {
						settings,
						config: await config(),
						checkout: {repoName: forRepo, mainRoot},
					}),
				))();
			backends.set(forRepo, backend);
			return backend;
		},
		resolveKey,
		env: process.env,
		cwd: process.cwd(),
		gitBranch,
		out: text => console.log(text),
		err: text => console.error(text),
	};
}
