// How a space's agent and companion are launched, whichever backend runs them.
//
// Everything a launch needs that is not about the terminal it runs in lives
// here: the folder-trust writes, the companion rules, the recorded agent
// profile, the command and the env. Each backend takes the result and starts
// it in its own way, so an agent started under tmux and one started as an hc
// terminal run the same command with the same env.

import {
	chmod,
	mkdir,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import type {TerminalBackendName} from './backend.ts';
import type {
	EnsureOutcome,
	HeldBackReason,
	Prepared,
	PreparedLaunch,
	SpaceRef,
	StartPolicy,
} from './backend-port.ts';
import type {AgentSessionsDao} from './agent-sessions.ts';
import {agentRulesFlags, installAgentRules} from './companion-rules.ts';
import {
	DEFAULT_COMPANION_COMMAND,
	DEFAULT_RESOLVED_AGENT_PROFILE,
	getCompanionCommand,
	getDangerouslySkipPermissions,
	resumeAgentProfile,
	mainSessionName,
	roleLaunch,
	sousChefLaunch,
	workspaceAwareAgents,
	type AgentLaunch,
	type ConfigLoad,
	type PappardelleConfig,
	type ResolvedAgentProfile,
} from './config.ts';
import type {ConfigError} from './config-errors.ts';
import {
	bindResumeArgs,
	isAgyCommand,
	isCodexCommand,
	quoteLaunchValue,
	renderAgentLaunchFlags,
	renderAgentPrompt,
	resumeOrLaunch,
} from './config-launch-flags.ts';
import {reportWhileInvalid} from './config-report.ts';
import {codexPartnerArgs, codexRemoteArgs} from './codex-daemon.ts';
import {createLogger} from './logger.ts';
import type {PaneLaunchFiles} from './resume-launch.ts';
import {restoreScript} from './resume-panes.ts';
import {readStations} from './space-parents-sqlite.ts';
import {agentHome, profileSideCommand} from './side-command.ts';
import {spaceRole} from './space-role.ts';
import {agentSessionEnv, sessionEnv} from './spawn-env.ts';
import type {StateDaos} from './state-daos.ts';
import {parentOf} from './station.ts';
import {
	lastRunAgentProfile,
	type LastRunLookup,
	type SpaceStateDao,
} from './space-state.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {resolvePartnerLaunch, type PartnerLaunch} from './partner-agents.ts';
import {pathExists} from './path-exists.ts';

const log = createLogger('agent-launch');

export const EXISTING_ONLY: StartPolicy = {
	kind: 'existing-only',
	because: 'invalid-config',
};
/** A partner taken out of `agents:` whose children still hold it. */
export const PARTNER_REMOVED: StartPolicy = {
	kind: 'existing-only',
	because: 'partner-removed',
};
export const LAST_RUN_UNREADABLE: StartPolicy = {
	kind: 'existing-only',
	because: 'last-run-unreadable',
};

/** Whether an ensure left the program running, started now or before. */
export function ensuredRunning(outcome: EnsureOutcome): boolean {
	return outcome.kind === 'running' || outcome.kind === 'started';
}

/** What a launch needs to know of the process preparing it. */
export type LaunchContext = {
	backend: TerminalBackendName;
	/** The main checkout, or undefined when it can't be found: the hook can still work it out. */
	mainRepoRoot(): string | undefined;
	/** A space's stored worktree, or null when it has none or it is gone. */
	worktreePath(key: string): Promise<string | null>;
	/** The state database, which the agent's hook writes to. */
	stateDb: string;
};

export type AgentLaunchDeps = LaunchContext & {
	states: Pick<SpaceStateDao, 'write'>;
};

export type AgentLaunchInputs = {
	/** Where the agent runs; the space's stored worktree when absent. */
	worktreePath?: string;
	skipPermissions: boolean;
	profile: ResolvedAgentProfile;
	sessionId?: string;
	launch?: AgentLaunch;
	/** A partner agent's launch line, in place of the one built from the profile. */
	partner?: Pick<PartnerLaunch, 'command' | 'attached' | 'instructionsFile'>;
};

export type CompanionLaunchInputs = {
	/** Where the companion runs; the space's stored worktree when absent. */
	worktreePath?: string;
	/** Empty leaves a plain shell. */
	command: string;
};

/** How a space is launched, as its config says, or why it is held back. */
export type SpaceLaunch =
	| {
			kind: 'launch';
			agent: Omit<AgentLaunchInputs, 'worktreePath'>;
			companionCommand: string;
	  }
	| {kind: 'last-run-unreadable'; companionCommand: string}
	| {kind: 'held-back'; errors: readonly ConfigError[]};

/** What the stores remember of a space's launches. */
export type StoredLaunch = {
	/** The profile the space was created with; the main space has none. */
	profile: string | undefined;
	/** The main space's is never read: it relaunches on its configured agent profile. */
	lastRun: LastRunLookup;
	sessionId(agentProfile: string): string | undefined;
	stationChef: boolean;
	/** The space it was opened under, while that space is open. */
	parent: string | null;
};

/** What the stores remember of `key`'s launches. */
export function storedLaunchOf(
	key: string,
	stores: {
		spaceState: Pick<SpaceStateDao, 'read' | 'lookup'>;
		agentSessions: Pick<
			AgentSessionsDao,
			'read' | 'sessions' | 'latestProfile'
		>;
	} & Pick<StateDaos, 'registry' | 'spaceParents'>,
): StoredLaunch {
	const sessionId = (profile: string) =>
		stores.agentSessions.read(key, profile);
	if (key === MAIN_WORKTREE_KEY) {
		return {
			profile: undefined,
			lastRun: {kind: 'none'},
			sessionId,
			stationChef: false,
			parent: null,
		};
	}

	const state = stores.spaceState.read(key);
	const stations = readStations(stores);
	if (stations.kind === 'unreadable')
		log.warn(
			`Could not read whether ${key} has a parent, so it launches as a space with none`,
			stations.error instanceof Error ? stations.error : undefined,
		);
	return {
		profile: state?.profile,
		lastRun: lastRunAgentProfile(key, stores),
		sessionId,
		stationChef: state?.stationChef === true,
		parent:
			stations.kind === 'stations' ? parentOf(stations.stations, key) : null,
	};
}

/**
 * Argv that runs `command` as a pane's or terminal's process instead of
 * typing it at a prompt, so it never lands in the user's shell history
 * (pappardelle-2i0).
 *
 * The trailing `:` stops the interactive shell from exec'ing its last command
 * in place, so it hands the terminal back when it exits. Without it, bash 3.2
 * (macOS /bin/sh and /bin/bash) starts the login shell outside the terminal's
 * foreground process group, where it spins at 100% CPU and never reads input.
 *
 * `files` hand the pane's first process its OSC 7577 token and the record it
 * restores in place of `command`, or keep the token its terminal gave it.
 */
export function buildShellLaunchArgs(
	command: string,
	reportExit = false,
	files: PaneLaunchFiles = {},
): string[] {
	const shell = process.env['SHELL'] || '/bin/sh';
	return [
		'/bin/sh',
		'-c',
		[
			'shell=$1 script=$2 token=$3 restore=$4 keep=$5; shift 5',
			// Only the pane's first process gets a token, and never one that the
			// tmux server or a shell passed on. Rex gives it one of its own.
			'if [ -n "$token" ] && OSC7577_TOKEN=$(cat -- "$token" 2>/dev/null); then export OSC7577_TOKEN; elif [ -z "$keep" ]; then unset OSC7577_TOKEN; fi',
			'[ -z "$token" ] || rm -f -- "$token"',
			'set --',
			'if [ -n "$restore" ]; then while IFS= read -r line; do set -- "$@" "$line"; done < "$restore"; rm -f -- "$restore"; fi',
			// A plain shell runs no command first, so its rc files run once.
			reportExit
				? '"$shell" -ic "$script$(printf "\\n:")" "$shell" "$@"; printf "\\033]133;A\\007"; exec "$shell" -l'
				: '[ -z "$script" ] || "$shell" -ic "$script$(printf "\\n:")" "$shell" "$@"; exec "$shell" -l',
		].join('\n'),
		'sh',
		shell,
		files.restoreFile ? restoreScript(command) : command,
		files.tokenFile ?? '',
		files.restoreFile ?? '',
		files.terminalToken ? '1' : '',
	];
}

/**
 * The argv a runtime starts `launch` with. A plain shell with nothing to
 * hand it gets none, so the runtime starts its own default shell.
 */
export function launchArgv(
	launch: Pick<PreparedLaunch, 'command' | 'reportExit'>,
	files: PaneLaunchFiles = {},
): string[] {
	return launch.command.trim() === '' && !files.tokenFile && !files.restoreFile
		? []
		: buildShellLaunchArgs(launch.command, launch.reportExit, files);
}

/**
 * Build the shell command for starting the agent pane's agent with a
 * resume-then-launch fallback (see resumeOrLaunch). Tries to resume the
 * space's own conversation (see bindResumeArgs).
 *
 * Claude agent profiles (the default when `agentProfile` is omitted) get the
 * claude-specific injections: `--name <sessionName>` on both branches so the
 * session shows up under that name in `/resume`, ListAgents and the terminal title,
 * plus the skip-permissions flag. Model/effort/mode flags come from the agent
 * profile's templates, for any CLI that has them. Without `resumeArgs` there
 * is no resume attempt at all (a made-up resume flag would error confusingly
 * on unknown CLIs).
 *
 * The model/effort/mode flags sit before `--name` and the resume args, so a
 * subcommand like codex's `resume` still comes after every flag. Flag order
 * (`--dangerously-skip-permissions`, args, model, effort, mode, `--name`) and the
 * agent composition rule are mirrored by start-agent-session.sh and the
 * open-*-agent.sh launchers; keep them in sync so a session created by the TUI
 * and one created by idow are indistinguishable.
 */
export function buildAgentResumeCommand(
	sessionName: string,
	skipPermissions = false,
	agentProfile: ResolvedAgentProfile = DEFAULT_RESOLVED_AGENT_PROFILE,
	sessionId?: string,
	launch?: AgentLaunch,
): string {
	let base: string;
	const prompt = launch?.prompt
		? renderAgentPrompt(launch.prompt, agentProfile.promptArgs)
		: '';
	const launchFlags = `${renderAgentLaunchFlags(agentProfile)}${launch?.rules ? agentRulesFlags(agentProfile.rulesArgs) : ''}`;
	if (agentProfile.isClaude) {
		const safeName = quoteLaunchValue(sessionName);
		const withDsp = skipPermissions
			? `${agentProfile.command} --dangerously-skip-permissions`
			: agentProfile.command;
		const withArgs = agentProfile.args
			? `${withDsp} ${agentProfile.args}`
			: withDsp;
		base = `${withArgs}${launchFlags} --name ${safeName}`;
	} else {
		const withArgs = agentProfile.args
			? `${agentProfile.command} ${agentProfile.args}`
			: agentProfile.command;
		base = `${withArgs}${launchFlags}`;
	}

	const resumeArgs = bindResumeArgs(agentProfile, sessionId);
	if (!resumeArgs) {
		return `${base}${prompt}`;
	}
	return resumeOrLaunch(`${base} ${resumeArgs}${prompt}`, `${base}${prompt}`);
}

// Two spaces launched together would each write the file back without the
// other's directory.
let pretrustWrites = Promise.resolve();
async function oneAtATime(write: () => Promise<void>): Promise<void> {
	const turn = pretrustWrites.then(write);
	pretrustWrites = turn;
	return turn;
}

/**
 * Pre-trust a directory for Claude Code by writing hasTrustDialogAccepted
 * to ~/.claude.json. Without this, every new worktree directory triggers
 * a "do you trust this folder?" prompt that blocks the interactive session.
 *
 * This trust dialog was introduced in Claude Code v2.1.53 for directories
 * with risky project settings (e.g. .claude/commands/ with Bash tool access).
 * Never overwrites an existing file whose JSON cannot be parsed.
 */
export async function pretrustDirectoryForClaude(
	worktreePath: string,
	configPath?: string,
): Promise<void> {
	const resolvedConfigPath =
		configPath ??
		process.env['PAPPARDELLE_CLAUDE_CONFIG_PATH'] ??
		join(homedir(), '.claude.json');
	await oneAtATime(async () => {
		try {
			let config: Record<string, unknown> = {};
			let raw: string | undefined;
			try {
				raw = await Bun.file(resolvedConfigPath).text();
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					log.warn(
						`Failed to read Claude config (${resolvedConfigPath})`,
						err instanceof Error ? err : undefined,
					);
					return;
				}
			}

			if (raw !== undefined) {
				const parsed = settingsObject(raw, resolvedConfigPath, 'Claude config');
				if (!parsed) return;
				config = parsed;
			}

			const projects = (config['projects'] ?? {}) as Record<
				string,
				Record<string, unknown>
			>;
			if (!projects[worktreePath]) {
				projects[worktreePath] = {};
			}
			if (!projects[worktreePath]!['hasTrustDialogAccepted']) {
				projects[worktreePath]!['hasTrustDialogAccepted'] = true;
				config['projects'] = projects;
				await writeFile(
					resolvedConfigPath,
					JSON.stringify(config, null, 2),
					'utf8',
				);
				log.info(`Pre-trusted directory for Claude: ${worktreePath}`);
			}
		} catch (err) {
			log.warn(
				`Failed to pre-trust directory for Claude: ${worktreePath}`,
				err instanceof Error ? err : undefined,
			);
		}
	});
}

/**
 * The top-level object of an agent's settings file, or undefined, with a
 * warning, when it isn't one. Such a file is never written over: the rest of
 * it is the user's own settings.
 */
function settingsObject(
	raw: string,
	file: string,
	what: string,
): Record<string, unknown> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		log.warn(
			`Refusing to overwrite invalid JSON in ${what} (${file})`,
			err instanceof Error ? err : undefined,
		);
		return undefined;
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		log.warn(`Refusing to overwrite non-object ${what} (${file})`);
		return undefined;
	}

	return parsed as Record<string, unknown>;
}

function agySettingsPath(home: string): string {
	return (
		process.env['PAPPARDELLE_AGY_SETTINGS_PATH'] ??
		join(home, '.gemini', 'antigravity-cli', 'settings.json')
	);
}

/**
 * Pre-trust a directory for Antigravity CLI (agy) by adding it to
 * `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`.
 * Never overwrites an existing file whose JSON cannot be parsed.
 */
export async function pretrustDirectoryForAgy(
	worktreePath: string,
	settingsPath = agySettingsPath(homedir()),
): Promise<void> {
	await oneAtATime(async () => {
		try {
			let targetPath = settingsPath;
			let fileMode = 0o600;
			let raw: string | undefined;
			try {
				targetPath = await realpath(settingsPath);
				const {mode} = await stat(targetPath);
				fileMode = mode % 0o1000;
				raw = await Bun.file(targetPath).text();
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					log.warn(
						`Failed to read agy settings (${settingsPath})`,
						err instanceof Error ? err : undefined,
					);
					return;
				}
			}

			let settings: Record<string, unknown> = {};
			if (raw !== undefined) {
				const parsed = settingsObject(raw, targetPath, 'agy settings');
				if (!parsed) return;
				settings = parsed;
			}

			const existing = settings['trustedWorkspaces'] ?? [];
			if (!Array.isArray(existing)) {
				log.warn(
					`Refusing to overwrite non-array trustedWorkspaces in agy settings (${targetPath})`,
				);
				return;
			}

			if (existing.includes(worktreePath)) return;

			settings['trustedWorkspaces'] = [...existing, worktreePath];
			await mkdir(dirname(targetPath), {recursive: true});
			const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
			try {
				await writeFile(tmpPath, JSON.stringify(settings, null, 2) + '\n', {
					encoding: 'utf8',
					mode: fileMode,
				});
				await chmod(tmpPath, fileMode);
				await rename(tmpPath, targetPath);
				log.info(`Pre-trusted directory for agy: ${worktreePath}`);
			} catch (err) {
				await rm(tmpPath, {force: true}).catch(() => {});

				throw err;
			}
		} catch (err) {
			log.warn(
				`Failed to pre-trust directory for agy: ${worktreePath}`,
				err instanceof Error ? err : undefined,
			);
		}
	});
}

/** Says why a space's program was not started. */
export function reportHeldBack(key: string, because: HeldBackReason): void {
	switch (because) {
		case 'invalid-config': {
			reportWhileInvalid(
				`Sessions of ${key} not started: the config is invalid`,
			);
			return;
		}

		case 'last-run-unreadable': {
			log.warn(
				`Agent of ${key} not started: the agent profile it last ran can't be read`,
			);
			return;
		}

		case 'partner-removed': {
			log.info(`Sessions of ${key} not started: it was removed from agents:`);
		}
	}
}

/**
 * What a space's place among the others adds to its launch: the sous-chef and
 * a station chef open on their skill at every launch, and a child's rules name
 * its parent.
 */
function stationLaunch(
	key: string,
	stored: StoredLaunch,
	config: PappardelleConfig | null,
	profile: ResolvedAgentProfile,
): Pick<AgentLaunch, 'role' | 'parent' | 'sousChef' | 'prompt'> {
	const role = spaceRole(key, sousChefLaunch(config) !== undefined, stored);
	const {prompt, ...named} = roleLaunch(role, config, profile);
	return {
		role,
		...(stored.parent === null ? {} : {parent: stored.parent}),
		...named,
		// A space's prompt names its issue, as start-agent-session.sh does when
		// idow launches it on the same prompt; main has no issue to name.
		...(prompt === undefined
			? {}
			: {prompt: key === MAIN_WORKTREE_KEY ? prompt : `${prompt} ${key}`}),
	};
}

/**
 * How a space is launched. The profile the space was created with wins over
 * issue-title keyword matching, which remains the fallback for spaces that
 * predate it, and the agent relaunches on its last-run agent profile:
 * recreating a dead session must not launch a different agent or model than
 * the space ran, or lose the conversation recorded under it. When that
 * profile can't be read the agent stays down for the same reason. Without a
 * config there is no agent profile to lose, so the built-in one is right; an
 * invalid config holds the space back, since its programs would keep running
 * with the wrong commands after it is fixed.
 */
export function resolveSpaceLaunch(
	key: string,
	title: string | undefined,
	load: ConfigLoad,
	stored: StoredLaunch,
	repoName = '',
): SpaceLaunch {
	switch (load.kind) {
		case 'invalid': {
			return {kind: 'held-back', errors: load.errors};
		}

		case 'missing': {
			return {
				kind: 'launch',
				agent: {
					skipPermissions: false,
					profile: DEFAULT_RESOLVED_AGENT_PROFILE,
					launch: {
						rules: false,
						...stationLaunch(key, stored, null, DEFAULT_RESOLVED_AGENT_PROFILE),
					},
				},
				companionCommand: DEFAULT_COMPANION_COMMAND,
			};
		}

		case 'valid': {
			const {config} = load;
			const partner = resolvePartnerLaunch(
				config,
				repoName,
				key,
				stored.sessionId,
			);
			if (partner)
				return {
					kind: 'launch',
					agent: {
						skipPermissions: partner.skipPermissions,
						profile: partner.profile,
						launch: {rules: partner.rules},
						partner: {
							command: partner.command,
							attached: partner.attached,
							instructionsFile: partner.instructionsFile,
						},
					},
					companionCommand: partner.companionCommand,
				};
			const companionCommand = getCompanionCommand(
				config,
				title,
				stored.profile,
			);
			const {lastRun} = stored;
			if (lastRun.kind === 'unreadable')
				return {kind: 'last-run-unreadable', companionCommand};
			const resume = resumeAgentProfile(config, key, {
				lastRun: lastRun.kind === 'last-run' ? lastRun.name : undefined,
				issueTitle: title,
				profile: stored.profile,
				stationChef: stored.stationChef,
			});
			const {profile} = resume;
			return {
				kind: 'launch',
				agent: {
					skipPermissions: getDangerouslySkipPermissions(config),
					profile,
					sessionId: stored.sessionId(profile.name),
					launch: {
						rules: workspaceAwareAgents(config),
						...(resume.kind === 'last-run-undefined'
							? {undefinedLastRun: resume.lastRun}
							: {}),
						...stationLaunch(key, stored, config, profile),
					},
				},
				companionCommand,
			};
		}
	}
}

/** What a shown space starts: nothing new while it is held back. */
export function spaceStartPolicies(
	space: SpaceRef,
	launch: SpaceLaunch,
	worktreePath: string | undefined,
	deps: AgentLaunchDeps,
): {agent: StartPolicy; companion: StartPolicy} {
	if (launch.kind === 'held-back')
		return {agent: EXISTING_ONLY, companion: EXISTING_ONLY};
	return {
		agent:
			launch.kind === 'last-run-unreadable'
				? LAST_RUN_UNREADABLE
				: {
						kind: 'start',
						prepare: async () =>
							prepareAgentLaunch(space, {...launch.agent, worktreePath}, deps),
					},
		companion: {
			kind: 'start',
			prepare: async () =>
				prepareCompanionLaunch(
					space,
					{worktreePath, command: launch.companionCommand},
					deps,
				),
		},
	};
}

/** The Claude Code session name a space's agent launches under. */
function agentSessionName(space: SpaceRef, launch?: AgentLaunch): string {
	return space.key === MAIN_WORKTREE_KEY
		? mainSessionName(space.repo, launch?.sousChef === true)
		: space.key;
}

/**
 * Everything a space's agent needs before it starts: the folder trust, the
 * companion rules, the recorded profile, its command and its env.
 */
export async function prepareAgentLaunch(
	space: SpaceRef,
	inputs: AgentLaunchInputs,
	deps: AgentLaunchDeps,
): Promise<Prepared> {
	const cwd = inputs.worktreePath ?? (await deps.worktreePath(space.key));
	if (!cwd) return {kind: 'failed', reason: `no worktree for ${space.key}`};
	const {profile, launch} = inputs;

	// An attach partner's pane runs a tmux client, not an agent: there is no
	// folder to trust, no rules to pass and no profile to record. The env still
	// names the space, so a pane-side tool knows which row it sits in.
	if (inputs.partner?.attached)
		return {
			kind: 'prepared',
			launch: {
				command: inputs.partner.command(),
				reportExit: false,
				cwd,
				env: sessionEnv(
					space.key,
					space.repo,
					deps.mainRepoRoot(),
					deps.backend,
				),
			},
		};

	// Without it Claude or agy stops on a folder-trust prompt on first launch.
	if (profile.isClaude) {
		await pretrustDirectoryForClaude(cwd);
	} else if (isAgyCommand(profile.command)) {
		const agyEnv = profileSideCommand(profile)?.env ?? {};
		// A variable other than HOME is the pane's shell's to expand.
		if (!agyEnv['HOME']?.includes('$'))
			await pretrustDirectoryForAgy(
				cwd,
				agySettingsPath(agentHome(agyEnv, cwd)),
			);
	}

	if (launch?.rules) {
		try {
			await installAgentRules(profile.command, cwd, {
				space: space.key,
				repo: space.repo,
				role: launch.role,
				parent: launch.parent,
			});
		} catch (error) {
			log.warn(
				`Could not write the companion rules for ${space.key}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	const instructionsFile = inputs.partner?.instructionsFile;
	if (instructionsFile && !(await pathExists(resolve(cwd, instructionsFile))))
		log.warn(
			`${space.key} starts without its standing instructions: ${instructionsFile} does not exist`,
		);

	if (launch?.undefinedLastRun) {
		log.warn(
			`${space.key} last ran agent profile "${launch.undefinedLastRun}", which is no longer in agent_profiles; relaunching ${profile.name}, so its conversation won't resume`,
		);
	}

	// Without it the agent's hook records no session ids, which costs less
	// than not starting the agent.
	await deps.states
		.write(space.key, {
			agentProfile: {name: profile.name, isClaude: profile.isClaude},
		})
		.catch((error: unknown) => {
			log.warn(
				`Could not record the agent profile of ${space.key}`,
				error instanceof Error ? error : undefined,
			);
		});

	const env = {
		...sessionEnv(space.key, space.repo, deps.mainRepoRoot(), deps.backend),
		...agentSessionEnv(profile.env, {
			stateDb: deps.stateDb,
			userHome: homedir(),
		}),
	};
	const codexArgs = isCodexCommand(profile.command)
		? inputs.partner
			? await codexPartnerArgs(profile.command, {...process.env, ...env})
			: await codexRemoteArgs(profile.command, cwd, {...process.env, ...env})
		: '';
	const launched = codexArgs
		? {
				...profile,
				args: profile.args ? `${codexArgs} ${profile.args}` : codexArgs,
			}
		: profile;
	return {
		kind: 'prepared',
		launch: {
			command:
				inputs.partner?.command(launched) ??
				buildAgentResumeCommand(
					agentSessionName(space, launch),
					inputs.skipPermissions,
					launched,
					inputs.sessionId,
					launch,
				),
			reportExit: true,
			cwd,
			env,
		},
	};
}

/** A space's companion, or one of its splits, started in `cwd`. */
export function companionLaunch(
	space: SpaceRef,
	cwd: string,
	command: string,
	context: Pick<LaunchContext, 'backend' | 'mainRepoRoot'>,
): PreparedLaunch {
	return {
		command,
		reportExit: false,
		cwd,
		env: sessionEnv(
			space.key,
			space.repo,
			context.mainRepoRoot(),
			context.backend,
		),
	};
}

export async function prepareCompanionLaunch(
	space: SpaceRef,
	inputs: CompanionLaunchInputs,
	context: LaunchContext,
): Promise<Prepared> {
	const cwd = inputs.worktreePath ?? (await context.worktreePath(space.key));
	if (!cwd) return {kind: 'failed', reason: `no worktree for ${space.key}`};
	return {
		kind: 'prepared',
		launch: companionLaunch(space, cwd, inputs.command, context),
	};
}
