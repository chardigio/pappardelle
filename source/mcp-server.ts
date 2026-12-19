// `pappardelle mcp`: agents start this for every session on the machine, so it
// stays small and serves nothing unless the repo sets workspace_aware_agents.
// Tools run the CLI as a subprocess instead of calling its handlers: those exit
// the process and write to stdout, which here is the MCP protocol channel.

import path from 'node:path';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {
	getMainRepoRoot,
	getRepoName,
	getSpaceAgentProfile,
	readConfig,
	SOUS_CHEF_FILE,
	SOUS_CHEF_NAME,
	mainSessionName,
	sousChefLaunch,
	workspaceAwareAgents,
	type ConfigLoad,
	type PappardelleConfig,
} from './config.ts';
import {inlineConfigErrors} from './config-errors.ts';
import {createLogger} from './logger.ts';

const log = createLogger('mcp');
import {companionRules, messagingRules} from './companion-rules.ts';
import {findPartnerAgent} from './partner-agents.ts';
import {MCP_TOOLS, type CliCall} from './mcp-tools.ts';
import {bunIsolationArgs, isStandalone} from './runtime.ts';
import {callerSpace, readCheckout, type CallerSpace} from './space-target.ts';
import type {SpaceStateDao} from './space-state.ts';
import {createStateDaos} from './state-daos.ts';
import {prepareStateDb} from './state-prepare.ts';
import {
	commandFailedMessage,
	processFailure,
	runProcess,
	startProcess,
	textChunks,
	writeStdin,
} from './subprocess.ts';
import {LineReader} from './line-socket.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {callerFromEnv} from './supervise-log.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import {decodeCursor} from './space-watch.ts';
import {
	DEFAULT_REPO_STATE_ROOT,
	sousChefWakeLockPath,
	tryPidLock,
	type HolderRuns,
} from './tui-marker.ts';

export type CliResult = {code: number | null; stdout: string; stderr: string};
export type RunCli = (call: CliCall, signal: AbortSignal) => Promise<CliResult>;

// Claude Code's SendMessage reaches only Claude sessions, and space_message
// reaches every space; agents on other harnesses get messaging-rules.txt.
const claudeMessaging = (mainSession: string | undefined) =>
	`\`@KEY\` names a space's agent (\`@main\`: the main checkout). Other agents message you as \`[from @<key>]\`: answer with \`space_message\` to that key when there is something to say, never only to acknowledge. Message them too: SendMessage with the key as \`to\` for a Claude space (${mainSession ? `\`${mainSession}\` for \`@main\`; ` : ''}ListAgents lists them), \`space_message\` with the key otherwise.`;

const sendMessageSousChef = (mainSession: string) =>
	`Keep the sous-chef (\`@${SOUS_CHEF_NAME}\`) updated with SendMessage to \`${mainSession}\` when you are blocked, finish, open a PR or change plan.`;

const SPACE_MESSAGE_SOUS_CHEF = `Keep the sous-chef (\`@${SOUS_CHEF_NAME}\`) updated with \`space_message\` to \`${SOUS_CHEF_NAME}\` when you are blocked, finish, open a PR or change plan.`;

/** Which harness the calling agent runs, which decides how it messages. */
export type CallerHarness = 'claude' | 'other';

const sousChefRoutine = (wakes: boolean, claude: boolean) =>
	"Sous-chef mode is on: this session coordinates the repo's spaces. Keep the other agents moving: `spaces_list` for the board, `space_watch` with `until: [blocked, idle]` in a loop to catch every space waiting on a person or stopped, `space_state` and `space_question_tabs` to read what it asks, and `space_answer` to answer. Bring each question and each plan-approval prompt (`permission.kind === 'plan_approval'`) to the user, calling `space_relay` with the spaces right before you ask, and answer it with `space_answer` only on their word. Approve every other permission prompt with `space_answer` without asking: it holds what leaves the space for the user, so call out each hold, list them with `space_holds` when the user asks, and approve one with `space_hold_resolve` only on their word. Nudge an idle agent that stopped with work it can carry on alone, such as waiting on CI or a background task after a restart." +
	(wakes
		? ` Between turns run nothing in the background: Pappardelle wakes you with a \`${FROM_PAPPARDELLE}\` note when a space blocks, goes idle or closes.`
		: claude
			? ' When a turn ends without AskUserQuestion, keep a `pappardelle watch` running in the background so changes wake you.'
			: ' Nothing wakes you between turns: start each turn by calling `space_watch` with the cursor from your last one and a `timeout_seconds` of 1.') +
	' Never do task-level work yourself: investigate and plan with the user, then file a new issue and open a space for the task with `space_open`. Small upkeep, such as a configuration change or fixing CI, can be done here. Name every issue by its number and a short title, the same words each time, never the number alone. `spaces_list` also lists the partner agents, permanent agents beside you with no issue: reach them by name, relay their prompts, but never open, close or nudge them, since idle is where they wait for work. The /sous-chef skill has the full kitchen routine.';

/** A partner agent's own instructions, in place of a space's. */
function partnerInstructions(
	partner: {name: string; description?: string},
	repoName: string | undefined,
	messaging: string,
): string {
	const role = partner.description ? `: ${partner.description}` : '';
	return `You are ${partner.name}, a partner agent in Pappardelle${repoName ? ` (repo ${repoName})` : ''}${role}. You are permanent, with no worktree, issue or PR. For task-level work, call \`space_open\` with a description: that agent does it.

${messaging}

${companionRules()}`;
}

export function workspaceInstructions(
	space: string | undefined,
	repoName: string | undefined,
	options: {
		sousChef?: boolean;
		/** Main runs Claude Code, which SendMessage reaches. */
		mainTakesSendMessage?: boolean;
		/** Pappardelle sends this session a note when a space needs it. */
		wakesSousChef?: boolean;
		/** The SOUS-CHEF.md to point the coordinator at, when there is one. */
		sousChefFile?: string;
		caller?: CallerHarness;
		/** Set when `space` is a partner agent's name, from agents: in the config. */
		partner?: {name: string; description?: string};
	} = {},
): string {
	const claude = (options.caller ?? 'claude') === 'claude';
	const mainSession =
		repoName !== undefined && options.mainTakesSendMessage
			? mainSessionName(repoName, options.sousChef === true)
			: undefined;
	// In sous-chef mode the sous-chef sentence names main's session instead.
	const messaging = claude
		? claudeMessaging(space && !options.sousChef ? mainSession : undefined)
		: messagingRules();
	const toSousChef = options.sousChef
		? `${messaging} ${claude && mainSession ? sendMessageSousChef(mainSession) : SPACE_MESSAGE_SOUS_CHEF}`
		: messaging;
	if (space && options.partner)
		return partnerInstructions(options.partner, repoName, toSousChef);

	if (!space) {
		return [
			"This repo uses Pappardelle, which gives each issue a git worktree, an agent session and a companion pane. This session isn't in a space, so pass `space` to the companion tools. Use this server's tools rather than tmux. The pappardelle-agent skill covers updating and restarting Pappardelle.",
			...(options.sousChef
				? [sousChefRoutine(options.wakesSousChef ?? false, claude)]
				: []),
			...(options.sousChef && options.sousChefFile
				? [
						`The user's own instructions for the sous-chef are in ${options.sousChefFile}. Read it before anything else, and follow it where it differs from this routine.`,
					]
				: []),
			messaging,
		].join('\n\n');
	}

	return `You are in Pappardelle space ${space}${repoName ? ` (repo ${repoName})` : ''}. Pappardelle gives each issue a git worktree, an agent session and a companion pane next to it, and the user watches both. Use this server's tools rather than tmux; they target your own space unless you pass \`space\`. The pappardelle-agent skill covers updating and restarting Pappardelle.

${toSousChef}

${companionRules()}`;
}

export type WorkspaceAwareness =
	| {kind: 'on'}
	| {kind: 'off'}
	| {kind: 'invalid-config'; errors: string[]};

function invalidConfigInstructions(errors: string[]): string {
	return `Pappardelle's workspace tools are off because .pappardelle.yml is invalid: ${inlineConfigErrors(errors)}. Tell the user; once it's fixed, restart this session.`;
}

export function createMcpServer(options: {
	awareness: WorkspaceAwareness;
	space?: string;
	sender?: string;
	repoName?: string;
	sousChef?: boolean;
	mainTakesSendMessage?: boolean;
	wakesSousChef?: boolean;
	sousChefFile?: string;
	caller?: CallerHarness;
	partner?: {name: string; description?: string};
	runCli: RunCli;
	/** Each `space_watch` result this session got, as the CLI printed it. */
	onWatchResult?: (stdout: string) => void;
}): McpServer {
	const {
		awareness,
		space,
		repoName,
		sousChef,
		mainTakesSendMessage,
		wakesSousChef,
		sousChefFile,
		caller,
		partner,
		runCli,
		onWatchResult,
	} = options;
	const sender = options.sender ?? space;
	let instructions: string | undefined;
	switch (awareness.kind) {
		case 'on': {
			instructions = workspaceInstructions(space, repoName, {
				sousChef,
				mainTakesSendMessage,
				wakesSousChef,
				sousChefFile,
				caller,
				partner,
			});
			break;
		}

		case 'off': {
			break;
		}

		case 'invalid-config': {
			instructions = invalidConfigInstructions(awareness.errors);
			break;
		}
	}

	const server = new McpServer(
		{name: 'pappardelle', version: '1.0.0'},
		instructions === undefined ? {} : {instructions},
	);
	if (awareness.kind !== 'on') return server;

	for (const tool of MCP_TOOLS) {
		server.registerTool(
			tool.name,
			{
				description: tool.description,
				inputSchema: tool.inputSchema,
				annotations: {
					readOnlyHint: tool.readOnly,
					destructiveHint: tool.destructive,
				},
			},
			async (input: Record<string, unknown>, extra) => {
				const call = tool.toCli(input, {sender});
				const {code, stdout, stderr} = await runCli(call, extra.signal);
				if (tool.name === 'space_watch' && code === 0) onWatchResult?.(stdout);
				// Separate blocks, so a warning on stderr can't corrupt JSON on stdout.
				const output = [stdout, stderr]
					.map(text => text.trim())
					.filter(Boolean);
				const blocks = (texts: string[]) =>
					texts.map(text => ({type: 'text' as const, text}));
				if (code === 0) {
					return {
						content: blocks(
							output.length > 0
								? output
								: [tool.readOnly ? '(no output)' : 'Done'],
						),
					};
				}

				return {
					isError: true,
					content: blocks([...output, `exit ${code}`]),
				};
			},
		);
	}

	return server;
}

/**
 * Runs the same build as this server, with the space this server worked out.
 * The compiled executable runs its CLI itself; a source run names its entry
 * file, which sits beside this module.
 */
const cliArgv = (args: readonly string[]) =>
	isStandalone
		? [...args]
		: [...bunIsolationArgs, path.join(import.meta.dirname, 'cli.tsx'), ...args];

const spawnCli =
	(space: string | undefined): RunCli =>
	async ({args, stdin, cwd}, signal) => {
		const cliArgs = cliArgv(args);
		const result = await runProcess(process.execPath, cliArgs, {
			signal,
			cwd,
			env: space ? {...process.env, PAPPARDELLE_SPACE: space} : process.env,
			input: stdin ?? '',
		});
		switch (result.kind) {
			case 'exited': {
				return {
					code: result.code,
					stdout: result.stdout,
					stderr: result.stderr,
				};
			}

			case 'not-found':
			case 'spawn-failed': {
				return {
					code: null,
					stdout: '',
					stderr: commandFailedMessage(process.execPath, cliArgs, result),
				};
			}

			case 'signaled':
			case 'timed-out':
			case 'output-too-large': {
				return {code: null, stdout: result.stdout, stderr: result.stderr};
			}
		}
	};

/**
 * Every Claude started in the main pane's environment passes the checks for
 * the sous-chef: a `claude` in main's companion, or one the sous-chef starts.
 * The first, the sous-chef itself, wakes it; the rest keep the background
 * watch, which still works.
 */
export async function claimSousChefWake(
	repoStateRoot: string,
	repo: string,
	runs?: HolderRuns,
): Promise<{release: () => Promise<void>} | null> {
	const lock = await tryPidLock(
		sousChefWakeLockPath(repoStateRoot, repo),
		runs,
	);
	if (lock.held) return lock;
	if (lock.error)
		log.warn(
			`Sous-chef wake-ups are off: ${lock.error}; the sous-chef keeps a background watch`,
		);
	return null;
}

const WAKE_RESPAWN_MS = 5000;
const WAKE_RESPAWN_MAX_MS = 60_000;

type WakeChild = Bun.Subprocess<'pipe', 'pipe', 'ignore'>;

/**
 * Runs `watch --sous-chef` for as long as this server, starting it again
 * when it ends: the sous-chef was told Pappardelle wakes it, so nothing else
 * would notice. Its stdin carries the sous-chef's `space_watch` results, and
 * closes with this process; each line it prints is its baseline, which the
 * next one takes up from so news it held isn't lost. A result a child
 * refuses is not sent again: that child is exiting.
 */
function startSousChefWake(lock: {release: () => Promise<void>}): {
	seen: (stdout: string) => void;
	stop: () => Promise<void>;
} {
	let child: WakeChild | null = null;
	let stopped = false;
	let backoff = WAKE_RESPAWN_MS;
	let baseline: string | null = null;
	// Results while no child runs, for the next one.
	let waiting: string[] = [];
	const follow = async (output: ReadableStream<Uint8Array>) => {
		const reader = new LineReader();
		try {
			for await (const chunk of textChunks(output)) {
				for (const line of reader.feed(chunk)) {
					// Only a cursor may go to --since: anything else would fail
					// every restart.
					if (decodeCursor(line.trim())) baseline = line.trim();
				}
			}
		} catch {
			// A read that fails as the child dies ends like a close: its exit
			// still schedules the restart.
		}
	};

	const startAgain = (started: number, why: string) => {
		if (stopped) return;
		const wait =
			Date.now() - started > WAKE_RESPAWN_MAX_MS ? WAKE_RESPAWN_MS : backoff;
		backoff = Math.min(wait * 2, WAKE_RESPAWN_MAX_MS);
		log.warn(
			`Sous-chef wake-ups ${why}; starting them again in ${wait / 1000}s`,
		);
		setTimeout(() => {
			if (!stopped) start();
		}, wait).unref();
	};

	const start = () => {
		const started = Date.now();
		const launched = startProcess(
			process.execPath,
			cliArgv([
				'watch',
				'--sous-chef',
				...(baseline ? ['--since', baseline] : []),
			]),
			{stdin: 'pipe', stdout: 'pipe'},
		);
		if (launched.kind !== 'started') {
			startAgain(started, `could not start: ${processFailure(launched)}`);
			return;
		}

		const next = launched.process;
		child = next;
		for (const line of waiting) void writeStdin(next.stdin, line);
		waiting = [];
		// Results that come once it has exited wait for the next one.
		void next.exited.then(() => {
			child = null;
		});
		void Promise.all([next.exited, follow(next.stdout)]).then(() => {
			startAgain(started, `exited (${next.signalCode ?? next.exitCode})`);
		});
	};

	start();
	return {
		seen(stdout) {
			const line = stdout.trim();
			if (!line) return;
			if (child) void writeStdin(child.stdin, `${line}\n`);
			else waiting.push(`${line}\n`);
		},
		async stop() {
			stopped = true;
			child?.kill();
			await lock.release();
		},
	};
}

async function findSousChefFile(): Promise<string | undefined> {
	try {
		const file = path.join(getMainRepoRoot(), SOUS_CHEF_FILE);
		return (await Bun.file(file).exists()) ? file : undefined;
	} catch {
		return undefined;
	}
}

function workspaceAwareness(load: ConfigLoad): WorkspaceAwareness {
	switch (load.kind) {
		case 'valid': {
			return workspaceAwareAgents(load.config) ? {kind: 'on'} : {kind: 'off'};
		}

		case 'missing': {
			return {kind: 'off'};
		}

		case 'invalid': {
			return {kind: 'invalid-config', errors: load.errors};
		}
	}
}

/** A session in no space, or with no config, runs the built-in Claude profile. */
export function callerHarness(options: {
	caller: CallerSpace;
	config: PappardelleConfig | null;
	spaceState: Pick<SpaceStateDao, 'read'> | null;
}): CallerHarness {
	const {caller, config, spaceState} = options;
	if (caller.kind === 'none' || !config) return 'claude';
	return getSpaceAgentProfile(config, caller.key, spaceState?.read(caller.key))
		.isClaude
		? 'claude'
		: 'other';
}

/** Resolves when the client closes the connection. */
export async function runMcpServer(): Promise<void> {
	await prepareStateDb();
	const checkout = readCheckout({
		repoName: getRepoName,
		mainRoot: getMainRepoRoot,
	});
	const daos =
		checkout.kind === 'checkout'
			? createStateDaos({repo: checkout.checkout.repoName})
			: null;
	const caller = await callerSpace({
		env: process.env,
		cwd: process.cwd(),
		checkout,
		identities: repo =>
			checkout.kind === 'checkout' &&
			repo === checkout.checkout.repoName &&
			daos
				? daos.spaceIdentities
				: createStateDaos({repo}).spaceIdentities,
	});
	// The main checkout's session gets the instructions for a session in no
	// space, which are where the sous-chef's routine is given.
	const space =
		caller.kind === 'none' || caller.key === MAIN_WORKTREE_KEY
			? undefined
			: caller.key;
	const repoName =
		checkout.kind === 'checkout' ? checkout.checkout.repoName : undefined;
	const load = await readConfig();
	const config = load.kind === 'valid' ? load.config : null;
	const awareness = workspaceAwareness(load);
	if (awareness.kind === 'invalid-config')
		log.error(invalidConfigInstructions(awareness.errors));
	const sousChef =
		awareness.kind === 'on' && sousChefLaunch(config) !== undefined;
	const sender = caller.kind === 'none' ? undefined : caller.key;
	const harness = callerHarness({
		caller,
		config,
		spaceState: daos?.spaceState ?? null,
	});
	const partner = space ? findPartnerAgent(config, space) : undefined;
	const closed = new Promise(resolve => {
		process.stdin.once('close', resolve);
	});
	const mainTakesSendMessage =
		config !== null &&
		getSpaceAgentProfile(
			config,
			MAIN_WORKTREE_KEY,
			daos?.spaceState.read(MAIN_WORKTREE_KEY),
		).isClaude;
	// Only the agent in Pappardelle's main pane, the sous-chef itself; a
	// session started by hand in the main checkout lacks its environment.
	const wakeLock =
		sousChef &&
		repoName !== undefined &&
		caller.kind !== 'none' &&
		caller.key === MAIN_WORKTREE_KEY &&
		callerFromEnv(process.env) === MAIN_WORKTREE_KEY
			? await claimSousChefWake(DEFAULT_REPO_STATE_ROOT, repoName)
			: null;
	const wake = wakeLock ? startSousChefWake(wakeLock) : null;
	const server = createMcpServer({
		awareness,
		space,
		sender,
		repoName,
		sousChef,
		mainTakesSendMessage,
		wakesSousChef: wake !== null,
		sousChefFile: sousChef && !space ? await findSousChefFile() : undefined,
		caller: harness,
		// A partner agent's space key is its name. An attached one (a bot that
		// runs outside Pappardelle) exports PAPPARDELLE_SPACE itself.
		partner: partner && {
			name: partner.name,
			...(partner.description ? {description: partner.description} : {}),
		},
		runCli: spawnCli(space),
		onWatchResult: wake?.seen,
	});
	await server.connect(new StdioServerTransport());
	await closed;
	// The transport doesn't close with stdin; closing it aborts the calls still
	// running, which kills their CLI children.
	await server.close();
	await wake?.stop();
}
