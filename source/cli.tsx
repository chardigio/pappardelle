#!/usr/bin/env bun
// First, so nothing this process starts inherits the terminal's OSC 7577 token.
import {inheritedResumeToken} from './resume-token.ts';
import {startStartupTrace, startupTrace} from './startup-trace.ts';
import {homedir} from 'node:os';
import {installationRoot, scriptsDir, cliFilePath} from './runtime.ts';
import path from 'node:path';
import {getWorktreePath, getMainWorktreeInfo} from './tmux.ts';
import {pathExists} from './path-exists.ts';
import {
	backendNameOrExit,
	invalidBackendMessage,
	type TerminalBackendName,
} from './backend.ts';
import {
	pressAgentKeys,
	submitPrompt,
	type AgentSendResult,
	type KeyPressResult,
} from './agent-send.ts';
import {keyName, parseAgentKeys} from './agent-keys.ts';
import type {
	LayoutSession,
	SetupOutcome,
	TerminalBackend,
	TerminalRuntime,
} from './backend-port.ts';
import {createBackend, processBackendDeps, railToolsFor} from './backends.ts';
import {layoutInputs} from './layout-plan.ts';
import {listOpenSpaces} from './space-registry.ts';
import {rendererOutput, type RendererOutput} from './renderer-output.ts';
import {StatusReporter, statusReportWriter} from './status-report.ts';
import {
	configExists,
	getDefaultHomeConfigDir,
	getRepoRoot,
	getMainRepoRoot,
	getRepoName,
	readConfig,
	resolveBackend,
	DEFAULT_TEAM_PREFIX,
	checkAgentProfile,
	unknownAgentProfileMessage,
	loadProviderConfigs,
	getBeadsPrefixes,
	loadBeadsIssuePrefix,
	getTeamPrefix,
	getProfileTeamPrefix,
} from './config.ts';
import {
	formatConfigErrors,
	ConfigNotFoundError,
	ConfigValidationError,
} from './config-errors.ts';
import {
	captureStderr,
	setStderrTerminalPassthrough,
	createLogger,
} from './logger.ts';

// Capture stderr early so OpenTUI/React rendering errors go to the log file
captureStderr();
import {bootstrapRepo} from './repo-bootstrap.ts';
import {createIssueTracker} from './providers/index.ts';
import {normalizeIssueIdentifier} from './issue-checker.ts';
import {isLinearIssueUrl} from './issue-utils.ts';
import {cliSpaceKey} from './cli-space-key.ts';
import {buildSpawnEnv} from './spawn-env.ts';
import {
	readCommitSha,
	readInstalledVersion,
	resolveDisplayVersion,
	safeCheckForUpdate,
} from './update-check.ts';
import {linkPr} from './link-pr.ts';
import {createStateDaos, type StateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {
	defaultCloseCommandDeps,
	runCloseCommand,
	runCloseTeardown,
} from './close-command.ts';
import {
	CLI_HELP,
	CliUsageError,
	LINE_COOK_USAGE,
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
import {
	confirmNewIssue,
	decideOpen,
	defaultConfirmNewIssueDeps,
	idowOpenFlags,
	markLineCook,
	runGit,
	runOpenSpaceCommand,
} from './open-space-command.ts';
import {
	describeChildOpened,
	describeLineCookMarkRefusal,
	describeOpenRefusal,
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
import {buildResumeReport} from './program-resume.ts';
import {SEND_LOCK_TIMEOUT_MS} from './send-lock.ts';
import {defaultUpdateCommandDeps, runUpdateCommand} from './update-command.ts';
import {railNotSupported, restartRail} from './restart-command.ts';
import {
	protectedSessionNames,
	mainIdentity,
	spaceWorktreePath,
} from './space-identity.ts';
import {callerSpace, readCheckout, resolveTargetSpace} from './space-target.ts';
import {exitAfterFlush} from './exit-after-flush.ts';

const SCRIPTS_DIR = scriptsDir;
const REARM_SCHEDULES_DELAY_MS = 5000;

const gate = subcommandGate(process.argv.slice(2));
if (gate.action === 'help') {
	console.log(gate.text);
	process.exit(0);
}

if (gate.action === 'reject') {
	console.error(gate.message);
	process.exit(2);
}

// A subcommand's modules load when it runs, so starting the TUI doesn't pay
// for them.
if (process.argv[2] === 'mcp' && process.argv[3] === 'install') {
	const {defaultMcpInstallDeps, installMcpServer} =
		await import('./mcp-install.ts');
	process.exit(await installMcpServer(await defaultMcpInstallDeps()));
}

if (process.argv[2] === 'mcp') {
	await import('./mcp-cli.ts');
}

// Hooks and config resolve from the repo root the way they do in the TUI,
// which runs from the main checkout, not from the worktree being closed.
if (process.argv[2] === 'close') {
	try {
		process.chdir(getMainRepoRoot());
	} catch {
		// Outside a git repo; checkConfig reports it.
	}
}

async function resolveCliSpaceKey(rawKey: string): Promise<string> {
	const resolved = await cliSpaceKey(
		rawKey,
		await readConfig(),
		createIssueTracker().name,
		loadBeadsIssuePrefix,
	);
	if (resolved.kind === 'key') return resolved.key;
	console.error(
		`${rawKey} needs team_prefix from .pappardelle.yml, which is invalid:\n${formatConfigErrors(resolved.errors)}`,
	);
	process.exit(1);
}

// Dispatched before parseCli so that `--field x` and `--field=x` both parse, and
// so that a mistyped verb exits instead of being read as a prompt.
if (process.argv[2] === 'space') {
	const {runSpaceCommand, defaultSpaceCommandDeps} =
		await import('./space-command.ts');
	await prepareStateDb();
	await exitAfterFlush(
		await runSpaceCommand(
			process.argv.slice(3),
			defaultSpaceCommandDeps({
				resolveKey: resolveCliSpaceKey,
				backendName: async () =>
					backendNameOrExit(await resolveBackend(process.env)),
			}),
		),
	);
}

// Dispatched before parseCli for the same reasons as `space`.
if (process.argv[2] === 'agent-profile') {
	const {runAgentProfileCommand, defaultAgentProfileCommandDeps} =
		await import('./agent-profile-command.ts');
	await exitAfterFlush(
		await runAgentProfileCommand(
			process.argv.slice(3),
			defaultAgentProfileCommandDeps(),
		),
	);
}

// Dispatched before parseCli, which would read the wrapped command's flags
// (including --help) as Pappardelle's own.
if (process.argv[2] === 'companion') {
	const companionArgv = process.argv.slice(3);
	const {runCompanionCommand} = await import('./companion-command.ts');
	let companionDaos: StateDaos | undefined;
	const bootstrap = async () => {
		if (!companionDaos) {
			const {daos} = await bootstrapRepo();
			companionDaos = daos;
		}

		return companionDaos;
	};

	await exitAfterFlush(
		await runCompanionCommand(companionArgv, {
			async resolveSpace(flag) {
				await checkConfig();
				await bootstrap();
				return resolveTargetSpace({
					flag,
					env: process.env,
					resolve: resolveCliSpaceKey,
				});
			},
			async runtime() {
				const name = backendNameOrExit(await resolveBackend(process.env));
				const backend = createBackend(
					name,
					await processBackendDeps(await bootstrap()),
				);
				return {
					repo: getRepoName(),
					backend: name,
					panes: backend.runtime.companionPanes,
					companionWidth: backend.layout.companionWidth,
				};
			},
			daos: bootstrap,
		}),
	);
}

const backendChoice = await resolveBackend(process.env);

/** The backend this process drives; a verb that needs one exits on an invalid name. */
function chosenBackendName(): TerminalBackendName {
	return backendNameOrExit(backendChoice);
}

/** The backend this process drives, reaching the spaces `daos` stores. */
async function terminalBackend(
	daos: StateDaos,
	options: Parameters<typeof processBackendDeps>[1] = {},
): Promise<TerminalBackend> {
	return createBackend(
		chosenBackendName(),
		await processBackendDeps(daos, options),
	);
}

// Dispatched before parseCli for the same reason as `companion`: their flags
// (--keys, --message) would otherwise be read as Pappardelle's own.
if (isSuperviseVerb(process.argv[2])) {
	await checkConfig();
	const {daos} = await bootstrapRepo();
	const [{runSuperviseCommand}, {defaultSuperviseDeps}] = await Promise.all([
		import('./supervise-command.ts'),
		import('./supervise-runtime.ts'),
	]);
	await exitAfterFlush(
		await runSuperviseCommand(
			process.argv.slice(2),
			await defaultSuperviseDeps(resolveCliSpaceKey, chosenBackendName(), daos),
		),
	);
}

const cli = (() => {
	try {
		return parseCli();
	} catch (error) {
		if (!(error instanceof CliUsageError)) throw error;
		console.error(error.message);
		process.exit(2);
	}
})();

if (cli.flags.version) {
	console.log(
		(await readInstalledVersion(path.join(installationRoot, 'package.json'))) ??
			'',
	);
	process.exit(0);
}

// Before config checks or TUI/idow dispatch, so `pappardelle list --help`,
// `pappardelle --help list` and `pappardelle STE-20 -h` print it too.
if (cli.flags.help) {
	console.log(CLI_HELP);
	process.exit(0);
}

// Neither restart nor update takes positional arguments; reject extra words
// here (after parseCli reads flags in any order) so `--yes restart extra` cannot
// fall through to the new-issue prompt branch.
const unexpectedArgs = unexpectedSubcommandArgs(cli.input);
if (unexpectedArgs !== null) {
	console.error(unexpectedArgs);
	process.exit(2);
}

if (
	cli.flags.profile !== undefined &&
	(!cli.flags.profile.trim() || cli.input.length === 0)
) {
	console.error('Usage: pappardelle --profile <name> <prompt or issue-key>');
	process.exit(1);
}

if (cli.flags.agentProfile?.trim() === '') {
	console.error('--agent-profile needs an agent profile name');
	process.exit(1);
}

if (cli.flags.agentProfile !== undefined && cli.input.length === 0) {
	console.error(
		'Usage: pappardelle --agent-profile <name> <prompt or issue-key>',
	);
	process.exit(1);
}

// A child space opens an issue that is already a child of its parent's in the
// tracker, so there has to be one to check.
const PARENT_NEEDS_ISSUE_KEY =
	'--parent needs an issue key: pappardelle --parent <space-key> <issue-key>';
if (cli.flags.parent?.trim() === '') {
	console.error(
		'--parent needs a space key: pappardelle --parent <space-key> <issue-key>',
	);
	process.exit(2);
}

if (cli.flags.parent !== undefined && cli.input.length === 0) {
	console.error(PARENT_NEEDS_ISSUE_KEY);
	process.exit(2);
}

if (cli.flags.resume && cli.input.length === 0) {
	console.error('Usage: pappardelle --resume <prompt or issue-key>');
	process.exit(1);
}

const pappardelleDir = installationRoot;

const isRestart = cli.input.length === 1 && cli.input[0] === 'restart';

// Dispatched before checkConfig so these work from any directory, not just a
// repo with a .pappardelle.yml.
if (cli.input.length === 1 && cli.input[0] === 'update') {
	process.exit(
		await runUpdateCommand(
			{restartTuis: cli.flags.restartTuis},
			await defaultUpdateCommandDeps(
				pappardelleDir,
				backendChoice.kind === 'chosen'
					? {
							kind: 'chosen',
							backend: {
								name: backendChoice.name,
								railTools: railToolsFor(backendChoice.name),
							},
						}
					: {kind: 'invalid', message: invalidBackendMessage(backendChoice)},
			),
		),
	);
}

const backendName = chosenBackendName();

// The detached half of a self-close. Its cwd is the main repo root and its key
// is already resolved, and the worktree it was asked from may be gone.
if (cli.input[0] === 'close' && cli.flags.teardownOnly) {
	if (cli.input.length !== 2) process.exit(1);
	const {daos} = await bootstrapRepo();
	const {runtime} = await terminalBackend(daos);
	process.exit(
		await runCloseTeardown(
			cli.input[1]!,
			defaultCloseCommandDeps(daos, runtime),
		),
	);
}

if (process.argv[2] === 'plugin') {
	const {defaultPluginInstallDeps, installPlugin} =
		await import('./plugin-install.ts');
	process.exit(await installPlugin(defaultPluginInstallDeps(pappardelleDir)));
}

if (isRestart && cli.flags.hard) {
	const tools = railToolsFor(backendName);
	if (!tools?.hardRestart) {
		console.log(railNotSupported('pappardelle restart --hard', backendName));
		process.exit(1);
	}

	await prepareStateDb();
	const res = await tools.hardRestart(cli.flags.yes ?? false);
	if (res.kind === 'failed') {
		console.error(res.reason);
		process.exit(1);
	}

	process.exit(0);
}

// Check for .pappardelle.yml config file
async function checkConfig(): Promise<void> {
	let repoRoot: string;
	try {
		repoRoot = getRepoRoot();
	} catch {
		console.error(
			'\x1b[31mError: pappardelle must be run from within a git repository.\x1b[0m',
		);
		console.error(
			'\x1b[33mPlease navigate to a git repository and try again.\x1b[0m',
		);
		process.exit(1);
	}

	try {
		if (!(await configExists())) {
			console.error(
				'\x1b[31mError: No .pappardelle.yml found for this repo.\x1b[0m',
			);
			console.error('');
			console.error(
				'\x1b[33mPappardelle requires a configuration file to operate.\x1b[0m',
			);
			console.error('');
			console.error(`Create .pappardelle.yml at: ${repoRoot}/.pappardelle.yml`);
			console.error(
				`Or set machine-wide defaults in: ${getDefaultHomeConfigDir()}/.pappardelle.yml`,
			);
			console.error('');
			console.error(
				'See https://github.com/chardigio/pappardelle for the configuration schema.',
			);
			process.exit(1);
		}
	} catch (error) {
		if (error instanceof ConfigNotFoundError) {
			console.error(
				'\x1b[31mError: No .pappardelle.yml found for this repo.\x1b[0m',
			);
			console.error('');
			console.error(
				`Create .pappardelle.yml at: ${error.repoRoot}/.pappardelle.yml`,
			);
			console.error(
				`Or set machine-wide defaults in: ${getDefaultHomeConfigDir()}/.pappardelle.yml`,
			);
			process.exit(1);
		} else if (error instanceof ConfigValidationError) {
			console.error(`\x1b[31m${formatConfigErrors(error.errors)}\x1b[0m`);
			console.error('');
			console.error('Please fix the configuration and try again.');
			process.exit(1);
		} else {
			console.error(error instanceof Error ? error.message : String(error));
			process.exit(1);
		}
	}
}

if (cli.input[0] === 'link-pr') {
	try {
		if (cli.input.length !== 2)
			throw new Error(
				'Usage: pappardelle link-pr <url> [--workspace <workspace-root>]',
			);
		const providers = await loadProviderConfigs();
		// A GitLab host from a layer that failed to parse would link the wrong MR.
		if (providers.layerErrors.length > 0)
			throw new Error(formatConfigErrors(providers.layerErrors));
		await prepareStateDb();
		const result = await linkPr(
			cli.input[1]!,
			process.cwd(),
			cli.flags.workspace ? path.resolve(cli.flags.workspace) : getRepoRoot(),
			{
				daosFor: repo => createStateDaos({repo}),
				gitlabHost: providers.vcs_host?.host,
			},
		);
		console.log(
			`Linked ${result.link.url} (${result.link.remoteBranch}) to ${result.issueKey}`,
		);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
	process.exit(0);
}

if (cli.input.length === 0) {
	startStartupTrace();
	createLogger('cli').info('Pappardelle starting');
}
const configurationDone = startupTrace.current?.begin('configuration');
await checkConfig();
configurationDone?.();

const bootstrapDone = startupTrace.current?.begin('repo-bootstrap');
const {repoName, daos} = await bootstrapRepo();
bootstrapDone?.();

// Logged once, so a bug report says which pane backend was in play.
if (backendName !== 'tmux') {
	createLogger('cli').info(`Terminal backend: ${backendName}`);
}

if (isRestart) {
	process.exit(
		await restartRail(await terminalBackend(daos), line => {
			console.log(line);
		}),
	);
}

// Handle `pappardelle highlight STA-XXX`: record the request and exit
if (cli.input[0] === 'highlight') {
	const issueKey = cli.input[1];
	if (!issueKey) {
		console.error('Usage: pappardelle highlight <issue-key> [--focus]');
		process.exit(1);
	}

	await daos.highlight.request({
		issueKey,
		focus: cli.flags.focus === true,
	});
	process.exit(0);
}

// Handle `pappardelle send STA-XXX text` — submit a prompt to a space's agent
if (cli.input[0] === 'send') {
	const {
		key: rawKey,
		text: argText,
		keys,
		force,
	} = parseSendArgs(process.argv.slice(2));
	let text = argText;
	if (keys.length > 0 && text) {
		console.error('Pass text or --keys, not both');
		process.exit(1);
	}

	if (!text && keys.length === 0) text = (await readPipedStdin()) ?? '';

	if (!rawKey || (!text && keys.length === 0)) {
		console.error(
			'Usage: pappardelle send <issue-key> [--force] [text]  (or text on stdin)\n       pappardelle send <issue-key> --keys <key> [--keys <key>]...',
		);
		process.exit(1);
	}

	const parsed = parseAgentKeys(keys);
	if (parsed.kind === 'invalid') {
		console.error(`Unknown key ${JSON.stringify(parsed.name)}; ${parsed.hint}`);
		process.exit(2);
	}

	const issueKey = await resolveCliSpaceKey(rawKey);
	const backend = await terminalBackend(daos);
	const space = {repo: repoName, key: issueKey};
	const pressed =
		keys.length > 0
			? await pressAgentKeys(backend.runtime, space, parsed.keys)
			: null;
	const result =
		pressed ?? (await submitPrompt(backend.runtime, space, text, {force}));
	await recordSupervision(
		getRepoName(),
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
		process.exit(1);
	}

	process.exit(0);
}

function spacesUnreadable(error: unknown): string {
	return `Could not read the spaces: ${error instanceof Error ? error.message : String(error)}`;
}

if (cli.input[0] === 'line-cook') {
	const caller = callerFromEnv(process.env);
	const rawKey = cli.input[1];
	if (cli.input.length > 2) {
		console.error(`Usage: ${LINE_COOK_USAGE}`);
		process.exit(2);
	}

	const own = await callerSpace({
		env: process.env,
		cwd: process.cwd(),
		checkout: readCheckout({repoName: getRepoName, mainRoot: getMainRepoRoot}),
		identities: () => daos.spaceIdentities,
	});
	const key =
		rawKey !== undefined
			? await resolveCliSpaceKey(rawKey)
			: own.kind === 'none'
				? undefined
				: own.key;
	if (key === undefined) {
		console.error('Not in a Pappardelle space; pass a KEY');
		process.exit(2);
	}

	const mark = await markLineCook(caller, key, {daos});
	if (mark.kind === 'marked' || mark.kind === 'already') {
		console.log(
			`${key} is ${mark.kind === 'marked' ? 'now' : 'already'} a line cook`,
		);
		process.exit(0);
	}

	console.error(
		mark.kind === 'refused'
			? describeLineCookMarkRefusal(mark.reason, key)
			: spacesUnreadable(mark.error),
	);
	process.exit(1);
}

if (cli.input[0] === 'close') {
	const rawKey = cli.input[1];
	if (!rawKey || cli.input.length !== 2) {
		console.error('Usage: pappardelle close <issue-key> [--yes]');
		process.exit(1);
	}

	const issueKey = await resolveCliSpaceKey(rawKey);
	const {runtime} = await terminalBackend(daos);
	process.exit(
		await runCloseCommand(
			{key: issueKey, yes: cli.flags.yes ?? false},
			defaultCloseCommandDeps(daos, runtime),
		),
	);
}

async function readOptionalConfig() {
	const load = await readConfig();
	if (load.kind === 'invalid') {
		console.error(formatConfigErrors(load.errors));
	}

	return load.kind === 'valid' ? load.config : null;
}

if (cli.input[0] === 'spaces') {
	const {runSpacesCommand} = await import('./spaces-command.ts');
	const {runtime, tmuxDetails} = await terminalBackend(daos);
	await exitAfterFlush(
		await runSpacesCommand({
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
			config: await readOptionalConfig(),
			home: homedir(),
			json: cli.flags.json ?? false,
			out: text => console.log(text),
		}),
	);
}

if (cli.input[0] === 'read') {
	const rawKey = cli.input[1];
	if (!rawKey || cli.input.length > 2) {
		console.error('Usage: pappardelle read <issue-key> [--turns N] [--json]');
		process.exit(1);
	}

	const issueKey = await resolveCliSpaceKey(rawKey);
	const {runReadCommand} = await import('./read-command.ts');
	await exitAfterFlush(
		await runReadCommand({
			issueKey,
			worktree: await getWorktreePath(issueKey),
			spaceState: daos.spaceState,
			agentSessions: daos.agentSessions,
			config: await readOptionalConfig(),
			home: homedir(),
			turns: cli.flags.turns,
			json: cli.flags.json ?? false,
			out: text => console.log(text),
			err: text => console.error(text),
		}),
	);
}

// If a prompt is provided as positional argument, spawn idow directly and exit
if (cli.input.length > 0) {
	const prompt = cli.input.join(' ');

	// Normalize issue identifiers (supports bare numbers like '400')
	const load = await readConfig();
	if (load.kind === 'invalid') {
		console.error(formatConfigErrors(load.errors));
		process.exit(1);
	}

	const config = load.kind === 'valid' ? load.config : null;
	const {agentProfile} = cli.flags;
	if (agentProfile !== undefined) {
		if (!config) {
			console.error(
				`Could not check agent profile "${agentProfile}": no .pappardelle.yml`,
			);
			process.exit(1);
		}

		const check = checkAgentProfile(config, agentProfile);
		if (check.kind === 'unknown') {
			console.error(unknownAgentProfileMessage(agentProfile, check.names));
			process.exit(1);
		}
	}

	let teamPrefix = config ? getTeamPrefix(config) : DEFAULT_TEAM_PREFIX;
	const profile = cli.flags.profile
		? config?.profiles[cli.flags.profile]
		: undefined;
	if (config && profile) teamPrefix = getProfileTeamPrefix(profile, config);
	const normalizedIssueKey = normalizeIssueIdentifier(
		prompt,
		teamPrefix,
		createIssueTracker().name,
		config ? getBeadsPrefixes(config, await loadBeadsIssuePrefix()) : [],
	);
	const finalPrompt = normalizedIssueKey ?? prompt;

	if (cli.flags.parent !== undefined && normalizedIssueKey === null) {
		console.error(PARENT_NEEDS_ISSUE_KEY);
		process.exit(2);
	}

	if (normalizedIssueKey === null && !isLinearIssueUrl(prompt)) {
		const outcome = await confirmNewIssue(
			prompt,
			cli.flags.yes === true,
			defaultConfirmNewIssueDeps(),
		);
		if (outcome === 'rejected') process.exit(1);
		if (outcome === 'cancelled') process.exit(0);
	}

	const caller = callerFromEnv(process.env);
	const parent =
		cli.flags.parent === undefined
			? null
			: await resolveCliSpaceKey(cli.flags.parent);
	const decision = await decideOpen(
		{
			opener: caller,
			...(normalizedIssueKey === null
				? {issueKey: null, parent: null}
				: {issueKey: normalizedIssueKey, parent}),
			lineCook: cli.flags.lineCook === true,
			sousChefEnabled: config?.sous_chef?.enabled === true,
		},
		{daos, tracker: createIssueTracker(), git: runGit},
	);
	if (decision.kind === 'unreadable') {
		console.error(spacesUnreadable(decision.error));
		process.exit(1);
	}

	if (decision.kind === 'refused') {
		console.error(describeOpenRefusal(decision.reason, finalPrompt));
		process.exit(1);
	}

	console.log(`Starting new session with: "${finalPrompt}"`);

	// A space reopened by key resumes its conversation. Its worktree may have
	// no stored identity: it closed before identities were stored.
	const worktreeOnDisk = async (key: string | null) => {
		if (!key) return false;
		const found = spaceWorktreePath(
			daos.spaceIdentities,
			homedir(),
			getRepoName(),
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
		cwd: getRepoRoot(),
		env: buildSpawnEnv(getRepoRoot(), getMainRepoRoot(), backendName),
		registry: daos.registry,
		waitForAgent: cli.flags.wait
			? async (issueKey, since) => {
					const worktree = await getWorktreePath(issueKey);
					const {runtime} = await terminalBackend(daos);
					return (
						worktree !== null &&
						waitForAgentStart({
							claudeStatus: daos.claudeStatus,
							statusKey: hookStatusKey(getRepoName(), issueKey),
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
	if (status === 0 && decision.kind === 'child' && parent !== null) {
		console.log(
			describeChildOpened({
				parent,
				child: finalPrompt,
				parentWoken: await pidLockHeld(
					wakeLockPath(DEFAULT_REPO_STATE_ROOT, repoName, parent),
				),
			}),
		);
	}

	process.exit(status);
}

// The rail starts the status monitors of the agents it lists.
const backend = await terminalBackend(daos, {rail: true});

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
if (entered.kind === 'delegated') process.exit(entered.exitCode);
if (entered.kind === 'refused') {
	const [headline, ...details] = entered.message.split('\n');
	console.error(`\x1b[31m${headline}\x1b[0m`);
	for (const line of details) console.error(line);
	process.exit(1);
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
		.moveMain(
			mainIdentity({
				repo: repoName,
				mainRoot: getMainRepoRoot(),
				env: process.env,
			}),
		)
		.catch((error: unknown) => {
			log.warn(
				"Could not record the main space's identity",
				error instanceof Error ? error : undefined,
			);
		});
	await daos.spaceIdentities.respellFormatSessions().catch((error: unknown) => {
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

	const reaped = await runtime.reap(repoName, owned.keys);
	reapingDone?.();
	if (reaped.kind === 'unavailable') {
		log.warn(`Skipped the reap: ${reaped.reason}`);
	} else if (reaped.changed > 0) {
		console.error(
			`\x1b[33mPappardelle: reaped ${reaped.changed} orphaned session(s).\x1b[0m`,
		);
	}
}
let finishFirstRailPaint: () => void;
const firstRailPaint = new Promise<void>(resolve => {
	finishFirstRailPaint = resolve;
});

// Read while tmux and the renderer are set up, for the first list the rail
// draws.
function startWorkspaceReads() {
	const registry = Promise.resolve().then(() => daos.registry.openSpaces());
	// App reports a failed read when it takes this over.
	registry.catch(() => null);
	return {registry, mainWorktree: getMainWorktreeInfo()};
}

// From here this process renders the TUI. The CLI verbs above exit first.
void loadBeadsIssuePrefix();
daos.deferCheckpoints();
daos.allowStatusDaemonStart();
const initialWorkspaces = startWorkspaceReads();

// The host splits the panes while the renderer's modules load below.
let layoutSetup: Promise<SetupOutcome> | undefined;
if (cli.flags.layout) {
	await maintainSpaces(backend.runtime);
	const load = await readConfig();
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
const [{renderTui, rendererExitSignals}, {default: App}, {quitTui, tuiClosed}] =
	await Promise.all([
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
// One read after the other: a config layer that is a FIFO answers one read.
const startupConfig = await readConfig();
const startupMigrationPlan = await planConfigMigrations();

// OpenTUI owns terminal modes and restores them during renderer teardown.
setStderrTerminalPassthrough(false);
process.on('exit', () => {
	setStderrTerminalPassthrough(true);
	// OpenTUI turns on grapheme clustering (mode 2027) and leaves it on at exit.
	if (process.stdout.isTTY) process.stdout.write('\u001B[?2027l');
});

const rendererDone = startupTrace.current?.begin('renderer');
let railPainted = false;
// The rail has rows to act on only once its list is drawn.
const railReady = Promise.withResolvers<void>();
function finishStartup() {
	if (railPainted) return;
	railPainted = true;
	railReady.resolve();
	finishFirstRailPaint();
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
			await rearmSchedules(daos.schedules, backend);
		});
	}, REARM_SCHEDULES_DELAY_MS);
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
const app = () => (
	<App
		daos={daos}
		backend={backend}
		layout={layout}
		isStandalone={layoutSetup !== undefined && layout === null}
		{...metadata}
		updateCheckPromise={updateCheckPromise}
		initialWorkspaces={initialWorkspaces}
		startupConfig={startupConfig}
		startupMigrationPlan={startupMigrationPlan}
		firstRailPaint={firstRailPaint}
		onFirstRailPaint={finishStartup}
		statusReporter={statusReporter}
	/>
);
const {renderer, rerender} = await renderTui(
	app(),
	{exitOnCtrlC: false, exitSignals: rendererExitSignals},
	renderer => {
		void quitTui(renderer, layout, statusReporter);
	},
	railReady.promise,
);
statusOutput.current = rendererOutput(renderer);
rendererDone?.();

layout?.routeDrops(renderer);

await tuiClosed(renderer);
process.exit(0);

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

		case 'unsubmitted': {
			return `Not submitted: the text is in ${issueKey}'s input box but two Enters did not send it. Check it with \`pappardelle screen ${issueKey}\` before sending again`;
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
			return `Failed to send to ${issueKey}. The text may still have reached its input box: check it with \`pappardelle screen ${issueKey}\``;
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
