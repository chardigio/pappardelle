// `pappardelle mcp`: agents start this for every session on the machine, so it
// stays small and serves nothing unless the repo sets workspace_aware_agents.
// Tools run the CLI as a subprocess instead of calling its handlers: those exit
// the process and write to stdout, which here is the MCP protocol channel.

import {spawn, type ChildProcessByStdio} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';
import type {Readable, Writable} from 'node:stream';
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
import {MCP_TOOLS, type CliCall} from './mcp-tools.ts';
import {bunIsolationArgs, isStandalone} from './runtime.ts';
import {callerSpace, readCheckout, type CallerSpace} from './space-target.ts';
import type {SpaceStateDao} from './space-state.ts';
import {createStateDaos} from './state-daos.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {callerFromEnv} from './supervise-log.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import {decodeCursor} from './space-watch.ts';
import {
	DEFAULT_REPO_STATE_ROOT,
	sousChefWakeLockPath,
	tryPidLock,
} from './tui-marker.ts';

export type CliResult = {code: number | null; stdout: string; stderr: string};
export type RunCli = (call: CliCall, signal: AbortSignal) => Promise<CliResult>;

// Claude Code's SendMessage reaches only Claude sessions, and space_message
// reaches every space; agents on other harnesses get messaging-rules.txt.
const claudeMessaging = (mainSession: string | undefined) =>
	`\`@KEY\` names a space's agent (\`@main\`: the main checkout). Other agents message you as \`[from @<key>]\`: answer with \`space_message\` to that key when there is something to say, never only to acknowledge. Message them too: SendMessage with the key as \`to\` for a Claude space (${mainSession ? `\`${mainSession}\` for \`@main\`; ` : ''}ListAgents lists them), \`space_message\` with the key otherwise.`;

const sendMessageSousChef = (mainSession: string) =>
	`The sous-chef (\`@${SOUS_CHEF_NAME}\`, the main checkout) coordinates the spaces: update it with SendMessage to \`${mainSession}\` when you are blocked, finish, open a PR or change plan.`;

const SPACE_MESSAGE_SOUS_CHEF = `The sous-chef (\`@${SOUS_CHEF_NAME}\`, the main checkout) coordinates the spaces: update it with \`space_message\` to \`${SOUS_CHEF_NAME}\` when you are blocked, finish, open a PR or change plan.`;

/** Which harness the calling agent runs, which decides how it messages. */
export type CallerHarness = 'claude' | 'other';

const sousChefRoutine = (wakes: boolean, claude: boolean) =>
	"Sous-chef mode is on: this session coordinates the repo's spaces. Keep the other agents moving: `spaces_list` for the board, `space_watch` with `until: [blocked, idle]` in a loop to catch every space waiting on a person or stopped, `space_state` and `space_question_tabs` to read what it asks, and `space_answer` to answer. Bring each question and each plan-approval prompt (`permission.kind === 'plan_approval'`) to the user, calling `space_relay` with the spaces right before you ask, and answer it with `space_answer` only on their word. Approve every other permission prompt with `space_answer` without asking: it holds what leaves the space for the user, so call out each hold, list them with `space_holds` when the user asks, and approve one with `space_hold_resolve` only on their word. Nudge an idle agent that stopped with work it can carry on alone, such as waiting on CI or a background task after a restart." +
	(wakes
		? ` Between turns run nothing in the background: Pappardelle wakes you with a \`${FROM_PAPPARDELLE}\` note when a space blocks, goes idle or closes.`
		: claude
			? ' When a turn ends without AskUserQuestion, keep a `pappardelle watch` running in the background so changes wake you.'
			: ' Nothing wakes you between turns: start each turn by calling `space_watch` with the cursor from your last one and a `timeout_seconds` of 1.') +
	' Never do task-level work yourself: investigate and plan with the user, then file a new issue and open a space for the task with `space_open`. Small upkeep, such as a configuration change or fixing CI, can be done here. Name every issue by its number and a short title, the same words each time, never the number alone. The /sous-chef skill has the full kitchen routine.';

export function workspaceInstructions(
	space: string | undefined,
	repoName: string | undefined,
	options: {
		sousChef?: boolean;
		/** The sous-chef runs Claude Code, which SendMessage reaches. */
		sousChefTakesSendMessage?: boolean;
		/** Pappardelle sends this session a note when a space needs it. */
		wakesSousChef?: boolean;
		/** The SOUS-CHEF.md to point the coordinator at, when there is one. */
		sousChefFile?: string;
		caller?: CallerHarness;
	} = {},
): string {
	const claude = (options.caller ?? 'claude') === 'claude';
	const mainSession =
		repoName === undefined
			? undefined
			: mainSessionName(repoName, options.sousChef === true);
	// In sous-chef mode the sous-chef sentence names main's session instead.
	const messaging = claude
		? claudeMessaging(options.sousChef ? undefined : mainSession)
		: messagingRules();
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

${options.sousChef ? `${messaging} ${claude && options.sousChefTakesSendMessage && mainSession ? sendMessageSousChef(mainSession) : SPACE_MESSAGE_SOUS_CHEF}` : messaging}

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
	sousChefTakesSendMessage?: boolean;
	wakesSousChef?: boolean;
	sousChefFile?: string;
	caller?: CallerHarness;
	runCli: RunCli;
	/** Each `space_watch` result this session got, as the CLI printed it. */
	onWatchResult?: (stdout: string) => void;
}): McpServer {
	const {
		awareness,
		space,
		repoName,
		sousChef,
		sousChefTakesSendMessage,
		wakesSousChef,
		sousChefFile,
		caller,
		runCli,
		onWatchResult,
	} = options;
	const sender = options.sender ?? space;
	let instructions: string | undefined;
	switch (awareness.kind) {
		case 'on': {
			instructions = workspaceInstructions(space, repoName, {
				sousChef,
				sousChefTakesSendMessage,
				wakesSousChef,
				sousChefFile,
				caller,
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
	async ({args, stdin, cwd}, signal) =>
		new Promise(resolve => {
			const child = spawn(process.execPath, cliArgv(args), {
				signal,
				stdio: 'pipe',
				cwd,
				env: space ? {...process.env, PAPPARDELLE_SPACE: space} : process.env,
			});
			let stdout = '';
			let stderr = '';
			child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
				stderr += chunk;
			});
			child.on('error', error => {
				stderr += error.message;
			});
			child.on('close', code => {
				resolve({code, stdout, stderr});
			});
			// A command that fails before reading its text closes the pipe early.
			child.stdin.on('error', () => {});
			child.stdin.end(stdin);
		});

/**
 * Every Claude started in the main pane's environment passes the checks for
 * the sous-chef: a `claude` in main's companion, or one the sous-chef starts.
 * The first, the sous-chef itself, wakes it; the rest keep the background
 * watch, which still works.
 */
export function claimSousChefWake(
	repoStateRoot: string,
	repo: string,
	isAlive?: (pid: number) => boolean,
): {release: () => void} | null {
	const lock = tryPidLock(sousChefWakeLockPath(repoStateRoot, repo), isAlive);
	if (lock.held) return lock;
	if (lock.error)
		log.warn(
			`Sous-chef wake-ups are off: ${lock.error}; the sous-chef keeps a background watch`,
		);
	return null;
}

const WAKE_RESPAWN_MS = 5000;
const WAKE_RESPAWN_MAX_MS = 60_000;

/**
 * Runs `watch --sous-chef` for as long as this server, starting it again
 * when it ends: the sous-chef was told Pappardelle wakes it, so nothing else
 * would notice. Its stdin carries the sous-chef's `space_watch` results, and
 * closes with this process; each line it prints is its baseline, which the
 * next one takes up from so news it held isn't lost.
 */
function startSousChefWake(lock: {release: () => void}): {
	seen: (stdout: string) => void;
	stop: () => void;
} {
	let child: ChildProcessByStdio<Writable, Readable, null> | null = null;
	let stopped = false;
	let backoff = WAKE_RESPAWN_MS;
	let baseline: string | null = null;
	// Results while no child runs, for the next one.
	let waiting: string[] = [];
	const start = () => {
		const started = Date.now();
		const next = spawn(
			process.execPath,
			cliArgv([
				'watch',
				'--sous-chef',
				...(baseline ? ['--since', baseline] : []),
			]),
			{stdio: ['pipe', 'pipe', 'ignore']},
		);
		child = next;
		next.stdin.on('error', () => {});
		for (const line of waiting) next.stdin.write(line);
		waiting = [];
		createInterface({input: next.stdout}).on('line', line => {
			// A line cut short by the child's death would fail every restart.
			if (decodeCursor(line.trim())) baseline = line.trim();
		});
		next.on('error', error => {
			log.warn('Sous-chef wake-ups could not start', error);
		});
		next.on('close', (code, signal) => {
			child = null;
			if (stopped) return;
			const wait =
				Date.now() - started > WAKE_RESPAWN_MAX_MS ? WAKE_RESPAWN_MS : backoff;
			backoff = Math.min(wait * 2, WAKE_RESPAWN_MAX_MS);
			log.warn(
				`Sous-chef wake-ups exited (${signal ?? code}); starting them again in ${wait / 1000}s`,
			);
			setTimeout(() => {
				if (!stopped) start();
			}, wait).unref();
		});
	};

	start();
	return {
		seen(stdout) {
			const line = stdout.trim();
			if (!line) return;
			if (child?.stdin.writable) child.stdin.write(`${line}\n`);
			else waiting.push(`${line}\n`);
		},
		stop() {
			stopped = true;
			child?.kill();
			lock.release();
		},
	};
}

function findSousChefFile(): string | undefined {
	try {
		const file = path.join(getMainRepoRoot(), SOUS_CHEF_FILE);
		return fs.existsSync(file) ? file : undefined;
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
	const checkout = readCheckout({
		repoName: getRepoName,
		mainRoot: getMainRepoRoot,
	});
	const daos =
		checkout.kind === 'checkout'
			? createStateDaos({repo: checkout.checkout.repoName})
			: null;
	const caller = callerSpace({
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
	const load = readConfig();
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
	const closed = new Promise(resolve => {
		process.stdin.once('close', resolve);
	});
	const sousChefTakesSendMessage =
		sousChef &&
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
			? claimSousChefWake(DEFAULT_REPO_STATE_ROOT, repoName)
			: null;
	const wake = wakeLock ? startSousChefWake(wakeLock) : null;
	await createMcpServer({
		awareness,
		space,
		sender,
		repoName,
		sousChef,
		sousChefTakesSendMessage,
		wakesSousChef: wake !== null,
		sousChefFile: sousChef && !space ? findSousChefFile() : undefined,
		caller: harness,
		runCli: spawnCli(space),
		onWatchResult: wake?.seen,
	}).connect(new StdioServerTransport());
	await closed;
	wake?.stop();
}
