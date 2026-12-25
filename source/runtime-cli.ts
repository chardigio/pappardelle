// `--internal-runtime <verb>`: what bash and the agent hooks ask of the
// backend that runs a space's programs, so neither names a tmux session, an
// hc terminal or the env that leads to one.

// First, so nothing this process starts inherits the terminal's OSC 7577 token.
import './resume-token/register.ts';
import {homedir} from 'node:os';
import {parseArgs} from 'node:util';
import {companionLaunch, type LaunchContext} from './agent-launch.ts';
import {agentRuns} from './agent-state.ts';
import {chosenBackendName, type TerminalBackendName} from './backend.ts';
import {cliExitCode} from './cli-exit.ts';
import type {
	EnsureOutcome,
	SpaceRef,
	StartPolicy,
	TerminalRuntime,
} from './backend-port.ts';
import {createBackend, processBackendDeps, readSettings} from './backends.ts';
import {configPathsOf, DEFAULT_COMPANION_COMMAND} from './config.ts';
import {mainRootOf, readCheckout} from './space-target.ts';
import {
	fileConfigSource,
	openConfig,
	resolveBackend,
} from './config-repository.ts';
import {loadRepoEnvrc} from './envrc.ts';
import {isParseArgsError} from './parse-args-error.ts';
import {agentSessionEnv, sessionEnv} from './spawn-env.ts';
import {createStateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';

type Runtimes = {
	backend: TerminalBackendName;
	runtime(repo: string): Promise<TerminalRuntime>;
	/** The main checkout of the repo this process runs in, when it runs in one. */
	mainRoot: string | undefined;
	stateDb: string;
};
type Verb = (args: string[], runtimes: Runtimes) => Promise<number>;

function usage(message: string): number {
	console.error(`pappardelle --internal-runtime: ${message}`);
	return 2;
}

/** 1 for a program that did not start, 3 for a runtime that could not be asked. */
function exitStatus(outcomes: readonly EnsureOutcome[]): number {
	if (outcomes.some(outcome => outcome.kind === 'unavailable')) return 3;
	return outcomes.some(outcome => outcome.kind === 'failed') ? 1 : 0;
}

/** `K=V` as given to `--env`, split at its first `=`. */
function envEntry(entry: string): [string, string] | null {
	const index = entry.indexOf('=');
	return index > 0 ? [entry.slice(0, index), entry.slice(index + 1)] : null;
}

const verbs: Record<string, Verb> = {
	/** Exit 0 when the space's agent runs, 1 when none does, 3 when the runtime can't tell. */
	async 'agent-live'(args, {runtime}) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {repo: {type: 'string'}},
		});
		const [key] = positionals;
		const {repo} = values;
		if (!repo || !key || positionals.length !== 1)
			return usage('agent-live needs --repo <name> and one space key');
		const spaceRuntime = await runtime(repo);
		const lookup = await spaceRuntime.agentFacts({repo, key});
		switch (lookup.kind) {
			case 'agent': {
				return agentRuns(lookup.facts) ? 0 : 1;
			}

			case 'no-session': {
				return 1;
			}

			case 'unavailable': {
				console.error(lookup.reason);
				return 3;
			}
		}
	},

	/**
	 * The pid of the first process in the space's agent terminal, for a hook
	 * that has to find the agent without running in its terminal (Codex runs
	 * hooks in its shared daemon). Exit 1 when no agent runs or the runtime
	 * can't tell its pid, 3 when the runtime can't be asked.
	 */
	async 'agent-pid'(args, {runtime}) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {repo: {type: 'string'}},
		});
		const [key] = positionals;
		const {repo} = values;
		if (!repo || !key || positionals.length !== 1)
			return usage('agent-pid needs --repo <name> and one space key');
		const spaceRuntime = await runtime(repo);
		const lookup = await spaceRuntime.agentFacts({repo, key});
		switch (lookup.kind) {
			case 'agent': {
				const {exited, pid} = lookup.facts;
				if (exited || pid === null) return 1;
				console.log(pid);
				return 0;
			}

			case 'no-session': {
				return 1;
			}

			case 'unavailable': {
				console.error(lookup.reason);
				return 3;
			}
		}
	},

	/** The space and role of the program this process runs in, as JSON. */
	async 'current-space'(args, {runtime}) {
		const {values} = parseArgs({
			args,
			options: {repo: {type: 'string'}, json: {type: 'boolean'}},
		});
		const {repo} = values;
		if (!repo || !values.json)
			return usage('current-space needs --repo <name> and --json');
		const spaceRuntime = await runtime(repo);
		const current = await spaceRuntime.currentSpace(repo);
		if (current.kind === 'unavailable') {
			console.error(current.reason);
			return 3;
		}

		console.log(JSON.stringify(current));
		return 0;
	},

	/**
	 * Start a space's agent and companion unless they run, and an agent back
	 * at its shell again: what start-agent-session.sh does with tmux. The
	 * command after `--` is the agent's launch, already built by the script;
	 * `--no-agent` leaves shells.
	 * `--env K=V` is the agent profile's env, given once per variable.
	 */
	async 'start-space'(args, {backend, runtime, mainRoot, stateDb}) {
		const {values, positionals} = parseArgs({
			args,
			allowPositionals: true,
			options: {
				repo: {type: 'string'},
				key: {type: 'string'},
				worktree: {type: 'string'},
				'no-agent': {type: 'boolean'},
				'companion-command': {type: 'string'},
				env: {type: 'string', multiple: true},
			},
		});
		const {repo, key, worktree} = values;
		const noAgent = values['no-agent'] === true;
		const [command] = positionals;
		if (
			!repo ||
			!key ||
			!worktree ||
			positionals.length !== (noAgent ? 0 : 1) ||
			(!noAgent && !command)
		)
			return usage(
				'start-space needs --repo <name>, --key <key>, --worktree <path>, and -- <command> or --no-agent',
			);
		const profileEnv: Record<string, string> = {};
		for (const entry of values.env ?? []) {
			const parsed = envEntry(entry);
			if (!parsed) return usage(`start-space: --env ${entry} is not K=V`);
			profileEnv[parsed[0]] = parsed[1];
		}

		const space: SpaceRef = {repo, key};
		const context: LaunchContext = {
			backend,
			mainRepoRoot: () => mainRoot,
			worktreePath: async () => worktree,
			stateDb,
		};
		const agent: StartPolicy = {
			kind: 'start',
			relaunch: true,
			prepare: async () => ({
				kind: 'prepared',
				launch: {
					command: command ?? '',
					reportExit: true,
					cwd: worktree,
					env: {
						...sessionEnv(key, repo, context.mainRepoRoot(), backend),
						...agentSessionEnv(profileEnv, {
							stateDb,
							userHome: homedir(),
						}),
					},
				},
			}),
		};
		const companion: StartPolicy = {
			kind: 'start',
			prepare: async () => ({
				kind: 'prepared',
				launch: companionLaunch(
					space,
					worktree,
					noAgent
						? ''
						: (values['companion-command'] ?? DEFAULT_COMPANION_COMMAND),
					context,
				),
			}),
		};

		// The agent first, as tmux does: a companion failure must not cost it.
		const spaceRuntime = await runtime(repo);
		const agentOutcome = await spaceRuntime.ensureAgent(space, agent);
		const companionOutcome = await spaceRuntime.ensureCompanion(
			space,
			companion,
		);
		for (const outcome of [agentOutcome, companionOutcome]) {
			if (outcome.kind === 'failed' || outcome.kind === 'unavailable')
				console.error(outcome.reason);
		}

		console.log(
			`agent ${agentOutcome.kind}, companion ${companionOutcome.kind}`,
		);
		return exitStatus([agentOutcome, companionOutcome]);
	},
};

async function run(name: string, verb: Verb, args: string[]): Promise<number> {
	const here = readCheckout(process.env);
	await loadRepoEnvrc(here);
	const config = await openConfig(
		fileConfigSource({paths: configPathsOf(here)}),
	);
	const mainRoot = here.kind === 'not-in-a-repo' ? undefined : mainRootOf(here);
	const backend = chosenBackendName(
		resolveBackend(process.env, config.current()),
	);
	const settings = await readSettings(process.env);
	return verb(args, {
		backend,
		mainRoot,
		stateDb: settings.state.dbPath,
		async runtime(repo) {
			await prepareStateDb({settings: settings.state});
			return createBackend(
				backend,
				await processBackendDeps(
					createStateDaos({settings: settings.state, repo}),
					{
						settings,
						config,
						checkout: {repoName: repo, mainRoot},
					},
				),
			).runtime;
		},
	}).catch((error: unknown) => {
		if (isParseArgsError(error)) return usage(`${name}: ${error.message}`);
		console.error(
			`pappardelle --internal-runtime ${name}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 3;
	});
}

const [name, ...args] = process.argv.slice(2);
const verb = name ? verbs[name] : undefined;
process.exitCode =
	name && verb
		? await cliExitCode(async () => run(name, verb, args))
		: usage(name ? `unknown verb ${name}` : 'missing verb');
