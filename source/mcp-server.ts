// `pappardelle mcp`: agents start this for every session on the machine, so it
// stays small and serves nothing unless the repo sets workspace_aware_agents.
// Tools run the CLI as a subprocess instead of calling its handlers: those exit
// the process and write to stdout, which here is the MCP protocol channel.

import path from 'node:path';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {
	getSpaceAgentProfile,
	SOUS_CHEF_FILE,
	mainSessionName,
	sousChefLaunch,
	workspaceAwareAgents,
	type ConfigLoad,
	type PappardelleConfig,
} from './config.ts';
import {inlineConfigErrors} from './config-errors.ts';
import type {ConfigRepository} from './config-repository.ts';
import {createLogger} from './logger.ts';

const log = createLogger('mcp');
import {
	companionRules,
	stationChefRules,
	messagingRules,
	reportToRules,
	sousChefContact,
} from './companion-rules.ts';
import {findPartnerAgent} from './partner-agents.ts';
import {MCP_TOOLS, watchCall, type CliCall} from './mcp-tools.ts';
import {bunIsolationArgs, isStandalone} from './runtime.ts';
import {sameFile} from './same-file.ts';
import {
	callerSpace,
	mainRootOf,
	repoNameOf,
	type CallerSpace,
	type CheckoutLookup,
} from './space-target.ts';
import {readStations} from './space-parents-sqlite.ts';
import {spaceRole, type SpaceRole} from './space-role.ts';
import type {SpaceStateDao} from './space-state.ts';
import {createStateDaos, type StateDaos} from './state-daos.ts';
import {onStateDbChange} from './state-db-watch.ts';
import {childrenOf, parentOf} from './station.ts';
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
import {restartBackoff} from './restart-backoff.ts';
import {decodeCursor} from './space-watch.ts';
import {
	DEFAULT_REPO_STATE_ROOT,
	tryPidLock,
	type HolderRuns,
	wakeLockPath,
} from './tui-marker.ts';

export type CliResult = {code: number | null; stdout: string; stderr: string};
export type RunCli = (call: CliCall, signal: AbortSignal) => Promise<CliResult>;

// Claude Code's SendMessage reaches only Claude sessions, and space_message
// reaches every space; agents on other harnesses get messaging-rules.txt.
const claudeMessaging = (mainSession: string | undefined) =>
	`\`@KEY\` names a space's agent (\`@main\`: the main checkout). Other agents message you as \`[from @<key>]\`: answer with \`space_message\` to that key when there is something to say, never only to acknowledge. Message them too: SendMessage with the key as \`to\` for a Claude space (${mainSession ? `\`${mainSession}\` for \`@main\`; ` : ''}ListAgents lists them), \`space_message\` with the key otherwise.`;

/** Which harness the calling agent runs, which decides how it messages. */
export type CallerHarness = 'claude' | 'other';

const sousChefRoutine = (wakes: boolean, claude: boolean) =>
	"Sous-chef mode is on: this session coordinates the repo's spaces. Keep the other agents moving: `spaces_list` for the board, `space_watch` with `until: [blocked, idle]` in a loop to catch every space waiting on a person or stopped, `space_state` and `space_question_tabs` to read what it asks, and `space_answer` to answer. Bring each question and each plan-approval prompt (`permission.kind === 'plan_approval'`) to the user, calling `space_relay` with the spaces right before you ask, and answer it with `space_answer` only on their word. Approve every other permission prompt with `space_answer` without asking: it holds what leaves the space for the user, so call out each hold, list them with `space_holds` when the user asks, and approve one with `space_hold_resolve` only on their word. Nudge an idle agent that stopped with work it can carry on alone, such as waiting on CI or a background task after a restart. A child space is its parent's to answer: deal with it only through its parent." +
	(wakes
		? ` Between turns run nothing in the background: Pappardelle wakes you with a \`${FROM_PAPPARDELLE}\` note when a space blocks, goes idle or closes. Pass what a note says of a space it marks \`(child of KEY)\` on to KEY with \`space_message\` instead of answering it.`
		: claude
			? ' When a turn ends without AskUserQuestion, keep a `pappardelle watch` running in the background so changes wake you.'
			: ' Nothing wakes you between turns: start each turn by calling `space_watch` with the cursor from your last one and a `timeout_seconds` of 1.') +
	' Never do task-level work yourself: investigate and plan with the user, then file a new issue and open a space for the task with `space_open`. Small upkeep, such as a configuration change or fixing CI, can be done here. Name every issue by its number and a short title, the same words each time, never the number alone. `spaces_list` also lists the partner agents, permanent agents beside you with no issue: reach them by name, relay their prompts, but never open, close or nudge them, since idle is where they wait for work. The /sous-chef skill has the full kitchen routine.';

/**
 * A partner agent's own instructions, in place of a space's. They sit just
 * under the length Claude Code truncates at, so the open's own output says
 * what a child space asks of its parent.
 */
function partnerInstructions(
	partner: {name: string; description?: string},
	repoName: string | undefined,
	messaging: string,
): string {
	const role = partner.description ? `: ${partner.description}` : '';
	return `You are ${partner.name}, a partner agent in Pappardelle${repoName ? ` (repo ${repoName})` : ''}${role}. You are permanent, with no worktree, issue or PR. For task work, call \`space_open\` with a description: that agent does it. With your name as \`parent\` it is your child space: see /station-chef.

${messaging}

${companionRules()}`;
}

// One short sentence either way, for every harness: a space's instructions sit
// just under the length Claude Code truncates at, and the /station-chef skill has
// the rest of the routine, running nothing in the background when Pappardelle
// wakes it.
const stationChefTurns = (wakes: boolean) =>
	wakes
		? 'Pappardelle wakes you for a child.'
		: 'Start each turn with `space_watch`.';

// The full report-to sentence does not fit under that length once a line
// cook's own sentences are in.
const stationChefReport = (target: string, channel: string) =>
	`Update \`${target}\` with ${channel}.`;

export type InstructionOptions = {
	sousChef?: boolean;
	/** What the calling space is; absent for a session in no space. */
	role?: SpaceRole;
	/** The space a child reports to. */
	parent?: string;
	/** Main runs Claude Code, which SendMessage reaches. */
	mainTakesSendMessage?: boolean;
	/** Pappardelle sends this session a note when a space it supervises needs it. */
	wakes?: boolean;
	/** The SOUS-CHEF.md to point the coordinator at, when there is one. */
	sousChefFile?: string;
	caller?: CallerHarness;
	/** Set when the space is a partner agent's name, from agents: in the config. */
	partner?: {name: string; description?: string};
};

/**
 * What a space is told about the space it answers to: a child reports to its
 * parent and never hears of the sous-chef, a station chef is given its routine,
 * and it and any other space report to the sous-chef while there is one.
 */
function stationRules(
	options: InstructionOptions,
	claude: boolean,
	mainSession: string | undefined,
): string | undefined {
	// SendMessage reaches the sous-chef under main's session name.
	const sousChef = sousChefContact(claude, mainSession);
	if (options.role === 'station-chef')
		return [
			stationChefRules(),
			...(options.sousChef
				? [stationChefReport(sousChef.target, sousChef.channel)]
				: []),
			stationChefTurns(options.wakes ?? false),
		].join(' ');
	// A child's sentence names its parent's key, which may be long; the
	// messaging rules already say how to reach it.
	if (options.role === 'child' && options.parent !== undefined)
		return reportToRules(options.parent, null);
	return options.sousChef
		? reportToRules(sousChef.target, sousChef.channel)
		: undefined;
}

export function workspaceInstructions(
	space: string | undefined,
	repoName: string | undefined,
	options: InstructionOptions = {},
): string {
	const claude = (options.caller ?? 'claude') === 'claude';
	const mainSession =
		repoName !== undefined && options.mainTakesSendMessage
			? mainSessionName(repoName, options.sousChef === true)
			: undefined;
	// In sous-chef mode the station rules name main's session instead, to the
	// spaces that report to it.
	const messaging = claude
		? claudeMessaging(space && !options.sousChef ? mainSession : undefined)
		: messagingRules();
	const rules = [messaging, stationRules(options, claude, mainSession)]
		.filter(Boolean)
		.join(' ');
	if (space && options.partner)
		return partnerInstructions(options.partner, repoName, rules);

	if (!space) {
		return [
			"This repo uses Pappardelle, which gives each issue a git worktree, an agent session and a companion pane. This session isn't in a space, so pass `space` to the companion tools. Use this server's tools rather than tmux. The pappardelle-agent skill covers updating and restarting Pappardelle.",
			...(options.role === 'sous-chef'
				? [sousChefRoutine(options.wakes ?? false, claude)]
				: []),
			...(options.role === 'sous-chef' && options.sousChefFile
				? [
						`The user's own instructions for the sous-chef are in ${options.sousChefFile}. Read it before anything else, and follow it where it differs from this routine.`,
					]
				: []),
			messaging,
		].join('\n\n');
	}

	return `You are in Pappardelle space ${space}${repoName ? ` (repo ${repoName})` : ''}. Pappardelle gives each issue a git worktree, an agent session and a companion pane next to it, and the user watches both. Use this server's tools rather than tmux; they target your own space unless you pass \`space\`. The pappardelle-agent skill covers updating and restarting Pappardelle.

${rules}

${companionRules()}`;
}

export type WorkspaceAwareness =
	| {kind: 'on'}
	| {kind: 'off'}
	| {kind: 'invalid-config'; errors: string[]};

function invalidConfigInstructions(errors: string[]): string {
	return `Pappardelle's workspace tools are off because .pappardelle.yml is invalid: ${inlineConfigErrors(errors)}. config_check shows what is wrong. Tell the user; once it's fixed, restart this session.`;
}

export function createMcpServer(
	options: InstructionOptions & {
		awareness: WorkspaceAwareness;
		space?: string;
		sender?: string;
		repoName?: string;
		runCli: RunCli;
		/**
		 * Each `space_watch` result this session got, as the CLI printed it, and
		 * one for each space it closed.
		 */
		onWatchResult?: (stdout: string) => void;
	},
): McpServer {
	const {awareness, space, repoName, runCli, onWatchResult} = options;
	const sender = options.sender ?? space;
	let instructions: string | undefined;
	switch (awareness.kind) {
		case 'on': {
			instructions = workspaceInstructions(space, repoName, options);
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
	// An invalid config still gets the one tool that says what is wrong with it.
	const offered = MCP_TOOLS.filter(tool =>
		awareness.kind === 'on'
			? tool.audience === undefined || options.role === tool.audience
			: awareness.kind === 'invalid-config' && tool.name === 'config_check',
	);
	for (const tool of offered) {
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
				// Its own close is no news to the closer: a watch of the closed space
				// tells its wake-ups it has seen it.
				if (tool.name === 'space_close' && code === 0 && onWatchResult) {
					const watched = await runCli(
						watchCall({keys: [String(input['key'])], timeout: 1}),
						extra.signal,
					);
					if (watched.code === 0) onWatchResult(watched.stdout);
				}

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
 * Every Claude started in a supervisor's pane environment passes the checks
 * for the supervisor: a `claude` in its companion, or one it starts. The
 * first, the supervisor itself, wakes it; the rest keep the background
 * watch, which still works.
 */
export async function claimWake(
	repoStateRoot: string,
	repo: string,
	supervisor: string,
	runs?: HolderRuns,
): Promise<{release: () => Promise<void>} | null> {
	const lock = await tryPidLock(
		wakeLockPath(repoStateRoot, repo, supervisor),
		runs,
	);
	if (lock.held) return lock;
	if (lock.error) log.warn(`Wake-ups for ${supervisor} are off: ${lock.error}`);
	return null;
}

/** A supervisor's wake loop: `seen` takes each of its `space_watch` results. */
export type WakeLoop = {
	seen: (stdout: string) => void;
	stop: () => Promise<void>;
};

const WAKE_RESPAWN_MS = 5000;
const WAKE_RESPAWN_MAX_MS = 60_000;

type WakeChild = Bun.Subprocess<'pipe', 'pipe', 'ignore'>;

/**
 * Runs `watch --wake` for as long as this server, starting it again when it
 * ends: the supervisor was told Pappardelle wakes it, so nothing else would
 * notice. Its stdin carries the supervisor's `space_watch` results, and
 * closes with this process; each line it prints is its baseline, which the
 * next one takes up from so news it held isn't lost. A result a child
 * refuses is not sent again: that child is exiting.
 */
function startWake(): WakeLoop {
	let child: WakeChild | null = null;
	let stopped = false;
	const backoff = restartBackoff({
		initialMs: WAKE_RESPAWN_MS,
		maxMs: WAKE_RESPAWN_MAX_MS,
		resetAfterMs: WAKE_RESPAWN_MAX_MS,
	});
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
		const wait = backoff.delay(Date.now() - started);
		log.warn(`Wake-ups ${why}; starting them again in ${wait / 1000}s`);
		setTimeout(() => {
			if (!stopped) start();
		}, wait).unref();
	};

	const start = () => {
		const started = Date.now();
		const launched = startProcess(
			process.execPath,
			cliArgv(['watch', '--wake', ...(baseline ? ['--since', baseline] : [])]),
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
		},
	};
}

/**
 * A space's loop, started with its first child: until then it has no
 * station, and most spaces never get one.
 */
export function wakeOnFirstChild(options: {
	space: string;
	daos: Pick<StateDaos, 'registry' | 'spaceParents'>;
	/** Calls `listener` after each change to the state database, until the function it returns is called. */
	onStateChange: (listener: () => void) => () => void;
	start: () => WakeLoop;
}): WakeLoop {
	let loop: WakeLoop | null = null;
	const check = () => {
		if (loop) return;
		// Every space's server runs this on every commit, so one that no link
		// names as parent stops here, before the registry is read.
		const links = options.daos.spaceParents.list();
		if (
			links.kind !== 'parents' ||
			!links.parents.some(link => link.parent === options.space)
		)
			return;
		const lookup = readStations(options.daos);
		if (
			lookup.kind === 'stations' &&
			childrenOf(lookup.stations, options.space).length > 0
		)
			loop = options.start();
	};

	const unwatch = options.onStateChange(check);
	check();
	return {
		seen(stdout) {
			loop?.seen(stdout);
		},
		async stop() {
			unwatch();
			await loop?.stop();
		},
	};
}

/**
 * The wake loop of the supervisor this server runs under, or null when
 * another session holds its lock. Main supervises from the start; a space
 * only once it is a parent, whatever its role: a parent alone may answer its
 * children.
 */
async function superviseStation(
	supervisor: string,
	repo: string,
	daos: Pick<StateDaos, 'registry' | 'spaceParents' | 'dbPath'>,
): Promise<WakeLoop | null> {
	const lock = await claimWake(DEFAULT_REPO_STATE_ROOT, repo, supervisor);
	if (!lock) return null;
	const loop =
		supervisor === MAIN_WORKTREE_KEY
			? startWake()
			: wakeOnFirstChild({
					space: supervisor,
					daos,
					onStateChange: listener => onStateDbChange(daos.dbPath, listener),
					start: startWake,
				});
	return {
		seen: loop.seen,
		async stop() {
			await loop.stop();
			await lock.release();
		},
	};
}

/**
 * The key of the space a session is in, or undefined in a linked worktree
 * that is no space. The main checkout is main's before any TUI recorded it.
 */
export async function callerKey(
	caller: CallerSpace,
	checkout: CheckoutLookup,
): Promise<string | undefined> {
	if (caller.kind !== 'none') return caller.key;
	if (checkout.kind !== 'checkout') return undefined;
	const {repoRoot, mainRoot} = checkout.checkout;
	return (await sameFile(repoRoot, mainRoot)) ? MAIN_WORKTREE_KEY : undefined;
}

async function findSousChefFile(
	checkout: CheckoutLookup,
): Promise<string | undefined> {
	if (checkout.kind === 'not-in-a-repo') return undefined;
	const file = path.join(mainRootOf(checkout), SOUS_CHEF_FILE);
	return (await Bun.file(file).exists()) ? file : undefined;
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
export async function runMcpServer(
	repository: Pick<ConfigRepository, 'current'>,
	checkout: CheckoutLookup,
): Promise<void> {
	await prepareStateDb();
	const repoName = repoNameOf(checkout);
	const daos =
		repoName === undefined ? null : createStateDaos({repo: repoName});
	const caller = await callerSpace({
		env: process.env,
		cwd: process.cwd(),
		checkout,
		identities: repo =>
			repo === repoName && daos
				? daos.spaceIdentities
				: createStateDaos({repo}).spaceIdentities,
	});
	// The main checkout's session gets the instructions for a session in no
	// space, which are where the sous-chef's routine is given.
	const space =
		caller.kind === 'none' || caller.key === MAIN_WORKTREE_KEY
			? undefined
			: caller.key;
	const {load} = repository.current();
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
	const stations = space !== undefined && daos ? readStations(daos) : undefined;
	if (stations?.kind === 'unreadable')
		log.warn(
			`Could not read whether ${space} has a parent, so its instructions name none`,
			stations.error instanceof Error ? stations.error : undefined,
		);
	const parent =
		space !== undefined && stations?.kind === 'stations'
			? parentOf(stations.stations, space)
			: null;
	const key = await callerKey(caller, checkout);
	const role =
		key === undefined
			? undefined
			: spaceRole(key, sousChef, {
					stationChef: daos?.spaceState.read(key)?.stationChef === true,
					parent,
				});
	const mainTakesSendMessage =
		config !== null &&
		getSpaceAgentProfile(
			config,
			MAIN_WORKTREE_KEY,
			daos?.spaceState.read(MAIN_WORKTREE_KEY),
		).isClaude;
	// Only the agent Pappardelle launched in the space's own pane, the
	// supervisor itself; a session started by hand in its checkout lacks that
	// environment, and so does one whose harness filters it (Codex, OpenCode).
	const launchedAs = callerFromEnv(process.env);
	const wake =
		daos !== null &&
		repoName !== undefined &&
		caller.kind !== 'none' &&
		launchedAs.kind === 'space' &&
		launchedAs.key === caller.key &&
		(caller.key === MAIN_WORKTREE_KEY ? sousChef : awareness.kind === 'on')
			? await superviseStation(caller.key, repoName, daos)
			: null;
	const server = createMcpServer({
		awareness,
		space,
		sender,
		repoName,
		sousChef,
		role,
		...(parent === null ? {} : {parent}),
		mainTakesSendMessage,
		wakes: wake !== null,
		sousChefFile:
			role === 'sous-chef' ? await findSousChefFile(checkout) : undefined,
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
