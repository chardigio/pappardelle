#!/usr/bin/env bun
// First, so nothing this process starts inherits the terminal's OSC 7577 token.
import {inheritedResumeToken} from './resume-token/register.ts';
import {startStartupTrace, startupTrace} from './startup-trace.ts';
import {homedir} from 'node:os';
import {installationRoot, scriptsDir, cliFilePath} from './runtime.ts';
import path from 'node:path';
import {getWorktreePath, getMainWorktreeInfo} from './tmux.ts';
import {pathExists} from './path-exists.ts';
import {chosenBackendName, invalidBackendMessage} from './backend.ts';
import {CliExit, cliExitCode} from './cli-exit.ts';
import {
	pressAgentKeys,
	submitPrompt,
	type AgentSendResult,
	type KeyPressResult,
} from './agent-send.ts';
import {keyName, parseAgentKeys} from './agent-keys.ts';
import {agentRuns} from './agent-state.ts';
import type {
	LayoutSession,
	SetupOutcome,
	TerminalBackend,
	TerminalRuntime,
} from './backend-port.ts';
import {
	createBackend,
	processBackendDeps,
	railToolsFor,
	readSettings,
	withRailRexServer,
	type Settings,
} from './backends.ts';
import {layoutInputs} from './layout-plan.ts';
import {listOpenSpaces} from './space-registry.ts';
import {rendererOutput, type RendererOutput} from './renderer-output.ts';
import {StatusReporter, statusReportWriter} from './status-report.ts';
import {
	configPathsOf,
	checkAgentProfile,
	unknownAgentProfileMessage,
	getBeadsPrefixes,
	loadBeadsIssuePrefix,
	getTeamPrefix,
	getProfileTeamPrefix,
} from './config.ts';
import {createStore} from 'jotai/vanilla';
import {formatConfigErrors} from './config-errors.ts';
import {
	currentConfig,
	configExists,
	fileConfigSource,
	missingConfigMessage,
	openConfig,
	providerSettings,
	resolveBackend,
	trackerName,
	type ConfigRepository,
} from './config-repository.ts';
import {
	captureStderr,
	setStderrTerminalPassthrough,
	createLogger,
	errorLog,
} from './logger.ts';

// Capture stderr early so OpenTUI/React rendering errors go to the log file
captureStderr();
import {loadRepoEnvrc} from './envrc.ts';
import {bootstrapRepo} from './repo-bootstrap.ts';
import {normalizeIssueIdentifier} from './issue-checker.ts';
import {isLinearIssueUrl, spaceKeyTyped} from './issue-utils.ts';
import {cliSpaceKey} from './cli-space-key.ts';
import {buildSpawnEnv} from './spawn-env.ts';
import {
	findPartnerAgent,
	keptSessionKeys,
	partnerTranscript,
	recordPartnerIdentities,
} from './partner-agents.ts';
import {
	readCommitSha,
	readInstalledVersion,
	resolveDisplayVersion,
	safeCheckForUpdate,
} from './update-check.ts';
import {linkPr} from './link-pr.ts';
import {createStateDaos, type StateDaos} from './state-daos.ts';
import {readStations} from './space-parents-sqlite.ts';
import {readStateSettings} from './state-env.ts';
import {prepareStateDb} from './state-prepare.ts';
import {
	defaultCloseCommandDeps,
	runCloseCommand,
	runCloseTeardown,
} from './close-command.ts';
import {
	CLI_HELP,
	CliUsageError,
	PROMOTE_USAGE,
	STATION_CHEF_USAGE,
	flagsBeforeCommand,
	parseCli,
	parseSendArgs,
	subcommandGate,
	unexpectedSubcommandArgs,
} from './cli-args.ts';
import {
	callerFromEnv,
	callerLabel,
	recordSupervision,
} from './supervise-log.ts';
import {isSuperviseVerb} from './supervise-args.ts';
import type {NamedParent} from './station.ts';
import {
	confirmNewIssue,
	decideOpen,
	defaultConfirmNewIssueDeps,
	idowOpenFlags,
	markStationChef,
	promoteSpace,
	recordChildStart,
	runGit,
	runOpenSpaceCommand,
} from './open-space-command.ts';
import {
	describeChildOpened,
	describePromotion,
	describePromotionRefusal,
	describeStationChefMarkRefusal,
	describeOpenRefusal,
	describePartnerAsChild,
	describeOrdinaryOpen,
} from './supervise-format.ts';
import {
	DEFAULT_REPO_STATE_ROOT,
	pidLockHeld,
	wakeLockPath,
} from './tui-marker.ts';
import {waitForAgentStart} from './agent-start.ts';
import {hookStatusKey} from './claude-status.ts';
import {railResumeArgv, tuiLaunchCommand} from './tui-sessions.ts';
import {readPipedStdin} from './piped-stdin.ts';
import {createPopupLayer} from './popup/layer.ts';
import {buildResumeReport} from './program-resume.ts';
import {SEND_LOCK_TIMEOUT_MS} from './send-lock.ts';
import {defaultUpdateCommandDeps, runUpdateCommand} from './update-command.ts';
import {railNotSupported, restartRail} from './restart-command.ts';
import {forgetRemovedPartners} from './space-cleanup.ts';
import {
	protectedSessionNames,
	mainIdentity,
	spaceWorktreePath,
} from './space-identity.ts';
import {NotInGitRepoError} from './config-errors.ts';
import {
	callerSpace,
	mainRootOf,
	readCheckout,
	repoNameOf,
	requireCheckout,
	resolveTargetSpace,
	type Checkout,
	type CheckoutLookup,
} from './space-target.ts';

const SCRIPTS_DIR = scriptsDir;
const REARM_SCHEDULES_DELAY_MS = 5000;

/** Opens the process's config repository on first use. */
type OpenConfig = () => Promise<ConfigRepository>;

/** Resolves a space key as typed on the command line. */
function cliSpaceKeyResolver(
	repoConfig: OpenConfig,
	beadsIssuePrefix: () => Promise<string | undefined>,
): (rawKey: string) => Promise<string> {
	return async rawKey =>
		resolveCliSpaceKey(rawKey, repoConfig, beadsIssuePrefix);
}

async function resolveCliSpaceKey(
	rawKey: string,
	repoConfig: OpenConfig,
	beadsIssuePrefix: () => Promise<string | undefined>,
): Promise<string> {
	const {load} = await currentConfig(repoConfig);
	// A partner agent's name is its session key as typed.
	const typed = spaceKeyTyped(rawKey);
	if (load.kind === 'valid' && findPartnerAgent(load.config, typed))
		return typed;
	const resolved = await cliSpaceKey(
		rawKey,
		load,
		trackerName(await currentConfig(repoConfig)),
		beadsIssuePrefix,
	);
	if (resolved.kind === 'key') return resolved.key;
	throw new CliExit(
		`${rawKey} needs team_prefix from the config, which is invalid:\n${formatConfigErrors(resolved.errors)}`,
		1,
	);
}

function unusable(...lines: string[]): CliExit {
	return new CliExit(lines.join('\n'), 1);
}

function notInRepo(): CliExit {
	return unusable(
		'\x1b[31mError: pappardelle must be run from within a git repository.\x1b[0m',
		'\x1b[33mPlease navigate to a git repository and try again.\x1b[0m',
	);
}

/** Ends the CLI with 1, saying why, unless the repo has a config Pappardelle can run on. */
async function requireUsableConfig(
	repoConfig: OpenConfig,
	lookup: CheckoutLookup,
): Promise<Checkout> {
	if (lookup.kind !== 'checkout') throw notInRepo();

	if (!configExists(await currentConfig(repoConfig))) {
		throw unusable(missingConfigMessage(lookup.checkout.repoRoot));
	}

	return lookup.checkout;
}

async function readOptionalConfig(repoConfig: OpenConfig) {
	const {load} = await currentConfig(repoConfig);
	if (load.kind === 'invalid') {
		console.error(formatConfigErrors(load.errors));
	}

	return load.kind === 'valid' ? load.config : null;
}

function spacesUnreadable(error: unknown): string {
	return `Could not read the spaces: ${error instanceof Error ? error.message : String(error)}`;
}

async function main(): Promise<number> {
	const gate = subcommandGate(process.argv.slice(2));
	if (gate.action === 'help') {
		console.log(gate.text);
		return 0;
	}

	if (gate.action === 'reject') {
		console.error(gate.message);
		return 2;
	}

	// A subcommand's modules load when it runs, so starting the TUI doesn't pay
	// for them.
	if (process.argv[2] === 'mcp' && process.argv[3] !== 'install') {
		await import('./mcp-cli.ts');
		return 0;
	}

	// Hooks and config resolve from the repo root the way they do in the TUI,
	// which runs from the main checkout, not from the worktree being closed.
	let lookup = readCheckout(process.env);
	// A partner's entry goes in the main checkout's files, the ones the TUI reads.
	if (
		(process.argv[2] === 'close' || process.argv[2] === 'partner') &&
		lookup.kind !== 'not-in-a-repo'
	) {
		process.chdir(mainRootOf(lookup));
		lookup = readCheckout(process.env);
	}

	await loadRepoEnvrc(lookup);

	if (process.argv[2] === 'mcp') {
		const {defaultMcpInstallDeps, installMcpServer} =
			await import('./mcp-install.ts');
		return installMcpServer(await defaultMcpInstallDeps());
	}

	const repoNameHere = () => {
		const name = repoNameOf(lookup);
		if (name === undefined) throw new NotInGitRepoError();
		return name;
	};

	// One per process: the TUI's components read the config snapshot from it.
	const store = createStore();
	let openedConfig: Promise<ConfigRepository> | undefined;
	const repoConfig: OpenConfig = async () => {
		openedConfig ??= openConfig(
			fileConfigSource({paths: configPathsOf(lookup)}),
			store,
		);
		return openedConfig;
	};
	const beadsIssuePrefix = async () =>
		lookup.kind === 'not-in-a-repo'
			? undefined
			: loadBeadsIssuePrefix(mainRootOf(lookup));
	const resolveKey = cliSpaceKeyResolver(repoConfig, beadsIssuePrefix);

	// Dispatched before parseCli so that `--field x` and `--field=x` both parse, and
	// so that a mistyped verb exits instead of being read as a prompt.
	if (process.argv[2] === 'space') {
		const {runSpaceCommand, defaultSpaceCommandDeps} =
			await import('./space-command.ts');
		const settings = await readSettings(process.env);
		await prepareStateDb({settings: settings.state});
		return runSpaceCommand(
			process.argv.slice(3),
			defaultSpaceCommandDeps({
				settings,
				checkout: lookup,
				env: process.env,
				resolveKey,
				backendName: async () =>
					chosenBackendName(
						resolveBackend(process.env, await currentConfig(repoConfig)),
					),
				config: repoConfig,
			}),
		);
	}

	// Dispatched before parseCli for the same reasons as `space`.
	if (process.argv[2] === 'agent-profile') {
		const {runAgentProfileCommand, defaultAgentProfileCommandDeps} =
			await import('./agent-profile-command.ts');
		return runAgentProfileCommand(
			process.argv.slice(3),
			defaultAgentProfileCommandDeps(repoConfig),
		);
	}

	// Dispatched before parseCli for the same reasons as `space`, and with no
	// backend: none of them reaches a space.
	if (process.argv[2] === 'config') {
		const {runConfigCommand} = await import('./config-check-command.ts');
		return runConfigCommand(process.argv.slice(3), {
			snapshot: async () => currentConfig(repoConfig),
			out: text => console.log(text),
			err: text => console.error(text),
		});
	}

	if (process.argv[2] === 'partner') {
		if (lookup.kind === 'not-in-a-repo') throw notInRepo();
		const [{runPartnerCommand}, {writeConfigFilesAtomically}] =
			await Promise.all([
				import('./partner-command.ts'),
				import('./config-write.ts'),
			]);
		return runPartnerCommand(process.argv.slice(3), {
			async read() {
				const repository = await repoConfig();
				return repository.refresh();
			},
			mainRoot: mainRootOf(lookup),
			write: writeConfigFilesAtomically,
			async dryRun(partner, automation, forMs) {
				const {dryRunAutomation} = await import('./partner-dry-run.ts');
				return dryRunAutomation(partner, automation, {
					repoName: repoNameHere(),
					mainRoot: mainRootOf(lookup),
					env: process.env,
					forMs,
					onStop(listener) {
						for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const)
							process.on(signal, listener);
					},
					out: text => console.log(text),
					err: text => console.error(text),
				});
			},
			out: text => console.log(text),
			err: text => console.error(text),
		});
	}

	// Dispatched before parseCli, which would read the wrapped command's flags
	// (including --help) as Pappardelle's own.
	if (process.argv[2] === 'companion') {
		const companionArgv = process.argv.slice(3);
		const {runCompanionCommand} = await import('./companion-command.ts');
		let bootstrapped: Awaited<ReturnType<typeof bootstrapRepo>> | undefined;
		const bootstrap = async () => {
			bootstrapped ??= await bootstrapRepo(
				await repoConfig(),
				requireCheckout(lookup),
			);
			return bootstrapped;
		};

		return runCompanionCommand(companionArgv, {
			async resolveSpace(flag) {
				await requireUsableConfig(repoConfig, lookup);
				await bootstrap();
				return resolveTargetSpace({
					flag,
					env: process.env,
					resolve: resolveKey,
				});
			},
			async runtime() {
				const name = chosenBackendName(
					resolveBackend(process.env, await currentConfig(repoConfig)),
				);
				const {daos, settings} = await bootstrap();
				const backend = createBackend(
					name,
					await processBackendDeps(daos, {
						settings,
						config: await repoConfig(),
						checkout: requireCheckout(lookup),
					}),
				);
				return {
					repo: requireCheckout(lookup).repoName,
					backend: name,
					panes: backend.runtime.companionPanes,
					companionWidth: backend.layout.companionWidth,
				};
			},
			async daos() {
				const {daos} = await bootstrap();
				return daos;
			},
		});
	}

	const backendChoice = resolveBackend(
		process.env,
		await currentConfig(repoConfig),
	);

	// Dispatched before parseCli for the same reason as `companion`: their flags
	// (--keys, --message) would otherwise be read as Pappardelle's own.
	if (isSuperviseVerb(process.argv[2])) {
		const checkout = await requireUsableConfig(repoConfig, lookup);
		const {settings, daos, providers} = await bootstrapRepo(
			await repoConfig(),
			checkout,
		);
		const [{runSuperviseCommand}, {defaultSuperviseDeps}] = await Promise.all([
			import('./supervise-command.ts'),
			import('./supervise-runtime.ts'),
		]);
		const superviseBackend = chosenBackendName(backendChoice);
		return runSuperviseCommand(
			process.argv.slice(2),
			await defaultSuperviseDeps(
				resolveKey,
				superviseBackend,
				daos,
				await repoConfig(),
				checkout,
				providers.tracker,
				settings,
			),
		);
	}

	let cli: ReturnType<typeof parseCli>;
	try {
		cli = parseCli();
	} catch (error) {
		if (!(error instanceof CliUsageError)) throw error;
		console.error(error.message);
		return 2;
	}

	if (cli.flags.version) {
		console.log(
			(await readInstalledVersion(
				path.join(installationRoot, 'package.json'),
			)) ?? '',
		);
		return 0;
	}

	// Before config checks or TUI/idow dispatch, so `pappardelle list --help`,
	// `pappardelle --help list` and `pappardelle STE-20 -h` print it too.
	if (cli.flags.help) {
		console.log(CLI_HELP);
		return 0;
	}

	// Neither restart nor update takes positional arguments; reject extra words
	// here (after parseCli reads flags in any order) so `--yes restart extra` cannot
	// fall through to the new-issue prompt branch.
	const unexpectedArgs = unexpectedSubcommandArgs(cli);
	if (unexpectedArgs !== null) {
		console.error(unexpectedArgs);
		return 2;
	}

	const misplacedFlags = flagsBeforeCommand(process.argv.slice(2), cli);
	if (misplacedFlags !== null) {
		console.error(misplacedFlags);
		return 2;
	}

	if (
		cli.flags.profile !== undefined &&
		(!cli.flags.profile.trim() || cli.input.length === 0)
	) {
		console.error('Usage: pappardelle --profile <name> <prompt or issue-key>');
		return 1;
	}

	if (cli.flags.agentProfile?.trim() === '') {
		console.error('--agent-profile needs an agent profile name');
		return 1;
	}

	if (cli.flags.agentProfile !== undefined && cli.input.length === 0) {
		console.error(
			'Usage: pappardelle --agent-profile <name> <prompt or issue-key>',
		);
		return 1;
	}

	// A child space opens an issue that is already a child of its parent's in the
	// tracker, so there has to be one to check.
	const parentNeedsIssueKey =
		'--parent needs an issue key: pappardelle --parent <space-key> <issue-key>. Only a partner agent takes a description';
	if (cli.flags.parent?.trim() === '') {
		console.error(
			'--parent needs a space key: pappardelle --parent <space-key> <issue-key>',
		);
		return 2;
	}

	if (cli.flags.parent !== undefined && cli.input.length === 0) {
		console.error(parentNeedsIssueKey);
		return 2;
	}

	if (cli.flags.resume && cli.input.length === 0) {
		console.error('Usage: pappardelle --resume <prompt or issue-key>');
		return 1;
	}

	const pappardelleDir = installationRoot;

	const isRestart = cli.command === 'restart';

	// Dispatched before requireUsableConfig so these work from any directory, not just a
	// repo with a .pappardelle.yml.
	if (cli.command === 'update') {
		const settings = await readSettings(process.env);
		return runUpdateCommand(
			{restartTuis: cli.flags.restartTuis},
			await defaultUpdateCommandDeps(
				pappardelleDir,
				backendChoice.kind === 'chosen'
					? {
							kind: 'chosen',
							backend: {
								name: backendChoice.name,
								railTools: railToolsFor(
									backendChoice.name,
									repoNameHere,
									settings,
								),
							},
						}
					: {kind: 'invalid', message: invalidBackendMessage(backendChoice)},
				settings.state,
			),
		);
	}

	const backendName = chosenBackendName(backendChoice);

	/** The backend this process drives, reaching the spaces `daos` stores. */
	async function terminalBackend(
		{settings, daos}: {settings: Settings; daos: StateDaos},
		options: {rail?: boolean} = {},
	): Promise<TerminalBackend> {
		return createBackend(
			backendName,
			await processBackendDeps(daos, {
				...options,
				settings,
				config: await repoConfig(),
				checkout: requireCheckout(lookup),
			}),
		);
	}

	// The detached half of a self-close. Its cwd is the main repo root and its key
	// is already resolved, and the worktree it was asked from may be gone.
	if (cli.command === 'close' && cli.flags.teardownOnly) {
		if (cli.input.length !== 2) return 1;
		const checkout = requireCheckout(lookup);
		const {settings, daos, issues} = await bootstrapRepo(
			await repoConfig(),
			checkout,
		);
		const {runtime} = await terminalBackend({settings, daos});
		return runCloseTeardown(
			cli.input[1]!,
			defaultCloseCommandDeps(
				daos,
				runtime,
				await repoConfig(),
				issues,
				checkout,
			),
		);
	}

	if (process.argv[2] === 'plugin') {
		const {defaultPluginInstallDeps, installPlugin} =
			await import('./plugin-install.ts');
		return installPlugin(defaultPluginInstallDeps(pappardelleDir));
	}

	if (isRestart && cli.flags.hard) {
		const settings = await readSettings(process.env);
		await prepareStateDb({settings: settings.state});
		const repo = repoNameOf(lookup);
		const rail =
			repo === undefined
				? null
				: createStateDaos({settings: settings.state, repo}).tuiMarker.read();
		const tools = railToolsFor(
			backendName,
			repoNameHere,
			withRailRexServer(settings, rail),
		);
		if (!tools?.hardRestart) {
			console.error(
				railNotSupported('pappardelle restart --hard', backendName),
			);
			return 1;
		}

		const res = await tools.hardRestart(cli.flags.yes ?? false);
		if (res.kind === 'failed') {
			console.error(res.reason);
			return 1;
		}

		return 0;
	}

	if (cli.command === 'link-pr') {
		try {
			if (cli.input.length !== 2)
				throw new Error(
					'Usage: pappardelle link-pr <url> [--workspace <workspace-root>]',
				);
			const providers = providerSettings(await currentConfig(repoConfig));
			// A GitLab host from a layer that failed to parse would link the wrong MR.
			if (providers.layerErrors.length > 0)
				throw new Error(formatConfigErrors(providers.layerErrors));
			const settings = readStateSettings(process.env);
			await prepareStateDb({settings});
			const workspace = cli.flags.workspace
				? path.resolve(cli.flags.workspace)
				: requireCheckout(lookup).repoRoot;
			const result = await linkPr(cli.input[1]!, process.cwd(), workspace, {
				daosFor: repo => createStateDaos({settings, repo}),
				gitlabHost: providers.vcs_host?.host,
			});
			console.log(
				`Linked ${result.link.url} (${result.link.remoteBranch}) to ${result.issueKey}`,
			);
			if (!result.inOpenSpace)
				console.log(
					`No open space holds ${workspace}, so no row shows this link. From a repository nested in a space, pass --workspace <the space's worktree>`,
				);
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			return 1;
		}

		return 0;
	}

	if (cli.input.length === 0) {
		startStartupTrace();
		createLogger('cli').info('Pappardelle starting');
	}
	const configurationDone = startupTrace.current?.begin('configuration');
	const checkout = await requireUsableConfig(repoConfig, lookup);
	configurationDone?.();

	const bootstrapDone = startupTrace.current?.begin('repo-bootstrap');
	const {settings, daos, providers, issues} = await bootstrapRepo(
		await repoConfig(),
		checkout,
	);
	const {repoName, repoRoot, mainRoot} = checkout;
	bootstrapDone?.();

	// Logged once, so a bug report says which pane backend was in play.
	if (backendName !== 'tmux') {
		createLogger('cli').info(`Terminal backend: ${backendName}`);
	}

	if (isRestart) {
		return restartRail(await terminalBackend({settings, daos}), line => {
			console.error(line);
		});
	}

	// Handle `pappardelle highlight STA-XXX`: record the request and exit
	if (cli.command === 'highlight') {
		const issueKey = cli.input[1];
		if (!issueKey) {
			console.error('Usage: pappardelle highlight <issue-key> [--focus]');
			return 1;
		}

		await daos.highlight.request({
			issueKey,
			mode: cli.flags.focus === true ? 'focus' : 'select',
		});
		return 0;
	}

	// Handle `pappardelle send STA-XXX text` — submit a prompt to a space's agent
	if (cli.command === 'send') {
		const {
			key: rawKey,
			text: argText,
			keys,
			force,
		} = parseSendArgs(process.argv.slice(2));
		let text = argText;
		if (keys.length > 0 && text) {
			console.error('Pass text or --keys, not both');
			return 1;
		}

		if (!text && keys.length === 0) text = (await readPipedStdin()) ?? '';

		if (!rawKey || (!text && keys.length === 0)) {
			console.error(
				'Usage: pappardelle send <issue-key> [--force] [text]  (or text on stdin)\n       pappardelle send <issue-key> --keys <key> [--keys <key>]...',
			);
			return 1;
		}

		const parsed = parseAgentKeys(keys);
		if (parsed.kind === 'invalid') {
			console.error(
				`Unknown key ${JSON.stringify(parsed.name)}; ${parsed.hint}`,
			);
			return 2;
		}

		const issueKey = await resolveKey(rawKey);
		const backend = await terminalBackend({settings, daos});
		const space = {repo: repoName, key: issueKey};
		const pressed =
			keys.length > 0
				? await pressAgentKeys(backend.runtime, space, parsed.keys)
				: null;
		const result =
			pressed ?? (await submitPrompt(backend.runtime, space, text, {force}));
		await recordSupervision(
			repoName,
			callerLabel(callerFromEnv(process.env)),
			{
				action: 'send',
				key: issueKey,
				sent: keys.join(' ') || text,
				detail: typeof result === 'string' ? result : result.kind,
			},
			new Date(),
		);
		const refusal =
			typeof result === 'string'
				? sendRefusal(result, issueKey)
				: keyRefusal(result, issueKey, backend.name);
		if (refusal) {
			console.error(refusal);
			return 1;
		}

		return 0;
	}

	if (cli.command === 'station-chef' || cli.command === 'promote') {
		const {command: verb} = cli;
		const [, rawKey] = cli.input;
		if (cli.input.length > 2) {
			console.error(
				`Usage: ${verb === 'promote' ? PROMOTE_USAGE : STATION_CHEF_USAGE}`,
			);
			return 2;
		}

		const own = await callerSpace({
			env: process.env,
			cwd: process.cwd(),
			checkout: lookup,
			identities: () => daos.spaceIdentities,
		});
		const key =
			rawKey !== undefined
				? await resolveKey(rawKey)
				: own.kind === 'none'
					? undefined
					: own.key;
		if (key === undefined) {
			console.error('Not in a Pappardelle space; pass a KEY');
			return 2;
		}

		const caller = callerFromEnv(process.env);
		if (verb === 'promote') {
			const promoted = await promoteSpace(caller, key, {
				daos,
				tracker: providers.tracker,
			});
			if (promoted.kind === 'promoted') {
				console.log(describePromotion(promoted, key));
				if (
					promoted.stationChef === 'marked' &&
					(caller.kind !== 'space' || caller.key !== key)
				)
					console.log(
						`Message ${key} to run /station-chef, so its agent takes the station on now`,
					);
				return 0;
			}

			console.error(
				promoted.kind === 'refused'
					? describePromotionRefusal(promoted.reason, key)
					: spacesUnreadable(promoted.error),
			);
			return 1;
		}

		const mark = await markStationChef(caller, key, {daos});
		if (mark.kind === 'marked' || mark.kind === 'already') {
			console.log(
				`${key} is ${mark.kind === 'marked' ? 'now' : 'already'} a station chef`,
			);
			return 0;
		}

		console.error(
			mark.kind === 'refused'
				? describeStationChefMarkRefusal(mark.reason, key)
				: spacesUnreadable(mark.error),
		);
		return 1;
	}

	if (cli.command === 'close') {
		const rawKey = cli.input[1];
		if (!rawKey || cli.input.length !== 2) {
			console.error('Usage: pappardelle close <issue-key> [--yes]');
			return 1;
		}

		const issueKey = await resolveKey(rawKey);
		const {runtime} = await terminalBackend({settings, daos});
		return runCloseCommand(
			{key: issueKey, yes: cli.flags.yes ?? false},
			defaultCloseCommandDeps(
				daos,
				runtime,
				await repoConfig(),
				issues,
				checkout,
			),
		);
	}

	if (cli.command === 'spaces') {
		const {runSpacesCommand} = await import('./spaces-command.ts');
		const {runtime, tmuxDetails} = await terminalBackend({settings, daos});
		return runSpacesCommand({
			issues,
			repoName,
			registry: daos.registry,
			spaceParents: daos.spaceParents,
			spaceIdentities: daos.spaceIdentities,
			claudeStatus: daos.claudeStatus,
			runtime,
			tmuxDetails,
			spaceState: daos.spaceState,
			issueMeta: daos.issueMeta,
			agentSessions: daos.agentSessions,
			automationRecords: daos.automationRecords,
			config: await readOptionalConfig(repoConfig),
			home: homedir(),
			json: cli.flags.json ?? false,
			out: text => console.log(text),
		});
	}

	if (cli.command === 'read') {
		const rawKey = cli.input[1];
		if (!rawKey || cli.input.length > 2) {
			console.error('Usage: pappardelle read <issue-key> [--turns N] [--json]');
			return 1;
		}

		const issueKey = await resolveKey(rawKey);
		const {runReadCommand} = await import('./read-command.ts');
		const config = await readOptionalConfig(repoConfig);
		const partnerHook = findPartnerAgent(config, issueKey)
			? await daos.claudeStatus.readState(
					await daos.claudeStatus.readableKey(repoName, issueKey),
				)
			: undefined;
		return runReadCommand({
			issueKey,
			worktree: await getWorktreePath(daos.spaceIdentities, issueKey),
			spaceState: daos.spaceState,
			agentSessions: daos.agentSessions,
			config,
			...(partnerHook
				? {
						partnerTranscript: await partnerTranscript(
							partnerHook.kind === 'state' ? partnerHook.state : null,
						),
					}
				: {}),
			home: homedir(),
			turns: cli.flags.turns,
			json: cli.flags.json ?? false,
			out: text => console.log(text),
			err: text => console.error(text),
		});
	}

	// If a prompt is provided as positional argument, spawn idow directly and exit
	if (cli.input.length > 0) {
		const prompt = cli.input.join(' ');

		// Normalize issue identifiers (supports bare numbers like '400')
		const {load} = await currentConfig(repoConfig);
		if (load.kind === 'invalid') {
			console.error(formatConfigErrors(load.errors));
			return 1;
		}

		const config = load.kind === 'valid' ? load.config : null;
		const {agentProfile} = cli.flags;
		if (agentProfile !== undefined) {
			if (!config) {
				console.error(
					`Could not check agent profile "${agentProfile}": no .pappardelle.yml`,
				);
				return 1;
			}

			const check = checkAgentProfile(config, agentProfile);
			if (check.kind === 'unknown') {
				console.error(unknownAgentProfileMessage(agentProfile, check.names));
				return 1;
			}
		}

		// A partner's name is no issue: idow would file it as a new issue's
		// description.
		const partner =
			cli.input.length === 1
				? findPartnerAgent(config, spaceKeyTyped(prompt))
				: undefined;
		if (partner && load.kind === 'valid') {
			if (cli.flags.parent !== undefined) {
				console.error(describePartnerAsChild(partner.name));
				return 1;
			}

			const {runOpenPartnerCommand} = await import('./open-partner-command.ts');
			const {
				ensuredRunning,
				resolveSpaceLaunch,
				spaceStartPolicies,
				storedLaunchOf,
			} = await import('./agent-launch.ts');
			const {runtime} = await terminalBackend({settings, daos});
			const space = {repo: repoName, key: partner.name};
			return runOpenPartnerCommand(
				partner,
				{resume: cli.flags.resume, wait: cli.flags.wait ?? false},
				{
					async running() {
						const lookup = await runtime.agentFacts(space);
						return lookup.kind === 'agent' && agentRuns(lookup.facts);
					},
					async start(fresh) {
						await recordPartnerIdentities(daos.spaceIdentities, load.config, {
							repo: repoName,
							mainRoot,
							socket: settings.state.innerSocket,
						});
						const stored = storedLaunchOf(partner.name, daos);
						const policies = spaceStartPolicies(
							space,
							resolveSpaceLaunch(
								partner.name,
								undefined,
								load,
								fresh ? {...stored, sessionId: () => undefined} : stored,
								repoName,
							),
							mainRoot,
							{
								backend: backendName,
								mainRepoRoot: () => mainRoot,
								worktreePath: async key =>
									getWorktreePath(daos.spaceIdentities, key),
								stateDb: daos.dbPath,
								states: daos.spaceState,
							},
						);
						return ensuredRunning(
							await runtime.ensureAgent(
								space,
								policies.agent.kind === 'start'
									? {...policies.agent, relaunch: true}
									: policies.agent,
							),
						);
					},
					async waitForAgent(since) {
						return waitForAgentStart({
							claudeStatus: daos.claudeStatus,
							statusKey: hookStatusKey(repoName, partner.name),
							worktree: mainRoot,
							since,
							timeoutMs: 60_000,
							agentFacts: async () => runtime.agentFacts(space),
						});
					},
					now: () => Date.now(),
					print: line => console.log(line),
					printError: line => console.error(line),
				},
			);
		}

		let teamPrefix = getTeamPrefix(config);
		const profile = cli.flags.profile
			? config?.profiles[cli.flags.profile]
			: undefined;
		if (config && profile) teamPrefix = getProfileTeamPrefix(profile, config);
		const normalizedIssueKey = normalizeIssueIdentifier(
			prompt,
			teamPrefix,
			providers.tracker.name,
			config ? getBeadsPrefixes(config, await beadsIssuePrefix()) : [],
		);
		const finalPrompt = normalizedIssueKey ?? prompt;

		const parentKey =
			cli.flags.parent === undefined
				? null
				: await resolveKey(cli.flags.parent);
		const partnerParent =
			parentKey !== null && findPartnerAgent(config, parentKey)
				? ({key: parentKey, kind: 'partner'} as const)
				: null;
		// A partner agent has no issue for the child's to be under, so it alone
		// takes a description.
		if (parentKey !== null && !partnerParent && normalizedIssueKey === null) {
			console.error(parentNeedsIssueKey);
			return 2;
		}

		if (normalizedIssueKey === null && !isLinearIssueUrl(prompt)) {
			const outcome = await confirmNewIssue(
				prompt,
				cli.flags.yes === true,
				defaultConfirmNewIssueDeps(),
			);
			if (outcome === 'rejected') return 1;
			if (outcome === 'cancelled') return 0;
		}

		const caller = callerFromEnv(process.env);
		const parent: NamedParent | null =
			partnerParent ??
			(parentKey === null ? null : {key: parentKey, kind: 'space'});
		const decision = await decideOpen(
			{
				opener: caller,
				...(normalizedIssueKey === null
					? {issueKey: null, parent: partnerParent}
					: {issueKey: normalizedIssueKey, parent}),
				stationChef: cli.flags.stationChef === true,
				sousChefEnabled: config?.sous_chef?.enabled === true,
			},
			{
				daos,
				tracker: {
					// A slow tracker CLI holds the open up here, before anything
					// else is printed.
					async getIssueLineage(key) {
						console.log(`Reading ${key} from the tracker…`);
						return providers.tracker.getIssueLineage(key);
					},
				},
				git: runGit,
			},
		);
		if (decision.kind === 'unreadable') {
			console.error(spacesUnreadable(decision.error));
			return 1;
		}

		if (decision.kind === 'refused') {
			console.error(describeOpenRefusal(decision.reason, normalizedIssueKey));
			return 1;
		}

		console.log(`Starting new session with: "${finalPrompt}"`);

		// A space reopened by key resumes its conversation. Its worktree may have
		// no stored identity: it closed before identities were stored.
		const worktreeOnDisk = async (key: string | null) => {
			if (!key) return false;
			const found = spaceWorktreePath(
				daos.spaceIdentities,
				homedir(),
				repoName,
				key,
			);
			return found.kind === 'path' && pathExists(found.path);
		};

		const status = await runOpenSpaceCommand({
			command: path.join(SCRIPTS_DIR, 'idow'),
			prompt: finalPrompt,
			issueKey: normalizedIssueKey,
			profileName: cli.flags.profile,
			agentProfileName: agentProfile,
			...idowOpenFlags(decision),
			resume: cli.flags.resume ?? (await worktreeOnDisk(normalizedIssueKey)),
			cwd: repoRoot,
			env: buildSpawnEnv(repoRoot, mainRoot, backendName),
			registry: daos.registry,
			async onStarted(idowPid) {
				if (normalizedIssueKey === null) return;
				await recordChildStart(
					decision,
					{key: normalizedIssueKey, idowPid},
					daos.registry,
				);
			},
			highlight: cli.flags.select ? daos.highlight : undefined,
			waitForAgent: cli.flags.wait
				? async (issueKey, since) => {
						const worktree = await getWorktreePath(
							daos.spaceIdentities,
							issueKey,
						);
						const {runtime} = await terminalBackend({settings, daos});
						return (
							worktree !== null &&
							waitForAgentStart({
								claudeStatus: daos.claudeStatus,
								statusKey: hookStatusKey(repoName, issueKey),
								worktree,
								since,
								timeoutMs: 60_000,
								agentFacts: async () =>
									runtime.agentFacts({
										repo: repoName,
										key: issueKey,
									}),
							})
						);
					}
				: undefined,
		});
		const notice =
			status === 0 && decision.kind === 'ordinary'
				? describeOrdinaryOpen(decision.why, finalPrompt)
				: null;
		if (notice) console.log(notice.detail);

		// The opener is told what it took on by naming the parent. A recorded
		// child opened with none named puts nothing new on anyone.
		if (
			status === 0 &&
			parent !== null &&
			(decision.kind === 'child' || decision.kind === 'child-to-file')
		) {
			console.log(
				describeChildOpened({
					parent: parent.key,
					child: decision.kind === 'child' ? finalPrompt : null,
					parentWoken: await pidLockHeld(
						wakeLockPath(DEFAULT_REPO_STATE_ROOT, repoName, parent.key),
					),
				}),
			);
		}

		return status;
	}

	// The rail starts the status monitors of the agents it lists.
	const backend = await terminalBackend({settings, daos}, {rail: true});

	/**
	 * Asks the terminal Pappardelle runs in (Rex, say) to start it again in this
	 * directory after the terminal restarts. Without the arguments: they may
	 * describe a new space, which would make another one on every restore. The
	 * process that writes it stays until the client it hands the terminal to
	 * exits, and Rex drops the record when it does, so it never sends `clear`.
	 */
	async function resumeReport(): Promise<string | null> {
		const token = inheritedResumeToken();
		if (!token || !process.stdout.isTTY) return null;
		return buildResumeReport(
			{
				pid: process.pid,
				time: Math.floor(Date.now() / 1000),
				argv: await railResumeArgv(),
				cwd: process.cwd(),
			},
			token,
		);
	}

	// Outside the program that owns the panes, the rail is started or found there
	// and this process only waits on it.
	const entered = await backend.layout.enter({
		command: await tuiLaunchCommand({
			execPath: process.execPath,
			cliPath: cliFilePath(),
			args: process.argv.slice(2),
			home: homedir(),
		}),
		cwd: process.cwd(),
		repo: repoName,
		laidOut: cli.flags.layout,
		resumeReport: await resumeReport(),
	});
	if (entered.kind === 'delegated') return entered.exitCode;
	if (entered.kind === 'refused') {
		const [headline, ...details] = entered.message.split('\n');
		console.error(`\x1b[31m${headline}\x1b[0m`);
		for (const line of details) console.error(line);
		return 1;
	}

	let layout: LayoutSession | null = null;

	/**
	 * Settle what a process that died left behind before the rail shows the
	 * spaces: half-opened or half-closed spaces, and programs no space owns.
	 */
	async function maintainSpaces(runtime: TerminalRuntime) {
		const log = createLogger('cli');
		// The reap below keeps only the programs of spaces with an identity.
		const identitiesDone = startupTrace.current?.begin('outer-cleanup');
		await daos.spaceIdentities
			.moveCheckout(
				mainIdentity({
					repo: repoName,
					mainRoot,
					socket: settings.state.innerSocket,
				}),
			)
			.catch((error: unknown) => {
				log.warn(
					"Could not record the main space's identity",
					error instanceof Error ? error : undefined,
				);
			});
		// Partner agents have no idow run to record theirs.
		const {load: partnerLoad} = await currentConfig(repoConfig);
		if (partnerLoad.kind === 'valid') {
			await recordPartnerIdentities(daos.spaceIdentities, partnerLoad.config, {
				repo: repoName,
				mainRoot,
				socket: settings.state.innerSocket,
			}).catch((error: unknown) => {
				log.warn(
					"Could not record the partner agents' identities",
					error instanceof Error ? error : undefined,
				);
			});
		}

		await daos.spaceIdentities
			.respellFormatSessions()
			.catch((error: unknown) => {
				log.warn(
					'Could not respell stored session names',
					error instanceof Error ? error : undefined,
				);
			});
		identitiesDone?.();

		// A rename preserves a running conversation that the reap would kill, so
		// it runs first. Each rename is logged at info; stderr would list them as
		// TUI errors.
		const migrationDone = startupTrace.current?.begin('legacy-migration');
		const migrated = await runtime.migrate(repoName);
		migrationDone?.();
		if (migrated.kind === 'unavailable') {
			log.warn(`Could not migrate legacy sessions: ${migrated.reason}`);
		}

		// STA-1420: programs of spaces that are no longer registered accumulate
		// when Pappardelle is hard-quit between unregistering and the kill (or
		// when a slow pre_workspace_deinit is Ctrl-C'd mid-flow).
		const reapingDone = startupTrace.current?.begin('inner-reaping');
		// A space left half-opened or half-closed by a process that died is
		// settled by whether its programs run, before deciding what to reap.
		await daos.registry
			.settle({
				closing: new Set(),
				liveSpaces: async () => runtime.liveSpaces(repoName),
			})
			.catch((error: unknown) => {
				log.warn(
					'Could not settle unfinished spaces at startup',
					error instanceof Error ? error : undefined,
				);
			});
		const owned = protectedSessionNames(daos.registry, daos.spaceIdentities);
		if (owned.kind === 'unreadable') {
			// An unreadable registry is not an empty one: reaping against it
			// would kill every program of every open space.
			reapingDone?.();
			log.warn(
				'Skipped the reap: the spaces or their names could not be read',
				owned.error instanceof Error ? owned.error : undefined,
			);
			return;
		}

		if (owned.kind === 'missing') {
			reapingDone?.();
			log.warn(
				`Skipped the reap: no stored session names for ${owned.keys.join(', ')}`,
			);
			return;
		}

		const stations = readStations(daos);
		const named = daos.spaceIdentities.list();
		if (stations.kind === 'unreadable' || named.kind === 'unreadable') {
			reapingDone?.();
			log.warn(
				'Skipped the reap: the space parents or names could not be read',
			);
			return;
		}

		// Partner agents are not in the registry; a broken config keeps only the
		// registered spaces and the partners that still have children.
		const kept = keptSessionKeys(
			owned.keys,
			partnerLoad.kind === 'valid' ? partnerLoad.config : null,
			stations.stations,
			new Set(named.identities.map(identity => identity.key)),
		);
		const reaped = await runtime.reap(repoName, kept);
		// A config that can't be read hasn't removed anyone.
		if (partnerLoad.kind === 'valid') {
			await forgetRemovedPartners(daos, named.identities, kept).catch(
				(error: unknown) => {
					log.warn(
						'Could not forget the conversations of removed partners',
						error instanceof Error ? error : undefined,
					);
				},
			);
		}

		reapingDone?.();
		if (reaped.kind === 'unavailable') {
			log.warn(`Skipped the reap: ${reaped.reason}`);
		} else if (reaped.changed > 0) {
			console.error(
				`\x1b[33mPappardelle: reaped ${reaped.changed} orphaned session(s).\x1b[0m`,
			);
		}
	}
	// The rail has rows to act on only once its list is drawn.
	const firstRailPaint = Promise.withResolvers<void>();

	// Read while tmux and the renderer are set up, for the first list the rail
	// draws.
	function startWorkspaceReads() {
		const registry = Promise.resolve().then(() => daos.registry.openSpaces());
		// App reports a failed read when it takes this over.
		registry.catch(() => null);
		return {registry, mainWorktree: getMainWorktreeInfo()};
	}

	// From here this process renders the TUI. The CLI verbs above exit first.
	void beadsIssuePrefix();
	daos.deferCheckpoints();
	daos.allowStatusDaemonStart();
	const initialWorkspaces = startWorkspaceReads();

	// The host splits the panes while the renderer's modules load below.
	let layoutSetup: Promise<SetupOutcome> | undefined;
	if (cli.flags.layout) {
		await maintainSpaces(backend.runtime);
		const {load} = await currentConfig(repoConfig);
		layoutSetup = backend.layout.setup(
			layoutInputs(
				load.kind === 'valid' ? load.config : null,
				listOpenSpaces(daos.registry).length,
			),
		);
	}

	async function readDisplayMetadata() {
		const commitDone = startupTrace.current?.begin('commit-metadata');
		const sha = await readCommitSha(pappardelleDir);
		commitDone?.(sha === undefined ? 'unavailable' : 'ok');
		const commitSha = sha ?? 'unknown';

		// Resolve the version for display in the help overlay. A real release checkout
		// reports its own vX.Y.Z tag; a dev/worktree build (run from the monorepo, where
		// no release tag exists) reports the latest installed release flagged `-dev`;
		// neither resolvable → null, and the help line degrades to sha-only (STA-1494).
		const versionDone = startupTrace.current?.begin('version-metadata');
		const {version: installedVersion, isDev: isDevBuild} =
			await resolveDisplayVersion(pappardelleDir);
		versionDone?.();

		return {commitSha, installedVersion, isDevBuild};
	}
	let metadata: {
		commitSha?: string;
		installedVersion: string | null;
		isDevBuild: boolean;
	} = {installedVersion: null, isDevBuild: true};
	let finishUpdate: (
		info: Awaited<ReturnType<typeof safeCheckForUpdate>>,
	) => void;
	const updateCheckPromise = new Promise<
		Awaited<ReturnType<typeof safeCheckForUpdate>>
	>(resolve => {
		finishUpdate = resolve;
	});

	const importsDone = startupTrace.current?.begin('renderer-imports');
	const [
		{renderTui, rendererExitSignals},
		{default: App},
		{quitTui, tuiClosed},
	] = await Promise.all([
		import('./render-tui.ts'),
		import('./app.tsx'),
		import('./tui-quit.ts'),
	]).catch((error: unknown) => {
		importsDone?.('failed');
		throw error;
	});
	importsDone?.();
	if (layoutSetup) {
		const setup = await layoutSetup;
		if (setup.kind === 'ready') layout = setup.layout;
		else {
			console.error(
				`\x1b[33mWarning: ${setup.reason}. Running in standalone mode.\x1b[0m`,
			);
		}
	}

	// The rail's first frame already shows what the config sets, and an offer to
	// rewrite it comes before anything the user can open.
	const {planConfigMigrations} = await import('./config-migration.ts');
	const tuiConfig = await repoConfig();
	tuiConfig.watch();
	const startupMigrationPlan = planConfigMigrations(tuiConfig.current().layers);

	// OpenTUI owns terminal modes and restores them during renderer teardown.
	setStderrTerminalPassthrough(false);
	process.on('exit', () => {
		setStderrTerminalPassthrough(true);
		// OpenTUI turns on grapheme clustering (mode 2027) and leaves it on at exit.
		if (process.stdout.isTTY) process.stdout.write('\u001B[?2027l');
	});

	const rendererDone = startupTrace.current?.begin('renderer');
	function finishStartup() {
		void readDisplayMetadata().then(read => {
			metadata = read;
			// The user can quit while git is still answering.
			if (!renderer.isDestroyed) rerender(app());
		});
		void safeCheckForUpdate({
			projectDir: pappardelleDir,
			cache: daos.updateCheck,
		}).then(finishUpdate);
		// Wake-ups lost to a reboot can wait; loading this while the first
		// workspace attaches would hold that up.
		setTimeout(() => {
			void import('./supervise-runtime.ts').then(async ({rearmSchedules}) => {
				await rearmSchedules(daos.schedules, backend, checkout);
			});
		}, REARM_SCHEDULES_DELAY_MS).unref();
	}
	// The renderer exists only once the app is rendered; reports refused before
	// then go out at the first update after it.
	const statusOutput: {current?: RendererOutput} = {};
	const statusReporter = new StatusReporter(
		statusReportWriter(
			() => statusOutput.current,
			backend.layout.statusReportDepth(),
		),
	);
	void firstRailPaint.promise.then(finishStartup);
	const app = () => (
		<App
			daos={daos}
			backend={backend}
			layout={layout}
			isStandalone={layoutSetup !== undefined && layout === null}
			{...metadata}
			updateCheckPromise={updateCheckPromise}
			initialWorkspaces={initialWorkspaces}
			startupMigrationPlan={startupMigrationPlan}
			firstRailPaint={firstRailPaint.promise}
			onFirstRailPaint={firstRailPaint.resolve}
			statusReporter={statusReporter}
		/>
	);
	const popups = createPopupLayer(layout?.popup ?? null);
	const {renderer, rerender} = await renderTui(app(), {
		renderer: {exitOnCtrlC: false, exitSignals: rendererExitSignals},
		services: {
			store,
			config: tuiConfig,
			checkout,
			providers,
			issues,
			settings,
			errors: errorLog,
			popups,
		},
		onFailedViewClose(renderer) {
			void quitTui(renderer, {layout, popups, statusReporter});
		},
		ready: firstRailPaint.promise,
	});
	statusOutput.current = rendererOutput(renderer);
	rendererDone?.();

	layout?.routeDrops(renderer);

	await tuiClosed(renderer);
	tuiConfig.close();
	return 0;
}

/** What `pappardelle send` prints when the send did not go through. */
function sendRefusal(
	result: AgentSendResult,
	issueKey: string,
): string | undefined {
	switch (result) {
		case 'sent': {
			return undefined;
		}

		case 'prompt': {
			return `Not sent: ${issueKey} is showing a permission prompt, a question or a dialog. Answer it with \`pappardelle answer ${issueKey}\`; Escape can still be pressed on a prompt or question`;
		}

		case 'draft': {
			return `Not sent: ${issueKey}'s input box has text that sending would clear. Check it with \`pappardelle screen ${issueKey}\`, or pass --force`;
		}

		case 'no-composer': {
			return `Not sent: ${issueKey}'s input box isn't on screen, so a dialog such as /model may be open. Check it with \`pappardelle screen ${issueKey}\``;
		}

		case 'unsubmitted': {
			return `Not submitted: the text is in ${issueKey}'s input box but two Enters did not send it. Check it with \`pappardelle screen ${issueKey}\` before sending again`;
		}

		case 'unconfirmed': {
			return `Not confirmed: the text was pasted into ${issueKey}, but not seen to go through, so it may still be in its input box. Check it with \`pappardelle screen ${issueKey}\` before sending again`;
		}

		case 'no-session': {
			return `No agent is running in ${issueKey}`;
		}

		case 'exited': {
			return `Not sent: ${issueKey}'s agent has exited and its terminal is back at the shell`;
		}

		case 'busy': {
			return `Not sent: another send to ${issueKey} is still running after ${SEND_LOCK_TIMEOUT_MS / 1000}s`;
		}

		case 'failed': {
			return `Failed to send to ${issueKey}. The text may still have reached its input box, and --force may have cleared part of a draft there: check it with \`pappardelle screen ${issueKey}\``;
		}
	}
}

/** What `pappardelle send --keys` prints when the keys were not pressed, and any send to an unreachable runtime. */
function keyRefusal(
	result: KeyPressResult,
	issueKey: string,
	backend: string,
): string | undefined {
	switch (result.kind) {
		case 'sent': {
			return undefined;
		}

		case 'prompt': {
			return sendRefusal('prompt', issueKey);
		}

		case 'no-session':
		case 'exited': {
			return sendRefusal(result.kind, issueKey);
		}

		case 'unsupported': {
			return `Nothing pressed: ${keyName(result.key)} cannot be typed under backend: ${backend}`;
		}

		case 'failed': {
			return `Failed to press keys in ${issueKey}`;
		}

		case 'unavailable': {
			return `Could not reach ${issueKey}'s agent: ${result.reason}`;
		}
	}
}

process.exitCode = await cliExitCode(main);
