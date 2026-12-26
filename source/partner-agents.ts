import {homedir} from 'node:os';
import path from 'node:path';
import {
	checkAgentProfile,
	getCompanionCommand,
	getDangerouslySkipPermissions,
	getNamedAgentProfile,
	resolveAgentProfileName,
	workspaceAwareAgents,
	type PappardelleConfig,
	type ResolvedAgentProfile,
} from './config.ts';
import {
	bindResumeArgs,
	hasOwnOpencodeServer,
	isOpencodeCommand,
	quoteLaunchValue,
	renderAgentLaunchFlags,
	renderAgentPrompt,
	resumeOrLaunch,
} from './config-launch-flags.ts';
import {agentRulesFlags} from './companion-rules.ts';
import {
	mayBeElsewhere,
	type ConfigChecks,
	type References,
} from './config-checks.ts';
import {configError, type ConfigError} from './config-errors.ts';
import {expandHome} from './expand-home.ts';
import {isRecord} from './is-record.ts';
import {pathExists} from './path-exists.ts';
import {
	validateAutomations,
	type AutomationConfig,
} from './partner-automations.ts';
import {shellQuote} from './shell-quote.ts';
import {newSpaceIdentity, type SpaceIdentityDao} from './space-identity.ts';
import {childrenOf, type Stations} from './station.ts';
import {claudeProjectDir, type LaunchedAgentProfile} from './space-state.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';

/**
 * A session that runs outside Pappardelle, on its own tmux server. The
 * iMessage bots are the reason this exists: launchd starts each one through a
 * tmux copy that holds Full Disk Access (to read chat.db), so the inner tmux
 * server can't run them, and a second copy of a bot would answer every text
 * twice. Pappardelle only shows such a session; it never starts or kills it.
 */
export interface PartnerAgentAttach {
	/** `-L` socket name, or a socket path (starts with `/`) for `-S`. */
	socket: string;
	session: string;
	/**
	 * The tmux binary that runs that server, when it is not the `tmux` on
	 * PATH. A client and a server from different tmux builds can fail to talk,
	 * so the attach and the space tools use the server's own binary. A leading
	 * `~/` is the home folder. A missing file falls back to `tmux`.
	 */
	tmux?: string;
	/**
	 * Make the viewer an ordinary tmux client, which sets the size of the
	 * session's window when it is used. Off by default: the viewer attaches
	 * with ignore-size, so a client that a person attached keeps the size. tmux
	 * still sizes the window to the viewer when it is the only client.
	 */
	resize?: boolean;
}

/**
 * A permanent agent that sits in the top section of the rail beside the main
 * agent (the sous-chef). It has no issue and no worktree: it runs in the main
 * repo root, because it coordinates rather than codes.
 */
export interface PartnerAgentConfig {
	/** Shown left of the status icon. Falls back to the top-level `default_emoji`. */
	emoji?: string;
	/**
	 * What the partner is for, in a line. The sous-chef reads it on the board
	 * to know what to route to the partner, and the partner reads it as its
	 * role.
	 */
	description?: string;
	/**
	 * Agent profile to launch. Falls back to the top-level `agent_profile`.
	 * Pappardelle never launches an attach partner: there it only records the
	 * model and effort for the program that does, which reads them with
	 * `pappardelle agent-profile flags <name>`, and nothing falls back.
	 */
	agent_profile?: string;
	/** Prompt for the first launch only; a resume does not run it again. */
	initialization_command?: string;
	/**
	 * A file of standing instructions the partner is told to read at every
	 * launch: a path in the main checkout, `~/…` or absolute.
	 */
	instructions_file?: string;
	/** Show this external session in place of launching an agent. */
	attach?: PartnerAgentAttach;
	/** Scripts whose output Pappardelle sends to this partner. */
	automations?: AutomationConfig[];
}

export type PartnerAgent = PartnerAgentConfig & {name: string};

/**
 * Lowercase only, so a name can never read as an issue key (`STA-1`), and
 * never `main`, which is the sous-chef's row and session key.
 */
const NAME_PATTERN = /^[a-z][a-z\d_-]*$/;

export const MAX_DESCRIPTION_LENGTH = 120;

export function isPartnerAgentName(name: string): boolean {
	return NAME_PATTERN.test(name) && name !== 'main';
}

export function listPartnerAgents(
	config: Pick<PappardelleConfig, 'agents'> | null | undefined,
): PartnerAgent[] {
	return Object.entries(config?.agents ?? {}).map(([name, agent]) => ({
		...agent,
		name,
	}));
}

export function findPartnerAgent(
	config: Pick<PappardelleConfig, 'agents'> | null | undefined,
	name: string,
): PartnerAgent | undefined {
	const agent = config?.agents?.[name];
	return agent ? {...agent, name} : undefined;
}

/**
 * The attach partners, by key, with the tmux server and session each runs
 * in. The supervision verbs read and type into these sessions there, since
 * they aren't on the inner server.
 */
export function attachedPartnerSessions(
	config: Pick<PappardelleConfig, 'agents'> | null | undefined,
): Map<string, PartnerAgentAttach> {
	return new Map(
		listPartnerAgents(config).flatMap(agent =>
			agent.attach ? [[agent.name, agent.attach] as const] : [],
		),
	);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

export function validatePartnerAgents(
	value: unknown,
	references: References,
	checks: ConfigChecks,
): ConfigError[] {
	if (value === undefined) return [];
	if (!isRecord(value)) return [configError(['agents'], 'must be an object')];
	const errors: ConfigError[] = [];
	for (const [name, raw] of Object.entries(value)) {
		const prefix = ['agents', name];
		if (!isPartnerAgentName(name))
			errors.push(
				configError(
					prefix,
					'name must be lowercase letters, digits, - or _, start with a letter, and not be "main"',
				),
			);
		if (!isRecord(raw)) {
			errors.push(configError(prefix, 'must be an object'));
			continue;
		}

		for (const field of [
			'emoji',
			'description',
			'agent_profile',
			'initialization_command',
			'instructions_file',
		] as const) {
			if (raw[field] !== undefined && typeof raw[field] !== 'string')
				errors.push(configError([...prefix, field], 'must be a string'));
		}

		// It goes into the partner's MCP instructions, which Claude Code cuts
		// off past about 3 KB.
		const {description} = raw;
		if (typeof description === 'string' && /[\r\n]/.test(description.trim()))
			errors.push(
				configError([...prefix, 'description'], 'must be a single line'),
			);
		else if (
			typeof description === 'string' &&
			description.trim().length > MAX_DESCRIPTION_LENGTH
		)
			errors.push(
				configError(
					[...prefix, 'description'],
					`must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
				),
			);

		const profile = raw['agent_profile'];
		if (
			typeof profile === 'string' &&
			profile !== '' &&
			!references.agentProfiles.has(profile)
		)
			errors.push(
				configError(
					[...prefix, 'agent_profile'],
					`agent profile "${profile}" not found in agent_profiles`,
				),
			);

		const init = raw['initialization_command'];
		if (typeof init === 'string' && /[\r\n]/.test(init.trimEnd()))
			errors.push(
				configError(
					[...prefix, 'initialization_command'],
					'must be a single line',
				),
			);

		const instructions = raw['instructions_file'];
		if (
			typeof instructions === 'string' &&
			(!instructions.trim() || /[\r\n]/.test(instructions.trim()))
		)
			errors.push(
				configError(
					[...prefix, 'instructions_file'],
					'must be a path on one line',
				),
			);

		errors.push(...validateAutomations(raw['automations'], prefix));

		const {attach} = raw;
		if (attach === undefined) continue;
		if (!isRecord(attach)) {
			errors.push(configError([...prefix, 'attach'], 'must be an object'));
			continue;
		}

		for (const field of ['socket', 'session'] as const) {
			if (
				!isNonEmptyString(attach[field]) &&
				!mayBeElsewhere(attach[field], checks)
			)
				errors.push(
					configError(
						[...prefix, 'attach', field],
						'required non-empty string',
					),
				);
		}

		if (attach['tmux'] !== undefined && !isNonEmptyString(attach['tmux']))
			errors.push(
				configError(
					[...prefix, 'attach', 'tmux'],
					'must be a non-empty string',
				),
			);
		if (attach['resize'] !== undefined && typeof attach['resize'] !== 'boolean')
			errors.push(
				configError([...prefix, 'attach', 'resize'], 'must be a boolean'),
			);

		// Pappardelle launches nothing for an attach agent, so a launch prompt
		// would silently do nothing. An agent_profile stays: the program that
		// starts the agent reads its flags (`agent-profile flags`).
		for (const field of [
			'initialization_command',
			'instructions_file',
		] as const) {
			if (raw[field] !== undefined)
				errors.push(
					configError([...prefix, field], 'does not apply to an attach agent'),
				);
		}
	}

	return errors;
}

/** The tmux binary an attach partner's server runs, with `~/` expanded. */
export function attachTmuxBinary(
	attach: PartnerAgentAttach,
	home = homedir(),
): string | undefined {
	const binary = attach.tmux?.trim();
	if (!binary) return undefined;
	return expandHome(binary, home);
}

function partnerInstructionsFile(
	agent: PartnerAgentConfig,
	home: string,
): string | undefined {
	const file = agent.instructions_file?.trim();
	return file && expandHome(file, home);
}

/** The `-L name` or `-S path` words that name an attach partner's server. */
export function attachServerArgs(attach: PartnerAgentAttach): string[] {
	return [attach.socket.startsWith('/') ? '-S' : '-L', attach.socket];
}

/**
 * A tmux client on the agent's own server, as the program of the partner's
 * agent pane or block. `env -u TMUX` because under the tmux backend the pane
 * already sits in a tmux server, and tmux refuses to nest otherwise. `=`
 * makes the session target exact, so `bot` never matches `bot2`. The loop
 * attaches again whenever the client ends: when the session is down (a bot
 * that restarts, or launchd that has not started it yet) the pane says so and
 * retries, so the row shows the bot as soon as it is back. Ctrl-C while it
 * waits ends the loop and leaves the login shell (see buildShellLaunchArgs).
 */
export function buildAttachCommand(
	name: string,
	attach: PartnerAgentAttach,
	home = homedir(),
): string {
	const [flag, socket] = attachServerArgs(attach);
	const binary = attachTmuxBinary(attach, home);
	const pick = binary
		? `t=${shellQuote(binary)}; [ -x "$t" ] || t=tmux; `
		: 't=tmux; ';
	const size = attach.resize ? '' : ' -f ignore-size';
	const message = `${name} is not running (tmux ${flag} ${socket} has no session ${attach.session}). Retrying every 5s; Ctrl-C stops.`;
	return `${pick}while :; do env -u TMUX "$t" ${flag} ${quoteLaunchValue(socket!)} attach-session${size} -t ${shellQuote(`=${attach.session}`)} 2>/dev/null || { printf '\\033[2J\\033[H%s\\n' ${shellQuote(message)}; sleep 5; }; done`;
}

/**
 * The launch line for a partner agent. Unlike a workspace, a partner agent
 * with no recorded session starts fresh rather than with claude's
 * `--continue`: its directory is the main repo root, where `--continue` would
 * pick up the sous-chef's conversation.
 */
export function buildPartnerLaunchCommand(
	name: string,
	agentProfile: ResolvedAgentProfile,
	options: {
		skipPermissions: boolean;
		sessionId?: string;
		initializationCommand?: string;
		/** Read at every launch, so it is in the prompt of a resume too. */
		instructionsFile?: string;
		/** Pass the companion rules at launch, as workspace_aware_agents does. */
		rules?: boolean;
		/** Claude's auto memory folder for this partner; see partnerMemoryDir. */
		memoryDir?: string;
	},
): string {
	const parts = [agentProfile.command];
	if (agentProfile.isClaude && options.skipPermissions)
		parts.push('--dangerously-skip-permissions');
	if (agentProfile.args) parts.push(agentProfile.args);
	let base =
		parts.join(' ') +
		renderAgentLaunchFlags(agentProfile) +
		(options.rules ? agentRulesFlags(agentProfile.rulesArgs) : '');
	if (agentProfile.isClaude) base += ` --name ${quoteLaunchValue(name)}`;
	if (agentProfile.isClaude && options.memoryDir)
		base += ` --settings ${shellQuote(JSON.stringify({autoMemoryDirectory: options.memoryDir}))}`;

	const prompt = (...parts: Array<string | undefined>) => {
		const text = parts.filter(Boolean).join(' ');
		return text ? renderAgentPrompt(text, agentProfile.promptArgs) : '';
	};
	const instructions =
		options.instructionsFile &&
		`Read your standing instructions in ${options.instructionsFile} before anything else, and follow them.`;
	const init = options.initializationCommand?.trim();
	const prefix = agentProfile.skillPrefix;
	const command = init && (init.startsWith(prefix) ? init : prefix + init);
	const launch = base + prompt(command, instructions);

	const resumeArgs = options.sessionId
		? bindResumeArgs(agentProfile, options.sessionId)
		: undefined;
	if (!resumeArgs) return launch;
	return resumeOrLaunch(`${base} ${resumeArgs}${prompt(instructions)}`, launch);
}

/**
 * Partners taken out of `agents:` that still have a child open or starting.
 * They keep their sessions and row until their last child closes, since the
 * children report to them.
 */
export function heldPartners(
	config: Pick<PappardelleConfig, 'agents'> | null | undefined,
	stations: Stations,
): string[] {
	const unconfigured = new Set(
		[...stations.parents.values()]
			.filter(link => link.kind === 'partner' && !config?.agents?.[link.parent])
			.map(link => link.parent),
	);
	return [...unconfigured].filter(
		partner => childrenOf(stations, partner).length > 0,
	);
}

/**
 * Whether a partner launched on OpenCode, in `agents:` or held, has sessions
 * in the main checkout beside main's.
 */
export function sharesOpencodeDirectory(
	config: PappardelleConfig,
	stations: Stations,
	/** What Pappardelle last launched a partner on; an attach partner has none. */
	lastLaunched: (partner: string) => LaunchedAgentProfile | undefined,
): boolean {
	const held = heldPartners(config, stations);
	const configured = listPartnerAgents(config)
		.filter(agent => !agent.attach)
		.map(agent => agent.name);
	return [...configured, ...held].some(partner => {
		const last = lastLaunched(partner);
		if (!last) return false;
		// A profile deleted along with its partner may have been OpenCode's.
		return checkAgentProfile(config, last.name).kind === 'known'
			? isOpencodeCommand(getNamedAgentProfile(config, last.name).command)
			: !last.isClaude;
	});
}

/**
 * The session keys the startup reaper must keep: the registered workspaces,
 * every configured partner agent, whose sessions are not in the registry,
 * and the held partners that have stored session names. A partner removed
 * from the config with no child left is reaped like any orphan.
 */
export function keptSessionKeys(
	registered: Iterable<string>,
	config: Pick<PappardelleConfig, 'agents'> | null | undefined,
	stations: Stations,
	named: ReadonlySet<string>,
): Set<string> {
	const keys = new Set(registered);
	for (const agent of listPartnerAgents(config)) keys.add(agent.name);
	// The reaper reaps nothing when a kept key has no stored names.
	for (const partner of heldPartners(config, stations))
		if (named.has(partner)) keys.add(partner);
	return keys;
}

/**
 * What a partner was launched with that only a restart picks up. The
 * initialization command is left out: it is the first launch's prompt, and a
 * restart resumes. Undefined for a name that is not a configured partner.
 */
export function partnerLaunchKey(
	config: PappardelleConfig,
	repoName: string,
	name: string,
	home = homedir(),
): string | undefined {
	const agent = findPartnerAgent(config, name);
	if (!agent) return undefined;
	if (agent.attach) return JSON.stringify({attach: agent.attach});
	const profile = partnerAgentProfile(config, agent);
	return JSON.stringify({
		launch: buildPartnerLaunchCommand(name, profile, {
			skipPermissions: getDangerouslySkipPermissions(config),
			instructionsFile: partnerInstructionsFile(agent, home),
			rules: workspaceAwareAgents(config),
			memoryDir: partnerMemoryDir(repoName, name, home),
		}),
		env: profile.env,
		// The partner reads it in its MCP instructions, built when it starts.
		description: agent.description,
	});
}

/**
 * Where a partner keeps its Claude auto memory. Claude Code gives every
 * session in a repo one shared memory folder, so without this a partner
 * would load what the sous-chef and every space's agent saved, and they
 * would load what it saved: for a chat bot, things people told it. The
 * folder is outside the repo, so nothing in it reaches a commit.
 */
export function partnerMemoryDir(
	repoName: string,
	name: string,
	home = homedir(),
): string {
	return path.join(partnerDir(repoName, name, home), 'memory');
}

/**
 * Where an automation keeps what it needs between runs, given to it as
 * `PAPPARDELLE_AUTOMATION_STATE_DIR`. Pappardelle never deletes it: a
 * partner removed and added back picks up where its scripts left off.
 */
export function automationStateDir(
	repoName: string,
	partner: string,
	automation: string,
	home = homedir(),
): string {
	return path.join(
		partnerDir(repoName, partner, home),
		'automations',
		automation,
	);
}

/**
 * In an automation's state folder once a run has done well. Until then its
 * script is told it is on its first run, and deleting the folder starts over.
 */
export const RAN_MARKER = '.pappardelle-ran';

export async function isFirstRun(stateDir: string): Promise<boolean> {
	return !(await pathExists(path.join(stateDir, RAN_MARKER)));
}

function partnerDir(repoName: string, name: string, home: string): string {
	return path.join(home, '.pappardelle', 'repos', repoName, 'agents', name);
}

/**
 * The agent profile a partner runs: its own, else the top-level one. An
 * attach partner is started elsewhere, so nothing records what it last ran.
 */
export function partnerAgentProfile(
	config: PappardelleConfig,
	agent: PartnerAgent,
): ResolvedAgentProfile {
	// An empty string falls back, as `agent_profile: ''` does on a profile.
	const profile = getNamedAgentProfile(
		config,
		agent.agent_profile || resolveAgentProfileName(config),
	);
	return agent.attach ? profile : launchedPartnerProfile(profile);
}

/**
 * `profile` as a partner is launched on it. OpenCode's shared service runs
 * one MCP server for the main checkout, which answers a partner there as the
 * main space, so a launched partner's OpenCode gets a server of its own.
 */
export function launchedPartnerProfile(
	profile: ResolvedAgentProfile,
): ResolvedAgentProfile {
	return isOpencodeCommand(profile.command) && !hasOwnOpencodeServer(profile)
		? {
				...profile,
				args: profile.args ? `--standalone ${profile.args}` : '--standalone',
			}
		: profile;
}

/** A partner's row in the rail. */
export type PartnerAgentRow = {
	name: string;
	worktreePath: string | null;
	emoji?: string;
	/** Held: taken out of `agents:`, kept until its last child closes. */
	removed?: boolean;
};

/** How a partner agent's pane or block is started. */
export type PartnerLaunch = {
	/**
	 * The whole launch line: the agent, or the attach loop. `launched` is the
	 * profile with what its CLI needs at this start, such as Codex's MCP settings.
	 */
	command: (launched?: ResolvedAgentProfile) => string;
	/** True for an attach partner: nothing of the agent's own is started. */
	attached: boolean;
	profile: ResolvedAgentProfile;
	skipPermissions: boolean;
	rules: boolean;
	companionCommand: string;
	/** The file its launch prompt names, relative to the main checkout or absolute. */
	instructionsFile?: string;
};

/** Undefined when `name` is not a configured partner agent. */
export function resolvePartnerLaunch(
	config: PappardelleConfig,
	repoName: string,
	name: string,
	sessionId: (agentProfile: string) => string | undefined,
	home = homedir(),
): PartnerLaunch | undefined {
	const agent = findPartnerAgent(config, name);
	if (!agent) return undefined;
	const profile = partnerAgentProfile(config, agent);
	const skipPermissions = getDangerouslySkipPermissions(config);
	const rules = workspaceAwareAgents(config);
	const base = {
		profile,
		skipPermissions,
		rules,
		companionCommand: getCompanionCommand(config),
	};
	const {attach} = agent;
	if (attach)
		return {
			...base,
			attached: true,
			command: () => buildAttachCommand(name, attach, home),
		};
	const recorded = sessionId(profile.name);
	const instructionsFile = partnerInstructionsFile(agent, home);
	return {
		...base,
		attached: false,
		instructionsFile,
		command: (launched = profile) =>
			buildPartnerLaunchCommand(name, launched, {
				skipPermissions,
				sessionId: recorded,
				initializationCommand: agent.initialization_command,
				instructionsFile,
				rules,
				memoryDir: partnerMemoryDir(repoName, name, home),
			}),
	};
}

/**
 * The rail rows for the configured partner agents, in config order, then the
 * held ones, marked removed. A row without an emoji of its own takes
 * `default_emoji`, as the main row does.
 */
export function partnerAgentRows(
	config: Pick<PappardelleConfig, 'agents' | 'default_emoji'> | null,
	mainRepoRoot: string | null,
	held: readonly string[] = [],
): PartnerAgentRow[] {
	const configured = listPartnerAgents(config).map(agent => {
		const emoji = agent.emoji ?? config?.default_emoji;
		return {
			name: agent.name,
			worktreePath: mainRepoRoot,
			...(emoji === undefined ? {} : {emoji}),
		};
	});
	const removed = held.map(name => ({
		name,
		worktreePath: mainRepoRoot,
		removed: true,
		...(config?.default_emoji === undefined
			? {}
			: {emoji: config.default_emoji}),
	}));
	return [...configured, ...removed];
}

/**
 * Give each configured partner the identity a space gets when idow creates
 * it. A partner has no idow run: without this a runtime that looks a space
 * up by its stored names (tmux) can start nothing for it. A partner that has
 * an identity keeps its names, since its session may run under them.
 */
export async function recordPartnerIdentities(
	identities: Pick<SpaceIdentityDao, 'get' | 'moveCheckout'>,
	config: Pick<PappardelleConfig, 'agents'> | null | undefined,
	space: {repo: string; mainRoot: string; socket: string},
): Promise<void> {
	// A verb may run from another clone, and only a TUI start moves main.
	const main = identities.get(MAIN_WORKTREE_KEY);
	const {worktreePath, socket} =
		main.kind === 'identity'
			? {
					worktreePath: main.identity.worktreePath,
					socket: main.identity.tmux.socket,
				}
			: {worktreePath: space.mainRoot, socket: space.socket};
	for (const agent of listPartnerAgents(config)) {
		// One at a time: the store takes one writer.
		await identities.moveCheckout(
			newSpaceIdentity({
				repo: space.repo,
				key: agent.name,
				worktreePath,
				socket,
			}),
		);
	}
}

/**
 * The transcript of the session a partner's hook last recorded. A partner
 * shares the main checkout with the sous-chef (or runs wherever its own
 * process does), so the newest transcript of a folder, which is how a space's
 * is found, could be another agent's.
 */
export async function partnerTranscript(
	session: {sessionId: string; cwd?: string} | null | undefined,
	projectsDir?: string,
): Promise<string | null> {
	// The id names a file, so it may not climb out of the folder.
	if (
		!session?.sessionId ||
		!session.cwd ||
		!/^[\w-]+$/.test(session.sessionId)
	)
		return null;
	const file = path.join(
		claudeProjectDir(session.cwd, projectsDir),
		`${session.sessionId}.jsonl`,
	);
	return (await pathExists(file)) ? file : null;
}

/** An automation in `spaces_list`: what the config says, and how it is doing. */
export type AutomationEntry =
	| {
			name: string;
			kind: 'scheduled';
			every: string;
			when?: string;
			/** When its last run started. */
			lastRun?: number;
			minutesAgo?: number;
			/** Why its last run failed; absent when it did well. */
			failure?: string;
	  }
	| {
			name: string;
			kind: 'long-lived';
			running: boolean;
			/** Why it keeps ending; absent once it has stayed up. */
			failure?: string;
	  };

/**
 * A partner agent on the board that `pappardelle spaces` (spaces_list) shows
 * beside the spaces, so a coordinator sees every agent in the kitchen in one
 * call and can tell partners from spaces: a partner has no issue, worktree or
 * PR, and is never opened or closed.
 */
export type PartnerEntry = {
	name: string;
	/** launched: Pappardelle runs it. attached: it runs on its own tmux server. */
	kind: 'launched' | 'attached';
	emoji?: string;
	description?: string;
	/** The agent profile a launched partner runs. */
	agentProfile?: string;
	/** From the hook's record, as for a space; no_status when there is none. */
	status: string;
	currentTool?: string | null;
	lastUpdate?: number | null;
	minutesAgo?: number;
	sessionId?: string | null;
	/** Whether its agent runs: for an attached partner, its own tmux session. */
	running: boolean;
	/** An attached partner's own tmux server and session. */
	tmux?: {socket: string; session: string};
	/** Its latest prompt and the last reply to it, from its own transcript. */
	lastTurn?: {prompt: string; ts?: string; reply?: string};
	automations?: AutomationEntry[];
};
