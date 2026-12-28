// `--internal-state <verb>`: what bash asks the binary to do, so that scripts
// never write state files or SQL, or run a tracker CLI that can hang them.

// First, so nothing this process starts inherits the terminal's OSC 7577 token.
import './resume-token/register.ts';
import {homedir} from 'node:os';
import {parseArgs} from 'node:util';
import {
	mainIdentity,
	newSpaceIdentity,
	spaceWorktreePath,
} from './space-identity.ts';
import {
	checkAgentProfile,
	getDefaultHomeConfigDir,
	resumeAgentProfile,
	configPathsOf,
	unknownAgentProfileMessage,
	type ConfigPaths,
} from './config.ts';
import {readCheckout, type CheckoutLookup} from './space-target.ts';
import {
	configExists,
	currentConfig,
	fileConfigSource,
	missingConfigMessage,
	openConfig,
	requireConfig,
	resolveBackend,
	type ConfigRepository,
	type ConfigSnapshot,
	readConfigOnce,
} from './config-repository.ts';
import {chosenBackendName} from './backend.ts';
import {cliExitCode} from './cli-exit.ts';
import {formatConfigErrors} from './config-errors.ts';
import {isOwnSetting, readRepoEnvrc, reportUnread} from './envrc.ts';
import {shellQuote} from './shell-quote.ts';
import {lastRunAgentProfile} from './space-state.ts';
import {createStateDaos, type StateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {isParseArgsError} from './parse-args-error.ts';
import {IDOW_ISSUE_READ_TIMEOUT_MS, issueRead} from './providers/issue-read.ts';
import {readStateSettings} from './state-env.ts';
import {commandFailedMessage, runTiedProcess, succeeded} from './subprocess.ts';

type Verb = (args: string[]) => number | Promise<number>;

const settings = readStateSettings(process.env);

async function preparedDaos(repo: string): Promise<StateDaos> {
	await prepareStateDb({settings});
	return createStateDaos({settings, repo});
}

/** The config of the checkout idow runs for, read once. */
async function idowConfig(paths: ConfigPaths): Promise<ConfigSnapshot> {
	return readConfigOnce(fileConfigSource({paths}));
}

let checkoutHere: CheckoutLookup | undefined;
function lookupHere(): CheckoutLookup {
	checkoutHere ??= readCheckout(process.env);
	return checkoutHere;
}

let openedConfig: Promise<ConfigRepository> | undefined;
async function repoConfig(): Promise<ConfigRepository> {
	openedConfig ??= openConfig(
		fileConfigSource({paths: configPathsOf(lookupHere())}),
	);
	return openedConfig;
}

function usage(message: string): number {
	console.error(`pappardelle --internal-state: ${message}`);
	return 2;
}

/** The config layers idow reads: `--project-root` is the checkout it runs for, `--main-root` the main checkout it falls back to. */
function idowConfigPaths<Extra extends string, Flag extends string = never>(
	args: string[],
	extra: readonly Extra[] = [],
	flags: readonly Flag[] = [],
): {
	paths: ConfigPaths | undefined;
	positionals: string[];
	values: Partial<Record<Extra, string> & Record<Flag, boolean>>;
} {
	const {values, positionals} = parseArgs({
		args,
		allowPositionals: true,
		options: {
			'project-root': {type: 'string'},
			'main-root': {type: 'string'},
			...Object.fromEntries(extra.map(name => [name, {type: 'string'}])),
			...Object.fromEntries(flags.map(name => [name, {type: 'boolean'}])),
		},
	});
	const projectDir = values['project-root'];
	const mainRoot = values['main-root'];
	return {
		paths:
			typeof projectDir === 'string' && typeof mainRoot === 'string'
				? {
						homeConfigDir: getDefaultHomeConfigDir(),
						projectDir,
						fallbackProjectDir: () => mainRoot,
					}
				: undefined,
		positionals,
		values: values as Partial<Record<Extra, string> & Record<Flag, boolean>>,
	};
}

const verbs: Record<string, Verb> = {
	/**
	 * What idow records about a space before it starts the space's sessions.
	 * `--worktree <path>` is the space's worktree and `--main-root <path>` the
	 * main checkout's, recorded with the session names the space is created with.
	 * `--register --owner <pid>` holds the space for the process setting it up,
	 * `--open` records it open without its sessions, as a benchmark seeds spaces,
	 * `--created-issue` says this run created the space's issue,
	 * `--profile <name>` is the profile the space was created or reopened with,
	 * `--title=<title>` is the issue's title as idow read it from the tracker,
	 * `--fresh` says the space's key has no earlier conversation to resume,
	 * `--station-chef` marks the space a station chef, and `--partner-parent <name>`
	 * records it as that partner agent's child space.
	 */
	async 'prepare-space'(args) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {
				repo: {type: 'string'},
				worktree: {type: 'string'},
				'main-root': {type: 'string'},
				register: {type: 'boolean'},
				open: {type: 'boolean'},
				owner: {type: 'string'},
				'created-issue': {type: 'boolean'},
				profile: {type: 'string'},
				title: {type: 'string'},
				fresh: {type: 'boolean'},
				'station-chef': {type: 'boolean'},
				'partner-parent': {type: 'string'},
			},
		});
		const [key] = positionals;
		const {repo, worktree, 'main-root': mainRoot} = values;
		if (!repo || !worktree || !mainRoot || !key || positionals.length !== 1)
			return usage(
				'prepare-space needs --repo <name>, --worktree <path>, --main-root <path> and one space key',
			);
		const owner = Number(values.owner);
		if (values.register && (!Number.isInteger(owner) || owner <= 0))
			return usage('prepare-space: --register needs --owner <pid>');
		const daos = await preparedDaos(repo);
		// A registered key must always have an identity, so it is written first.
		await daos.spaceIdentities.record(
			newSpaceIdentity({
				repo,
				key,
				worktreePath: worktree,
				socket: settings.innerSocket,
			}),
		);
		// Only a TUI start moves main: this idow may run under another socket
		// or from another clone of the repo.
		await daos.spaceIdentities.record(
			mainIdentity({repo, mainRoot, socket: settings.innerSocket}),
		);

		// Before the registry lists the key, so the rail never shows it as a
		// space of its own.
		if (values['partner-parent'])
			await daos.spaceParents.record({
				key,
				parent: values['partner-parent'],
				kind: 'partner',
			});
		if (values.register) await daos.registry.reserveStart(key, owner);
		if (values.open) await daos.registry.add(key);

		if (values.fresh) {
			await daos.agentSessions.clear(key);
			await daos.spaceState.write(key, {agentProfile: undefined});
		}
		if (values['created-issue']) await daos.issueMeta.markCreated(key);
		const patch = {
			...(values.profile === undefined ? {} : {profile: values.profile}),
			...(values.title === undefined ? {} : {issueTitle: values.title}),
			...(values['station-chef'] ? {stationChef: true} : {}),
		};
		if (Object.keys(patch).length > 0) await daos.spaceState.write(key, patch);

		return 0;
	},

	/**
	 * Record that idow is starting a space's agent session with the agent
	 * profile `--agent-profile <name>`, a claude one when `--claude` is given.
	 * The session's hook records the agent's session id under it.
	 */
	async 'launch-agent'(args) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {
				repo: {type: 'string'},
				'agent-profile': {type: 'string'},
				claude: {type: 'boolean'},
			},
		});
		const [key] = positionals;
		const {repo, 'agent-profile': name} = values;
		if (!repo || !name || !key || positionals.length !== 1)
			return usage(
				'launch-agent needs --repo <name>, --agent-profile <name> and one space key',
			);
		const daos = await preparedDaos(repo);
		await daos.spaceState.write(key, {
			agentProfile: {name, isClaude: values.claude === true},
		});
		return 0;
	},

	/**
	 * Where the space's worktree is: the one stored for it, else where a new
	 * space's goes. idow creates it there.
	 */
	async 'worktree-path'(args) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {repo: {type: 'string'}},
		});
		const [key] = positionals;
		const {repo} = values;
		if (!repo || !key || positionals.length !== 1)
			return usage('worktree-path needs --repo <name> and one space key');
		const {spaceIdentities} = await preparedDaos(repo);
		const lookup = spaceWorktreePath(spaceIdentities, homedir(), repo, key);
		if (lookup.kind === 'unreadable') throw lookup.error;
		console.log(lookup.path);
		return 0;
	},

	/** `space get` and `space list` for idow, in the repo `--repo <name>` names. */
	async space(args) {
		// Every other argument is the space command's own, passed on in order.
		const {values, tokens} = parseArgs({
			args,
			options: {repo: {type: 'string'}},
			strict: false,
			allowPositionals: true,
			tokens: true,
		});
		const {repo} = values;
		if (typeof repo !== 'string' || !repo)
			return usage('space needs --repo <name>');
		const repoArgs = new Set(
			tokens.flatMap(token =>
				token.kind === 'option' && token.name === 'repo'
					? token.inlineValue
						? [token.index]
						: [token.index, token.index + 1]
					: [],
			),
		);
		const {defaultSpaceCommandDeps, runSpaceCommand} =
			await import('./space-command.ts');
		const {readBackendEnv} = await import('./backends.ts');
		await prepareStateDb({settings});
		return runSpaceCommand(
			args.filter((_, index) => !repoArgs.has(index)),
			defaultSpaceCommandDeps({
				settings: {
					state: settings,
					backend: await readBackendEnv(process.env),
				},
				repo,
				checkout: lookupHere(),
				env: process.env,
				resolveKey: async key => key,
				backendName: async () =>
					chosenBackendName(
						resolveBackend(process.env, await currentConfig(repoConfig)),
					),
				config: repoConfig,
			}),
		);
	},

	/**
	 * Whether idow's --agent-profile names an agent profile, read from the
	 * config layers idow reads: `--project-root <dir>` is the checkout idow
	 * runs for and `--main-root <dir>` the main checkout it falls back to.
	 */
	async 'check-agent-profile'(args) {
		const {paths, positionals} = idowConfigPaths(args);
		const [name] = positionals;
		if (!paths || !name || positionals.length !== 1)
			return usage(
				'check-agent-profile needs --project-root <dir>, --main-root <dir> and one agent profile name',
			);
		const config = requireConfig(await idowConfig(paths));
		const check = checkAgentProfile(config, name);
		if (check.kind === 'known') return 0;
		console.error(unknownAgentProfileMessage(name, check.names));
		return 1;
	},

	/**
	 * The agent profile idow launches a space's agent on, as JSON: the
	 * ResumeAgentProfile `kind` and its fields, with `name` the agent profile
	 * to launch. `--profile` is the workspace profile idow selected.
	 * `--station-chef` says this open marks the space a station chef, which idow
	 * records only later, and `--created-issue` that this run created the
	 * space's issue, so nothing its key last ran is the space's. Takes the same
	 * roots as `check-agent-profile`.
	 */
	async 'resume-agent-profile'(args) {
		const {paths, positionals, values} = idowConfigPaths(
			args,
			['repo', 'profile'],
			['station-chef', 'created-issue'],
		);
		const [key] = positionals;
		const {repo, profile} = values;
		if (!paths || !repo || !profile || !key || positionals.length !== 1)
			return usage(
				'resume-agent-profile needs --project-root <dir>, --main-root <dir>, --repo <name>, --profile <name> and one space key',
			);
		const config = requireConfig(await idowConfig(paths));
		const daos = await preparedDaos(repo);
		const lastRun = lastRunAgentProfile(key, daos);
		if (lastRun.kind === 'unreadable') throw lastRun.error;
		const resume = resumeAgentProfile(config, key, {
			lastRun:
				lastRun.kind === 'last-run' && !values['created-issue']
					? lastRun.name
					: undefined,
			profile,
			stationChef:
				values['station-chef'] === true ||
				daos.spaceState.read(key)?.stationChef === true,
		});
		const {profile: launched, ...facts} = resume;
		console.log(JSON.stringify({...facts, name: launched.name}));
		return 0;
	},

	/**
	 * The Pappardelle settings that the `.envrc` of the checkout idow runs for,
	 * then the main checkout's, add to its environment, as `export` lines for
	 * bash to eval. One that can't be read is reported and exported empty, which
	 * means unset, so no command idow runs reads it either. Takes the same roots
	 * as `check-agent-profile`.
	 */
	async envrc(args) {
		const {values} = parseArgs({
			args,
			options: {
				'project-root': {type: 'string'},
				'main-root': {type: 'string'},
			},
		});
		const {'project-root': projectRoot, 'main-root': mainRoot} = values;
		if (!projectRoot || !mainRoot)
			return usage('envrc needs --project-root <dir> and --main-root <dir>');
		const {added, unread} = await readRepoEnvrc(
			[projectRoot, mainRoot],
			process.env,
		);
		const unreadSettings = unread.filter(({name}) => isOwnSetting(name));
		reportUnread(unreadSettings);
		const exports = [
			...Object.entries(added).filter(([name]) => isOwnSetting(name)),
			...unreadSettings.map(({name}) => [name, ''] as const),
		];
		for (const [name, value] of exports)
			console.log(`export ${name}=${shellQuote(value)}`);
		return 0;
	},

	/**
	 * Whether the config idow reads exists and is usable, checked as the TUI
	 * checks it, so idow refuses the same configs. Takes the same roots as
	 * `check-agent-profile`.
	 */
	async 'check-config'(args) {
		const {paths, positionals} = idowConfigPaths(args);
		if (!paths || positionals.length > 0)
			return usage(
				'check-config needs --project-root <dir> and --main-root <dir>',
			);
		const snapshot = await idowConfig(paths);
		if (!configExists(snapshot)) {
			console.error(missingConfigMessage(paths.projectDir!));
			return 1;
		}

		if (snapshot.load.kind !== 'invalid') return 0;
		console.error(`Error: ${formatConfigErrors(snapshot.load.errors)}`);
		return 1;
	},

	/**
	 * The backend idow's space runs on, resolved as the TUI resolves it, from
	 * the layers `check-config` reads. A layer that fails to parse is left out,
	 * so the home layer's choice still holds.
	 */
	async backend(args) {
		const {paths, positionals} = idowConfigPaths(args);
		if (!paths || positionals.length > 0)
			return usage('backend needs --project-root <dir> and --main-root <dir>');
		console.log(
			chosenBackendName(resolveBackend(process.env, await idowConfig(paths))),
		);
		return 0;
	},

	/**
	 * An issue as the CLI of the tracker `--provider <name>` prints it, read in
	 * this directory with this environment.
	 */
	async 'tracker-issue'(args) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {provider: {type: 'string'}},
		});
		const [key] = positionals;
		const {provider} = values;
		if (
			(provider !== 'linear' && provider !== 'jira' && provider !== 'beads') ||
			!key ||
			positionals.length !== 1
		)
			return usage(
				'tracker-issue needs --provider linear, jira or beads and one issue key',
			);
		const read = issueRead[provider](key);
		const outcome = await runTiedProcess(read.command, read.args, {
			timeoutMs: IDOW_ISSUE_READ_TIMEOUT_MS,
		});
		if (!succeeded(outcome)) {
			console.error(commandFailedMessage(read.command, read.args, outcome));
			return 1;
		}

		console.log(outcome.stdout);
		return 0;
	},

	/** `pappardelle highlight` for the sous-chef key: `--repo <name> <key> [--focus]`. */
	async highlight(args) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {repo: {type: 'string'}, focus: {type: 'boolean'}},
		});
		const [issueKey] = positionals;
		if (!values.repo || !issueKey || positionals.length !== 1)
			return usage('highlight needs --repo <name> and one issue key');
		const {highlight} = await preparedDaos(values.repo);
		await highlight.request({
			issueKey,
			mode: values.focus === true ? 'focus' : 'select',
		});
		return 0;
	},

	/**
	 * Create or upgrade the database at a path, or the one the app opens,
	 * importing the JSON state beside the default one the first time. For
	 * install.sh and the hooks' tests.
	 */
	async migrate(args) {
		const {positionals} = parseArgs({args, allowPositionals: true});
		if (positionals.length > 1)
			return usage('migrate takes at most one database path');
		const dbPath = positionals[0] ?? settings.dbPath;
		const preparation = await prepareStateDb({settings, dbPath});
		if (preparation.kind === 'failed') {
			const {error} = preparation;
			// SQLite's errors leave out the path, and install.sh no longer knows it.
			throw new Error(
				`${dbPath}: ${error instanceof Error ? error.message : String(error)}`,
				{cause: error},
			);
		}

		return 0;
	},
};

const [name, ...args] = process.argv.slice(2);
const verb = name ? verbs[name] : undefined;
try {
	process.exitCode = verb
		? await cliExitCode(async () => verb(args))
		: usage(name ? `unknown verb ${name}` : 'missing verb');
} catch (error) {
	if (isParseArgsError(error)) {
		process.exitCode = usage(`${name}: ${error.message}`);
	} else {
		console.error(
			`pappardelle --internal-state ${name}: ${error instanceof Error ? error.message : String(error)}`,
		);
		// Not 1: idow reads `space get`'s 1 as "no such space" and carries on.
		process.exitCode = 3;
	}
}
