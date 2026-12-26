// The real dependencies of the supervision verbs: this machine's tmux, clock,
// timers and environment. Read once here, so the verbs stay testable.

import {postToSession, sessionInboxFromEnv} from './session-inbox.ts';
import {realpath} from 'node:fs/promises';
import {homedir, tmpdir, userInfo} from 'node:os';
import path from 'node:path';
import {inferAgyModel, parseAgyQuota} from './agent-screen.ts';
import type {AgentStateReport} from './agent-state.ts';
import {classifyWithConfig} from './approve-classifier.ts';
import type {ApprovalPolicy} from './approve-policy.ts';
import {newHoldId} from './holds.ts';
import {readPipedStdin} from './piped-stdin.ts';
import {newRelayGroupId} from './question-relays.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {
	getSpaceAgentProfile,
	mainSessionName,
	SOUS_CHEF_NAME,
	type PappardelleConfig,
} from './config.ts';
import {reportToRules, sousChefContact} from './companion-rules.ts';
import {runGit} from './open-space-command.ts';
import type {IssueTrackerProvider} from './providers/types.ts';
import {resolveBase} from './spaces-command.ts';
import type {Checkout} from './space-target.ts';
import type {ConfigRepository} from './config-repository.ts';
import {isAgyCommand, isCodexCommand} from './config-launch-flags.ts';
import {profileSideCommand, sideCommandSpawn} from './side-command.ts';
import {agentEndpoint, reportedTurn} from './agent-endpoint.ts';
import {
	findPartnerAgent,
	heldPartners,
	launchedPartnerProfile,
	type PartnerAgent,
	partnerAgentProfile,
	partnerTranscript,
	sharesOpencodeDirectory,
} from './partner-agents.ts';
import {fileCallsDao} from './pending-calls.ts';
import {promptsFor, screenOnly} from './prompts-for.ts';
import {channelFor} from './space-message-channels.ts';
import {systemProcesses} from './process-tree.ts';
import {selfLaunchArgs} from './runtime.ts';
import {
	ProcessError,
	runProcess,
	runProcessSync,
	startDetached,
	succeeded,
} from './subprocess.ts';
import {rearmMissingTimers, type ScheduleDao} from './schedule.ts';
import {
	launchdBackend,
	systemdBackend,
	type TimerBackend,
	type TimerContext,
} from './schedule-timers.ts';
import {readStations} from './space-parents-sqlite.ts';
import {findSpaceTranscript, type SpaceStateDao} from './space-state.ts';
import type {StateDaos} from './state-daos.ts';
import {openStateDb} from './state-db.ts';
import {importAutomationRecords} from './state-import.ts';
import {BACKEND_ENV_VAR, type TerminalBackendName} from './backend.ts';
import {keyName} from './agent-keys.ts';
import {
	pressAgentKeys,
	resultName,
	submitPrompt,
	typeAnswerText,
} from './agent-send.ts';
import type {SpaceRef, TerminalBackend} from './backend-port.ts';
import {createBackend, processBackendDeps, type Settings} from './backends.ts';
import {
	SEND_LOCK_TIMEOUT_MS,
	SendLockTimeout,
	withSendLock,
} from './send-lock.ts';
import type {AgyQuotaResult, SuperviseDeps} from './supervise-command.ts';
import {callerFromEnv, recordSupervision} from './supervise-log.ts';
import {
	DEFAULT_REPO_STATE_ROOT,
	pidLockHeld,
	tryPidLock,
	wakeLoopLockPath,
} from './tui-marker.ts';
import {createLogger} from './logger.ts';
import {changeWaits} from './status-client.ts';
import {getWorktreePath} from './tmux.ts';
import {createInterface} from 'node:readline';

const log = createLogger('supervise');

export const AGY_QUOTA_TIMEOUT_MS = 10_000;

export type QuotaCommandResult = {kind: 'ok'; output: string} | {kind: 'error'};

export type QuotaCommandRunner = (
	command: string,
	args: readonly string[],
	options: {env: NodeJS.ProcessEnv; timeoutMs: number},
) => Promise<QuotaCommandResult>;

async function defaultQuotaRunner(
	command: string,
	args: readonly string[],
	{env, timeoutMs}: {env: NodeJS.ProcessEnv; timeoutMs: number},
): Promise<QuotaCommandResult> {
	const result = await runProcess(command, args, {env, timeoutMs});
	if (succeeded(result)) return {kind: 'ok', output: result.stdout};
	log.warn(
		`agy quota check failed for ${command}`,
		new ProcessError(command, args, result),
	);
	return {kind: 'error'};
}

export async function readAgyQuota(
	command: string,
	options: {
		env?: Record<string, string>;
		unset?: readonly string[];
		model?: string;
		baseEnv?: NodeJS.ProcessEnv;
		now?: () => Date;
		run?: QuotaCommandRunner;
		timeoutMs?: number;
	} = {},
): Promise<AgyQuotaResult> {
	const {
		env,
		unset = [],
		model,
		baseEnv = process.env,
		now = () => new Date(),
		run = defaultQuotaRunner,
		timeoutMs = AGY_QUOTA_TIMEOUT_MS,
	} = options;
	const {executable, env: spawnEnv} = sideCommandSpawn(
		{command, env, unset},
		baseEnv,
	);
	const result = await run(executable, ['-p', '/quota'], {
		env: spawnEnv,
		timeoutMs,
	});
	if (result.kind === 'error') return {kind: 'error'};
	return parseAgyQuota(result.output, now(), model);
}

async function agyQuotaTargetForSpace(
	key: string,
	report: AgentStateReport,
	spaceState: Pick<SpaceStateDao, 'read'>,
	config: PappardelleConfig | null,
): Promise<{
	command: string;
	env: Record<string, string>;
	unset: readonly string[];
	model: string | undefined;
} | null> {
	if (report.app && report.app !== 'antigravity') return null;
	if (config) {
		const profile = getSpaceAgentProfile(config, key, spaceState.read(key));
		const target = profileSideCommand(profile);
		if (target && isAgyCommand(profile.command)) {
			return {...target, model: profile.model || inferAgyModel(report.screen)};
		}
	}

	return report.app === 'antigravity'
		? {
				command: 'agy',
				env: {},
				unset: [],
				model: inferAgyModel(report.screen),
			}
		: null;
}

// Timer services don't start with the shell's environment; these decide which
// home, monitor leases, state database and status daemon `pappardelle`
// reaches when one fires, and the backend adds where its terminals are.
const PASSED_TO_TIMERS = [
	'HOME',
	'PATH',
	'PAPPARDELLE_PROGRAM_STATUS_DIR',
	'PAPPARDELLE_STATE_DB',
	'PAPPARDELLE_STATUS_SOCKET',
];

/** The env a timer starts `pappardelle` with, to reach what this process reaches. */
export function timerEnv(
	backend: TerminalBackend,
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	return {
		...Object.fromEntries(
			PASSED_TO_TIMERS.flatMap(name => {
				const value = env[name];
				return value ? [[name, value]] : [];
			}),
		),
		...backend.runtime.detachedEnv(),
		[BACKEND_ENV_VAR]: backend.name,
	};
}

function timerBackend(
	backend: TerminalBackend,
	checkout: Pick<Checkout, 'repoName' | 'mainRoot'>,
): TimerBackend {
	const env = timerEnv(backend);
	const context: TimerContext = {
		repo: checkout.repoName,
		cwd: checkout.mainRoot,
		launch: [process.execPath, ...selfLaunchArgs()],
		env,
		run: runProcess,
	};
	if (process.platform === 'linux') return systemdBackend(context);
	if (process.platform === 'darwin') {
		return launchdBackend({...context, home: homedir(), uid: userInfo().uid});
	}

	throw new Error(`Scheduling isn't supported on ${process.platform}`);
}

const unique = (paths: string[]) => [...new Set(paths)];

function tempRoots(): string[] {
	return unique(['/tmp/', '/private/tmp/', `${tmpdir()}/`]);
}

function defaultBranch(worktree: string): string | null {
	const result = runProcessSync('git', [
		'-C',
		worktree,
		'symbolic-ref',
		'--short',
		'refs/remotes/origin/HEAD',
	]);
	return succeeded(result)
		? result.stdout.trim().replace(/^origin\//, '') || null
		: null;
}

/** What is inside a space on this machine. */
async function approvalPolicy(
	worktree: string | null,
	mainRoot: string,
): Promise<ApprovalPolicy> {
	const claude = `claude-${userInfo().uid}`;
	const tmuxTmpdir = process.env['TMUX_TMPDIR'];
	return {
		worktree,
		mainRoot,
		roots: tempRoots(),
		// The desktop's and ssh-agent's sockets live in /tmp too.
		reserved: unique([
			'/tmp/.X11-unix',
			'/tmp/.ICE-unix',
			'/tmp/ssh-',
			'/private/tmp/com.apple.launchd.',
			'/tmp/tmux-',
			'/private/tmp/tmux-',
			path.join(tmpdir(), 'tmux-'),
			...(tmuxTmpdir ? [path.join(tmuxTmpdir, 'tmux-')] : []),
		]),
		shared: unique([
			`/tmp/${claude}`,
			`/private/tmp/${claude}`,
			path.join(tmpdir(), claude),
		]),
		scratchpad: (worktree ?? mainRoot).replaceAll(/[^\w-]/g, '-'),
		defaultBranch: worktree ? defaultBranch(worktree) : null,
		realpath: async target => realpath(target),
	};
}

/** Run as the TUI starts, so wake-ups lost to a reboot come back. */
export async function rearmSchedules(
	schedules: ScheduleDao,
	backend: TerminalBackend,
	checkout: Pick<Checkout, 'repoName' | 'mainRoot'>,
): Promise<void> {
	try {
		const rearmed = await rearmMissingTimers(
			schedules,
			timerBackend(backend, checkout),
			new Date(),
		);
		for (const job of rearmed) {
			await recordSupervision(
				checkout.repoName,
				'tui',
				{
					action: 'schedule',
					key: job.key,
					detail: `re-armed ${job.id}, its timer was gone`,
				},
				new Date(),
			);
		}
	} catch (error) {
		log.warn('Could not re-arm scheduled wake-ups', error as Error);
	}
}

// A prompt lookup or reply through the agent (up to 15s) + classifier (up to
// 60s with retry) + screen settles (~15s).
const ANSWER_LOCK_HEADROOM_MS = 90_000;

const answerLockLeaseMs = (sendLeaseMs: number): number =>
	sendLeaseMs + SEND_LOCK_TIMEOUT_MS + ANSWER_LOCK_HEADROOM_MS;

export async function withAnswerLock<T>(
	space: SpaceRef,
	task: () => Promise<T>,
	options: {
		leaseMs: number;
		dir?: string;
	},
): Promise<T | 'busy'> {
	try {
		return await withSendLock(space, task, {
			...options,
			// Separate from send-locks so holdPrompt's send doesn't self-deadlock.
			dir: options.dir ?? path.join(homedir(), '.pappardelle', 'answer-locks'),
			timeoutMs: 0,
		});
	} catch (error) {
		if (error instanceof SendLockTimeout) return 'busy';
		throw error;
	}
}

export async function defaultSuperviseDeps(
	resolveKey: (raw: string) => Promise<string>,
	backendName: TerminalBackendName,
	{
		agentSessions,
		claudeStatus,
		schedules,
		holds,
		questionRelays,
		programStatus,
		spaceIdentities,
		spaceState,
		registry,
		spaceParents,
		tuiMarker,
		resumeRecords,
		automationRecords,
		stateDir,
		dbPath,
	}: Pick<
		StateDaos,
		| 'agentSessions'
		| 'claudeStatus'
		| 'schedules'
		| 'holds'
		| 'questionRelays'
		| 'programStatus'
		| 'spaceIdentities'
		| 'spaceState'
		| 'registry'
		| 'spaceParents'
		| 'tuiMarker'
		| 'resumeRecords'
		| 'automationRecords'
		| 'stateDir'
		| 'dbPath'
	>,
	repository: Pick<ConfigRepository, 'current' | 'observe' | 'watch' | 'close'>,
	checkout: Pick<Checkout, 'repoName' | 'mainRoot'>,
	tracker: Pick<IssueTrackerProvider, 'getIssueLineage' | 'setIssueParent'>,
	settings: Settings,
): Promise<SuperviseDeps> {
	const {repoName, mainRoot} = checkout;
	// Last good, so an invalid edit leaves the classifier and channels as they were.
	const lastGood = () => repository.current().config;
	const worktreeOf = async (key: string) =>
		key === MAIN_WORKTREE_KEY ? null : getWorktreePath(spaceIdentities, key);
	const now = () => new Date();
	const backend = createBackend(
		backendName,
		await processBackendDeps(
			{
				registry,
				spaceState,
				spaceIdentities,
				tuiMarker,
				programStatus,
				resumeRecords,
				stateDir,
				dbPath,
			},
			{supervised: true, settings, config: repository, checkout},
		),
	);
	const {runtime} = backend;
	const space = (key: string) => ({repo: repoName, key});
	const agentFactsOf = async (key: string) => {
		const lookup = await runtime.agentFacts(space(key));
		return lookup.kind === 'agent' ? lookup.facts : null;
	};
	const inbox = sessionInboxFromEnv(process.env);
	const isPartnerAgent = async (key: string) =>
		findPartnerAgent(lastGood(), key) !== undefined;
	const stationsOrWarn = () => {
		const read = readStations({registry, spaceParents});
		if (read.kind === 'stations') return read.stations;
		log.warn(
			'Could not read the spaces, so a held partner is not known as one',
			read.error instanceof Error ? read.error : undefined,
		);
		return null;
	};
	/** A partner in `agents:`, or one taken out of it that its children hold. */
	const partnerIn = (
		config: PappardelleConfig | null,
		key: string,
	):
		| {kind: 'configured'; agent: PartnerAgent}
		| {kind: 'held'}
		| {kind: 'none'} => {
		const agent = findPartnerAgent(config, key);
		if (agent) return {kind: 'configured', agent};
		const stations = stationsOrWarn();
		return stations && heldPartners(config, stations).includes(key)
			? {kind: 'held'}
			: {kind: 'none'};
	};
	// Partners and the sous-chef share the main checkout's transcript folder,
	// so a partner's is found by the session its hook recorded.
	const partnerTranscriptOf = async (key: string) => {
		const stored = await claudeStatus.readState(
			await claudeStatus.readableKey(repoName, key),
		);
		const file = await partnerTranscript(
			stored.kind === 'state' ? stored.state : null,
		);
		return file === null ? null : {file, format: 'claude' as const};
	};
	const spaceTranscriptOf = async (key: string) => {
		return findSpaceTranscript({
			issueKey: key,
			worktreePath: await worktreeOf(key),
			state: spaceState.read(key),
			agentSessions,
			config: lastGood(),
		});
	};
	const claudeTranscriptOf = async (key: string) => {
		const transcript =
			partnerIn(lastGood(), key).kind === 'none'
				? await spaceTranscriptOf(key)
				: await partnerTranscriptOf(key);
		if (transcript?.format !== 'claude') return null;
		try {
			return await Bun.file(transcript.file).text();
		} catch (error) {
			log.warn(`Could not read ${key}'s transcript`, error as Error);
			return null;
		}
	};
	const profileOf = (config: PappardelleConfig, key: string) => {
		const partner = partnerIn(config, key);
		if (partner.kind === 'configured')
			return partnerAgentProfile(config, partner.agent);
		const profile = getSpaceAgentProfile(config, key, spaceState.read(key));
		return partner.kind === 'held' ? launchedPartnerProfile(profile) : profile;
	};
	const sousChefMode = () => lastGood()?.sous_chef?.enabled === true;
	const besideOpencodePartner = (config: PappardelleConfig) => {
		const stations = stationsOrWarn();
		return (
			stations === null ||
			sharesOpencodeDirectory(
				config,
				stations,
				partner => spaceState.read(partner)?.agentProfile,
			)
		);
	};
	const endpointOf = async (config: PappardelleConfig, key: string) => {
		const profile = profileOf(config, key);
		const isPartner = partnerIn(config, key).kind !== 'none';
		// `codex queue` hands a message to the recorded thread, and Codex records
		// the one a `/new` opened only at its first turn. A partner may hear from
		// nobody but Pappardelle, so its messages are typed into the thread shown.
		const typedOnly = isCodexCommand(profile.command) && isPartner;
		const facts = await agentFactsOf(key);
		const cwd = facts?.cwd ?? (await worktreeOf(key)) ?? mainRoot;
		const inMainCheckout =
			key === MAIN_WORKTREE_KEY || (isPartner && cwd === mainRoot);
		return agentEndpoint({
			profile,
			session: typedOnly
				? undefined
				: agentSessions.sessionRecord(key, profile.name),
			processes: () => systemProcesses.processes(),
			cwd,
			sharesOpencodeDirectory: () =>
				inMainCheckout && besideOpencodePartner(config),
			// Main, an attach partner, a partner removed or moved to another CLI and
			// an OpenCode the user ran by hand may all have sessions there.
			turn: inMainCheckout ? reportedTurn(facts?.reported ?? null) : null,
		});
	};
	const pendingCalls = fileCallsDao();
	const statusChanges = changeWaits(listener => {
		const stopHooks = claudeStatus.watch(listener);
		const stopReports = runtime.watchReports(repoName, listener);
		return () => {
			stopHooks();
			stopReports();
		};
	});
	return {
		repo: () => repoName,
		followConfig() {
			repository.watch();
			return () => {
				repository.close();
			};
		},
		resolveKey,
		hookKey: async key => claudeStatus.readableKey(repoName, key),
		readHook: async hookKey => claudeStatus.read(hookKey),
		async prompts(key) {
			const config = lastGood();
			if (!config)
				return screenOnly(
					`the config is invalid, so ${key}'s agent isn't known`,
				);
			return promptsFor(await endpointOf(config, key), {
				statusKey: await claudeStatus.readableKey(repoName, key),
				calls: pendingCalls,
				claudeTranscript: async () => claudeTranscriptOf(key),
			});
		},
		async readAgyQuota(key, report) {
			const target = await agyQuotaTargetForSpace(
				key,
				report,
				spaceState,
				lastGood(),
			);
			return target
				? readAgyQuota(target.command, {
						env: target.env,
						unset: target.unset,
						model: target.model,
						now,
					})
				: {kind: 'not_agy'};
		},
		runtime,
		backend: backendName,
		railTools: backend.railTools,
		now,
		sleep: Bun.sleep,
		waitForStatusChange: statusChanges.wait,
		stopStatusWatch: statusChanges.close,
		async send(key, text, options) {
			const result = await submitPrompt(runtime, space(key), text, options);
			if (typeof result !== 'string') {
				log.warn(`Not sent to ${key}: ${result.reason}`);
			}

			return resultName(result);
		},
		isPartnerAgent,
		async messageSender(key) {
			return key === MAIN_WORKTREE_KEY && sousChefMode() ? SOUS_CHEF_NAME : key;
		},
		async messageChannel(key, sender) {
			const config = lastGood();
			if (!config) return null;
			return channelFor(await endpointOf(config, key), sender);
		},
		async sendKeys(key, keys) {
			const result = await pressAgentKeys(runtime, space(key), keys, {
				answering: true,
			});
			if (result.kind === 'unsupported') {
				log.warn(
					`Not pressed in ${key}: ${keyName(result.key)} cannot be typed under backend: ${backendName}`,
				);
			}

			return result.kind === 'sent' || result.kind === 'no-session'
				? result.kind
				: 'failed';
		},
		async typeText(key, text) {
			return typeAnswerText(runtime, space(key), text);
		},
		async classify(key, request) {
			const facts = request.cwd ? null : await agentFactsOf(key);
			return classifyWithConfig(
				{
					...request,
					worktree: await worktreeOf(key),
					cwd: request.cwd ?? facts?.cwd ?? null,
					tempRoots: tempRoots(),
				},
				{
					config: lastGood()?.approval_classifier,
				},
			);
		},
		policy: async key => approvalPolicy(await worktreeOf(key), mainRoot),
		store: () => schedules,
		holds: () => holds,
		newHoldId,
		relays: () => questionRelays,
		newRelayGroup: newRelayGroupId,
		spawnRelayWatch(group) {
			startDetached(
				process.execPath,
				[...selfLaunchArgs(), 'relay', '--watch', group],
				{env: {...process.env, ...runtime.detachedEnv()}},
			);
		},
		timers: () => timerBackend(backend, checkout),
		withAnswerLock: async (key, task) =>
			withAnswerLock(space(key), task, {
				leaseMs: answerLockLeaseMs(runtime.sendLeaseMs),
			}),
		caller: callerFromEnv(process.env),
		moves: () => ({
			daos: {registry, spaceIdentities, spaceState, spaceParents},
			tracker,
			git: runGit,
			liveSpaces: async () => runtime.liveSpaces(repoName),
			isPartnerAgent,
			defaultBase: async cwd => resolveBase(cwd),
		}),
		sousChefMode,
		async reportToSousChef(key) {
			const config = lastGood();
			const claude = (space: string) =>
				config !== null && profileOf(config, space).isClaude;
			const {target, channel} = sousChefContact(
				claude(key),
				claude(MAIN_WORKTREE_KEY) ? mainSessionName(repoName, true) : undefined,
			);
			return reportToRules(target, channel);
		},
		stations: () => readStations({registry, spaceParents}),
		wakeLoopRuns: async key =>
			pidLockHeld(wakeLoopLockPath(DEFAULT_REPO_STATE_ROOT, repoName, key)),
		takeWakeLoopLock: async key =>
			tryPidLock(wakeLoopLockPath(DEFAULT_REPO_STATE_ROOT, repoName, key)),
		logger: log,
		readStdin: readPipedStdin,
		config: lastGood,
		observeConfig: listener =>
			repository.observe(() => {
				listener();
			}),
		onStop(listener) {
			let stopped = false;
			const stop = () => {
				if (stopped) return;
				stopped = true;
				listener();
				// Nothing else holds the process up once its work is done.
				process.stdin.destroy();
			};

			createInterface({input: process.stdin}).on('close', stop);
			// Handled, so the logger doesn't end the process before the scripts.
			for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const)
				process.on(signal, stop);
		},
		async openAutomationRecords() {
			await importAutomationRecords(openStateDb(dbPath), stateDir, repoName);
			return automationRecords;
		},
		mainRoot: () => mainRoot,
		scriptBaseEnv: () => ({...process.env, ...runtime.detachedEnv()}),
		postToSession: inbox ? async text => postToSession(inbox, text) : null,
		followStdin(onLine, closed) {
			createInterface({input: process.stdin})
				.on('line', onLine)
				.on('close', closed);
		},
		out(text) {
			console.log(text);
		},
		err(text) {
			console.error(text);
		},
	};
}
