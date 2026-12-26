// The verbs an agent uses to watch and answer agents in other spaces:
// `screen`, `state`, `wait`, `answer`, `queue`, the schedule verbs and the
// `tui` diagnostics. See supervise-args.ts for their flags.

import {stripVTControlCharacters} from 'node:util';
import {
	isEndedAgentState,
	listAgentKeys,
	readAgentScreen,
	readAgentState,
	WAIT_TARGETS,
	type AgentState,
	type AgentStateDeps,
	type AgentStateRead,
	type AgentStateReport,
	type DeferredSchedule,
} from './agent-state.ts';
import {keyName, named, type AgentKey} from './agent-keys.ts';
import type {RailTools, TerminalRuntime} from './backend-port.ts';
import type {TerminalBackendName} from './backend.ts';
import {
	changesSince,
	encodeCursor,
	snapshot,
	stateOf,
	targetStates,
	type WatchCursor,
} from './space-watch.ts';
import {
	parseAgySubagentManageApproval,
	permissionIdentity,
	type AgentScreen,
	type AgyQuotaParseResult,
	type PermissionPrompt,
	type PromptOption,
	type QuestionDialog,
} from './agent-screen.ts';
import {
	arrowKeys,
	decideAnswer,
	holdPlan,
	keysShown,
	matchesSubagentManage,
	numberKeys,
	optionKeys,
	POLICY_REFUSED_EXIT,
	textFieldRefusal,
	type AnswerDecision,
	type CheckRequest,
	type HoldPlan,
} from './answer-decision.ts';
import type {ApprovalPolicy} from './approve-policy.ts';

import type {ClassifierVerdict} from './approve-classifier.ts';
import type {
	AgentPrompts,
	PromptReply,
	QuestionAnswer,
	RelayAnswer,
} from './agent-prompts.ts';
import {
	answersByApi,
	sourceName,
	type PendingPrompt,
} from './pending-prompt.ts';
import {holdFor, resolveHold, type Hold, type HoldDao} from './holds.ts';
import {
	isOpenRelay,
	isUnfinishedRelay,
	relayedPrompt,
	relayEnding,
	relayExpired,
	relayHeader,
	relayOutcome,
	relayStatus,
	type QuestionRelay,
	type QuestionRelayDao,
	type RelayState,
} from './question-relays.ts';
import {watchRelayGroup, type RelayWatchDeps} from './question-relay-watch.ts';
import {isNotAsked, notAskedMessage, type NotAsked} from './not-asked.ts';
import {
	parseWatchAck,
	wakeSupervisor,
	withoutRestingPartners,
	type SupervisorWakeDeps,
	type WatchAck,
} from './supervisor-wake.ts';
import {readCompanionPane} from './companion.ts';
import {encodeAutomationEvent} from './automation-events.ts';
import {
	runAutomations,
	type AutomationsChildDeps,
} from './automations-child.ts';
import type {AutomationRecordsDao} from './automation-records.ts';
import type {PappardelleConfig} from './config.ts';
import {
	automationLockPath,
	DEFAULT_REPO_STATE_ROOT,
	tryPidLock,
	type PidLock,
} from './tui-marker.ts';
import {
	fireJob,
	limitLiftsAt,
	newJobId,
	parseDuration,
	parseWhen,
	timerWhen,
	type FireResult,
	type Job,
	type ScheduleDao,
	type SendOutcome,
} from './schedule.ts';
import type {TimerBackend} from './schedule-timers.ts';
import {
	parseSuperviseArgs,
	SuperviseUsageError,
	type ScheduleRequest,
	type SuperviseCommand,
} from './supervise-args.ts';
import {
	callerLabel,
	recordSupervision,
	type ActionEntry,
	type SuperviseEntry,
} from './supervise-log.ts';
import {
	describeHold,
	describeHoldRefusal,
	describeJob,
	describeMoveOutcome,
	describeMoveRefusal,
	describeSettleRefusal,
	formatChange,
	formatQuestionTabs,
	formatState,
	holdDelivery,
	holdEscalation,
	holdMessage,
	type QuestionTab,
	type SpaceChange,
	type WatchedOption,
	type WatchedPermission,
} from './supervise-format.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {StationsLookup} from './space-parents-sqlite.ts';
import {baseBranchOf} from './space-parents.ts';
import {
	moveNotes,
	moveSpaces,
	type MoveDeps,
	type MoveOutcome,
	type MoveResult,
} from './move.ts';
import {
	mayRelay,
	mayResolveHold,
	maySettle,
	relayerOf,
	supervisorOf,
	type Caller,
	type Stations,
} from './station.ts';
import {
	deliverSpaceMessage,
	formatSpaceMessage,
	type NativeChannel,
	type SpaceMessageOutcome,
} from './space-message.ts';

export {
	formatState,
	holdMessage,
	type SpaceChange,
} from './supervise-format.ts';

export type AgyQuotaResult =
	| AgyQuotaParseResult
	| {kind: 'error'}
	| {kind: 'not_agy'};

export type SuperviseDeps = {
	repo: () => string;
	/** Rereads the config whenever it changes until the returned stop is called, for a command that runs until stopped. */
	followConfig: () => () => void;
	resolveKey: (raw: string) => Promise<string>;
	/** The hook's status key for a space: `{repo}-{branch}` for main. */
	hookKey: (key: string) => Promise<string>;
	readHook: AgentStateDeps['readHook'];
	/** Where a space's agent answers for the prompt it is blocked on. */
	prompts: (key: string) => Promise<AgentPrompts>;
	/** On-demand `agy -p /quota` lookup, called only for `state` on a limit notice without reset time, `--after-limit`, or `fire` of an `after_limit` job. */
	readAgyQuota?: (
		key: string,
		report: AgentStateReport,
	) => Promise<AgyQuotaResult>;
	runtime: TerminalRuntime;
	backend: TerminalBackendName;
	/** Null where the rail cannot be reached from outside the TUI. */
	railTools: RailTools | null;
	now: () => Date;
	sleep: (ms: number) => Promise<void>;
	/**
	 * Resolves early when a reported status changed since the last wait, else
	 * after `ms`. The first wait starts a watch that `stopStatusWatch` ends.
	 */
	waitForStatusChange: (ms: number) => Promise<void>;
	/** Called as the command ends: an open watch keeps the process running. */
	stopStatusWatch: () => void;
	/** `force` types over a draft in the agent's input box. */
	send: (
		key: string,
		text: string,
		options?: {force: boolean},
	) => Promise<SendOutcome>;
	/** Whether a key names a partner agent (`agents:` in the config). */
	isPartnerAgent: (key: string) => Promise<boolean>;
	/** What a message from `key` is signed as: main is the sous-chef in sous-chef mode. */
	messageSender: (key: string) => Promise<string>;
	/** The receiving space's own channel for a message from `sender`, if any. */
	messageChannel: (
		key: string,
		sender: string,
	) => Promise<NativeChannel | null>;
	sendKeys: (
		key: string,
		keys: readonly AgentKey[],
	) => Promise<'sent' | 'no-session' | 'failed'>;
	/**
	 * Types text as it is, where sendKeys would read `Enter` as the key, and
	 * presses nothing after it. `unsupported` where the backend can only submit.
	 */
	typeText: (
		key: string,
		text: string,
	) => Promise<'sent' | 'no-session' | 'failed' | 'unsupported'>;
	/** The model check a call passes after the hard stops. */
	classify: (key: string, request: CheckRequest) => Promise<ClassifierVerdict>;
	/** What is inside a space, read for each answer. */
	policy: (key: string) => Promise<ApprovalPolicy>;
	store: () => ScheduleDao;
	holds: () => HoldDao;
	newHoldId: () => string;
	relays: () => QuestionRelayDao;
	newRelayGroup: () => string;
	/** Starts the detached process that follows a relay group. */
	spawnRelayWatch: (group: string) => void;
	timers: () => TimerBackend;
	/**
	 * Per-space lock around `answer` and `state --tabs`, so concurrent calls to
	 * one space don't interleave keys. Returns `'busy'` when another call holds it.
	 */
	withAnswerLock: <T>(
		key: string,
		task: () => Promise<T>,
	) => Promise<T | 'busy'>;
	caller: Caller;
	/** What a move reads and writes. */
	moves: () => MoveDeps;
	/** Whether main is the sous-chef. */
	sousChefMode: () => boolean;
	/** The sentence telling `key`'s agent to report to the sous-chef. */
	reportToSousChef: (key: string) => Promise<string>;
	/** Which spaces are open and whose child each is, read for each verb. */
	stations: () => StationsLookup;
	/** Whether a space's own wake loop covers its station: a running process holds its loop lock. */
	wakeLoopRuns: (key: string) => Promise<boolean>;
	/** Takes a space's loop lock for as long as this process runs. */
	takeWakeLoopLock: (key: string) => Promise<PidLock>;
	/** The daily log, for a command nobody watches the output of. */
	logger: SupervisorWakeDeps['logger'];
	readStdin: () => Promise<string | undefined>;
	/** The last config that loaded, or null when none has. */
	config: () => PappardelleConfig | null;
	/** Calls `listener` after each config reload, until the returned stop is called. */
	observeConfig: (listener: () => void) => () => void;
	/** Calls `listener` once, when stdin closes or the process is signalled to stop. */
	onStop: (listener: () => void) => void;
	/** The automations child's records, with what an older build's child left in files brought in. */
	openAutomationRecords: () => Promise<AutomationRecordsDao>;
	/** The main checkout's root. */
	mainRoot: () => string;
	/** What scripts this process starts inherit, before their own variables. */
	scriptBaseEnv: () => NodeJS.ProcessEnv;
	/** Each line on stdin as it comes; `closed` once it ends. */
	followStdin: (onLine: (line: string) => void, closed: () => void) => void;
	/** Posts to the inbox of the Claude Code session this runs under, when there is one. */
	postToSession: ((text: string) => Promise<boolean>) | null;
	out: (text: string) => void;
	err: (text: string) => void;
	log?: typeof recordSupervision;
};

const SCREEN_POLL_MS = 2000;
// What a note from Pappardelle itself is signed as on an agent's own channel.
const PAPPARDELLE_SENDER = 'pappardelle';
// A timer set for a moment already gone wouldn't fire.
const SOONEST_WAKE_MS = 60_000;

function withoutUsageLimit(report: AgentStateReport): AgentStateReport {
	const state =
		report.state !== 'usage_limit'
			? report.state
			: report.agyDialog
				? 'dialog'
				: report.status?.status === 'working'
					? 'working'
					: report.composer
						? 'draft'
						: 'idle';
	return {...report, usageLimit: null, state};
}

function deferredSchedulesFor(
	key: string,
	jobs: readonly Job[],
): DeferredSchedule[] {
	return jobs
		.filter(
			(job): job is Extract<Job, {kind: 'at' | 'after_limit'}> =>
				job.kind !== 'keep_going' &&
				job.key === key &&
				job.deferReason !== undefined,
		)
		.map(job => ({
			id: job.id,
			at: job.at,
			reason: job.deferReason!,
			count: job.deferCount ?? 1,
			message: job.message,
		}));
}

function withDeferredSchedules(
	report: AgentStateReport,
	jobs: readonly Job[],
): AgentStateReport {
	const deferredSchedules = deferredSchedulesFor(report.key, jobs);
	return deferredSchedules.length > 0 ? {...report, deferredSchedules} : report;
}

const notAsked = (key: string, {reason}: {reason: string}): NotAsked => ({
	kind: 'unavailable',
	what: `${key}'s agent`,
	reason,
});

function reportNotAsked(read: NotAsked, deps: SuperviseDeps): number {
	deps.err(notAskedMessage(read));
	return 1;
}

async function readState(
	key: string,
	deps: SuperviseDeps,
	{quota = 'on_notice'}: {quota?: 'on_notice' | 'always' | 'never'} = {},
): Promise<AgentStateRead> {
	const stateDeps: AgentStateDeps = {
		repo: deps.repo(),
		runtime: deps.runtime,
		now: deps.now,
		hookKey: await deps.hookKey(key),
		readHook: deps.readHook,
		prompts: await deps.prompts(key),
	};
	const read = await readAgentState(key, stateDeps);
	if (read.kind === 'unavailable') return read;
	const {report} = read;
	if (
		quota === 'never' ||
		!deps.readAgyQuota ||
		isEndedAgentState(report.state)
	) {
		return read;
	}

	const stalePanel = report.agyDialog === 'quota_panel';
	const shouldLookup =
		quota === 'always'
			? !limitLiftsAt(report) || stalePanel
			: Boolean(
					report.usageLimit && (!report.usageLimit.resetAt || stalePanel),
				);
	if (!shouldLookup) return read;

	const result = await deps.readAgyQuota(key, report);
	if (result.kind === 'limited') {
		return {kind: 'report', report: {...report, usageLimit: result.limit}};
	}

	if (result.kind === 'available' && report.usageLimit) {
		return {kind: 'report', report: withoutUsageLimit(report)};
	}

	return read;
}

/** The agent's report, or why the runtime could not be asked. */
async function readReport(
	key: string,
	deps: SuperviseDeps,
	options: {quota?: 'on_notice' | 'always' | 'never'} = {},
): Promise<AgentStateReport | NotAsked> {
	const read = await readState(key, deps, options);
	return read.kind === 'report' ? read.report : notAsked(key, read);
}

/** The agent's screen, or null when it has no session. */
async function readScreen(
	key: string,
	lines: number,
	deps: SuperviseDeps,
): Promise<AgentScreen | null | NotAsked> {
	const read = await readAgentScreen(
		{repo: deps.repo(), key},
		lines,
		deps.runtime,
		deps.now(),
	);
	if (read.kind === 'unavailable') return notAsked(key, read);
	return read.kind === 'screen' ? read.screen : null;
}

const paneText = (screen: string) => screen.trim() || '(the pane is blank)';

const asTab = ({
	question,
	options,
	multiSelect,
	textOption,
}: QuestionDialog) => ({
	question,
	options,
	multiSelect,
	textOption,
});

/** Every question of a multi-question dialog, in order, and where it was. */
type QuestionTabs = {tabs: QuestionTab[]; start: QuestionDialog['step']};

/**
 * Every tab of a multi-question dialog, read from whichever step it shows.
 * Left and Right move one step along its bar, which ends on the review step;
 * the dialog is put back on the step it started on.
 */
async function readQuestionTabs(
	key: string,
	report: AgentStateReport,
	deps: SuperviseDeps,
): Promise<QuestionTabs | NotAsked> {
	const first = report.question;
	if (!first) throw new SuperviseUsageError(`${key} is not showing a question`);
	const count = first.tabs.length;
	if (count < 2) return {tabs: [asTab(first)], start: first.step};
	// A step as a place on the bar: the review step is past the last tab.
	const place = (step: number | 'review') => (step === 'review' ? count : step);
	const stepAt = (at: number) => (at === count ? 'review' : at);
	const describe = (step: QuestionDialog['step']) =>
		step === 'review'
			? 'its review step'
			: step === null
				? 'a tab the screen does not say'
				: `tab ${step + 1} (${first.tabs[step]})`;
	// Arrows move the cursor in the free-text row instead of between tabs,
	// open for typing or not, and from a multi-select's Next row Left opens it.
	if (first.textOption?.open)
		throw new SuperviseUsageError(
			`${key}'s free-text row on ${describe(first.step)} is open for typing; its tabs can't be read until it is closed`,
		);
	if (first.cursor === null || first.cursor === first.textOption?.number)
		throw new SuperviseUsageError(
			`${key}'s selection on ${describe(first.step)} is not on an option; its tabs can't be read until it is on one`,
		);
	const atStart = (question: QuestionDialog) =>
		question.step === first.step && question.question === first.question;
	// Without styles a question tab doesn't say which it is (step null); the
	// review step says so either way.
	let styled = typeof first.step === 'number';
	let shown = first;
	let at = first.step === null ? null : place(first.step);

	const move = async (direction: 'Left' | 'Right') => {
		if ((await deps.sendKeys(key, [named(direction)])) !== 'sent')
			throw new Error(`Could not press ${direction} in ${key}`);
		const to =
			at === null
				? null
				: Math.max(0, Math.min(count, at + (direction === 'Right' ? 1 : -1)));
		const before = JSON.stringify(asTab(shown));
		const target = to === null ? null : stepAt(to);
		// Without styles only a move onto or off the review step shows for
		// sure; a question tab shows as changed, and two tabs can read the same.
		const unstyledTab = (question: QuestionDialog) =>
			!styled &&
			target !== 'review' &&
			question.step === null &&
			JSON.stringify(asTab(question)) !== before;
		const settled = await settlesOn(
			key,
			({question}) =>
				question !== null &&
				(question.step === (target ?? 'review') || unstyledTab(question)),
			deps,
		);
		if (isNotAsked(settled)) return settled;
		const now =
			settled?.question ??
			(styled || target === 'review' ? null : await current());
		if (isNotAsked(now)) return now;
		if (typeof now?.step === 'number') styled = true;
		if (
			!now ||
			(target !== null && now.step !== target && (styled || now.step !== null))
		)
			throw new Error(
				`${key}'s question dialog did not move to ${describe(to === null ? null : stepAt(to))}`,
			);
		shown = now;
		at = to;
		return null;
	};

	const current = async () => {
		const screen = await readScreen(key, 60, deps);
		return isNotAsked(screen) ? screen : (screen?.question ?? null);
	};

	const moves = async (direction: 'Left' | 'Right', times: number) => {
		for (let index = 0; index < times; index++) {
			const moved = await move(direction);
			if (moved) return moved;
		}

		return null;
	};

	let start = at;
	const walk = async (): Promise<QuestionTab[] | NotAsked> => {
		// Unstyled, the start is found by counting the presses to the review step.
		if (start === null) {
			for (let presses = 1; presses <= count && start === null; presses++) {
				const moved = await move('Right');
				if (moved) return moved;
				if (shown.step === 'review') start = count - presses;
			}

			if (start === null)
				throw new Error(
					`${key}'s question dialog never reached its review step`,
				);
			at = count;
		}

		const toFirst = await moves('Left', at!);
		if (toFirst) return toFirst;
		const tabs = [asTab(shown)];
		for (let index = 1; index < count; index++) {
			const moved = await move('Right');
			if (moved) return moved;
			tabs.push(asTab(shown));
		}

		const last = count - 1;
		const back = await moves(
			start > last ? 'Right' : 'Left',
			Math.abs(start - last),
		);
		return back ?? tabs;
	};

	let tabs: QuestionTab[] | NotAsked;
	try {
		tabs = await walk();
	} catch (error) {
		// The count of presses can't be trusted after a failure: go back by
		// what the screen shows, if it still shows this dialog.
		const now = start === null ? null : await current();
		const seen = now && !isNotAsked(now) ? now : null;
		const back =
			seen && seen.step !== null && sameTabs(seen, first)
				? start! - place(seen.step)
				: null;
		const pressed =
			back !== null &&
			(back === 0 ||
				(await deps.sendKeys(
					key,
					Array.from({length: Math.abs(back)}, () =>
						named(back < 0 ? 'Left' : 'Right'),
					),
				)) === 'sent');
		const settled = pressed
			? await settlesOn(
					key,
					({question}) => question !== null && atStart(question),
					deps,
				)
			: null;
		const where =
			settled && !isNotAsked(settled)
				? 'put back on the step it started on'
				: `left on ${describe(seen?.step ?? null)}`;
		throw new Error(
			`${error instanceof Error ? error.message : String(error)}; the dialog was ${where}`,
		);
	}

	if (isNotAsked(tabs)) return tabs;
	if (!atStart(shown))
		throw new Error(
			`${key}'s question dialog did not return to ${describe(first.step)}`,
		);
	// Claude selects the first row of a step it moves to; left on Submit
	// answers, a review step would take an Enter meant for Cancel.
	const rows = first.cursor - (shown.cursor ?? first.cursor);
	if (rows !== 0) {
		const direction = named(rows > 0 ? 'Down' : 'Up');
		if (
			(await deps.sendKeys(
				key,
				Array.from({length: Math.abs(rows)}, () => direction),
			)) !== 'sent'
		)
			throw new Error(`Could not move ${key}'s selection back`);
		const settled = await settlesOn(
			key,
			({question}) => question?.cursor === first.cursor,
			deps,
		);
		if (isNotAsked(settled)) return settled;
		if (!settled)
			throw new Error(
				`${key}'s question dialog did not select row ${first.cursor} again`,
			);
	}

	// The walk's own read of the start tab has the first row selected.
	if (start! < count) tabs[start!] = asTab(first);
	return {tabs, start: stepAt(start!)};
}

const sameTabs = (a: QuestionDialog, b: QuestionDialog) =>
	JSON.stringify(a.tabs) === JSON.stringify(b.tabs);

async function waitFor(
	command: Extract<SuperviseCommand, {verb: 'wait'}>,
	key: string,
	deps: SuperviseDeps,
): Promise<(AgentStateReport & {timedOut: boolean}) | NotAsked> {
	const deadline = deps.now().getTime() + command.timeoutSeconds * 1000;
	const first = await readReport(key, deps, {quota: 'never'});
	if (isNotAsked(first)) return first;
	const matches = (report: AgentStateReport) =>
		command.until === 'changed'
			? report.state !== first.state
			: WAIT_TARGETS[command.until].includes(report.state);
	// Nothing will change in a space whose agent has exited or closed, so don't wait it out.
	if (
		(command.until !== 'changed' && matches(first)) ||
		isEndedAgentState(first.state)
	) {
		return {...first, timedOut: false};
	}

	let report = first;
	while (deps.now().getTime() < deadline) {
		// The screen-only states (a usage limit, a draft) change no reported
		// status, so the screen is read again at least this often.
		await deps.waitForStatusChange(
			Math.min(SCREEN_POLL_MS, deadline - deps.now().getTime()),
		);
		const next = await readReport(key, deps, {quota: 'never'});
		if (isNotAsked(next)) return next;
		report = next;
		if (matches(report) || isEndedAgentState(report.state))
			return {...report, timedOut: false};
	}

	return {...report, timedOut: true};
}

export type WatchResult =
	| {result: 'changed'; changes: SpaceChange[]; cursor: string}
	| {result: 'timed_out'; changes: []; cursor: string};

/** A watcher reads many prompts; `state` shows one whole. */
const WATCHED_COMMAND_LINES = 12;

function watchedOptions(options: readonly PromptOption[]): WatchedOption[] {
	return options.map(({number, label, kind, description, checked}) => ({
		number,
		label,
		...(kind === 'other' ? {} : {kind}),
		...(description ? {description} : {}),
		...(checked === undefined ? {} : {checked}),
	}));
}

function watchedCommand(command: string): string {
	const lines = command.split('\n');
	// Hiding one line would take a line to say so.
	if (lines.length <= WATCHED_COMMAND_LINES + 1) return command;
	return [
		...lines.slice(0, WATCHED_COMMAND_LINES),
		`… ${lines.length - WATCHED_COMMAND_LINES} more lines; the space's state shows them all`,
	].join('\n');
}

/** A report without how its prompt was laid out, which only the gate reads. */
function reportJson<T extends AgentStateReport>(report: T): string {
	if (!report.permission) return JSON.stringify(report, null, 2);
	const {drawn: _drawn, width: _width, ...permission} = report.permission;
	return JSON.stringify({...report, permission}, null, 2);
}

function watchedPermission({
	options,
	command,
	files,
	choose: _choose,
	subagentBanner: _banner,
	drawn: _drawn,
	width: _width,
	...rest
}: PermissionPrompt): WatchedPermission {
	return {
		...rest,
		command: watchedCommand(command),
		options: watchedOptions(options),
		// A Codex patch prompt's command is its files, one per line.
		...(files && files.join('\n') !== command ? {files} : {}),
	};
}

function describeChange(report: AgentStateReport, from: AgentState | null) {
	const change: SpaceChange = {key: report.key, from, to: report.state};
	if (report.permission)
		change.permission = watchedPermission(report.permission);
	if (report.prompt) change.prompt = report.prompt;
	if (report.question) {
		const {tabs, question, multiSelect, options, textOption} = report.question;
		change.question = {
			tabs,
			question,
			multiSelect,
			options: watchedOptions(options),
			...(textOption?.text ? {typed: textOption.text} : {}),
		};
	}

	for (const field of [
		'codexDialog',
		'agyDialog',
		'usageLimit',
		'composer',
		'deferredSchedules',
	] as const) {
		if (report[field]) Object.assign(change, {[field]: report[field]});
	}

	return change;
}

function describeChanges(
	reports: AgentStateReport[],
	baseline: WatchCursor,
): SpaceChange[] {
	return reports.map(report =>
		describeChange(report, stateOf(baseline[report.key] ?? '')),
	);
}

/** The caller, its space named by its full key as the targets are. */
async function callerOf(deps: SuperviseDeps): Promise<Caller> {
	const {caller} = deps;
	if (caller.kind !== 'space') return caller;
	try {
		return {kind: 'space', key: await deps.resolveKey(caller.key)};
	} catch {
		return caller;
	}
}

function currentStations(deps: SuperviseDeps): Stations | NotAsked {
	const lookup = deps.stations();
	return lookup.kind === 'stations'
		? lookup.stations
		: {
				kind: 'unavailable',
				what: 'the state database',
				reason: String(lookup.error),
			};
}

/**
 * The exit code when `rule` refuses the caller one of `targets`, with the
 * reason printed; null when it may answer or relay them all. A target's relay
 * counts for the rule while `counts` holds for it.
 */
async function refuseSettle(
	targets: readonly string[],
	rule: typeof maySettle | typeof mayRelay,
	counts: typeof isOpenRelay,
	deps: SuperviseDeps,
): Promise<number | null> {
	const stations = currentStations(deps);
	if (isNotAsked(stations)) return reportNotAsked(stations, deps);
	const caller = await callerOf(deps);
	for (const target of targets) {
		const relay = deps.relays().get(target);
		const ruling = rule(
			caller,
			target,
			stations,
			relay && counts(relay, deps.now())
				? {
						relayer: relay.relayer,
						relayerIsPartner: await deps.isPartnerAgent(relay.relayer),
					}
				: null,
		);
		if (ruling.kind === 'refused') {
			deps.err(describeSettleRefusal(ruling.reason, target));
			return POLICY_REFUSED_EXIT;
		}
	}

	return null;
}

/**
 * Every space with an agent, and `also`: a space of `also` that closed has
 * none, and its supervisor still hears that it closed.
 */
async function liveSpaces(
	also: readonly string[],
	deps: SuperviseDeps,
): Promise<string[] | NotAsked> {
	const live = await listAgentKeys(deps.runtime, deps.repo());
	return live.kind === 'unavailable'
		? {...live, what: "the spaces' agents"}
		: [...new Set([...live.keys, ...also])];
}

/** The agents of `keys`, with their deferred schedules. */
async function readAgents(
	keys: readonly string[],
	deps: SuperviseDeps,
): Promise<AgentStateReport[] | NotAsked> {
	const jobs = deps.store().list();
	const reads = await Promise.all(
		keys.map(async key => readReport(key, deps, {quota: 'never'})),
	);
	const reports: AgentStateReport[] = [];
	for (const report of reads) {
		if (isNotAsked(report)) return report;
		reports.push(withDeferredSchedules(report, jobs));
	}

	return reports;
}

/**
 * The agents of `keys`, or of the watcher's station: every live space and
 * `also` that it supervises. The chef watches what main supervises.
 */
async function readSpaces(
	deps: SuperviseDeps,
	{
		keys,
		also,
		watcher,
	}: {
		keys: readonly string[] | null;
		also: readonly string[];
		watcher: Caller;
	},
): Promise<AgentStateReport[] | NotAsked> {
	if (keys) return readAgents(keys, deps);
	const live = await liveSpaces(also, deps);
	if (isNotAsked(live)) return live;
	const stations = currentStations(deps);
	if (isNotAsked(stations)) return stations;
	const own = watcher.kind === 'space' ? watcher.key : null;
	const supervisor = own ?? MAIN_WORKTREE_KEY;
	return readAgents(
		live.filter(
			key => key !== own && supervisorOf(stations, key) === supervisor,
		),
		deps,
	);
}

async function watchSpaces(
	command: Extract<SuperviseCommand, {verb: 'watch'}>,
	deps: SuperviseDeps,
): Promise<WatchResult | NotAsked> {
	const deadline = deps.now().getTime() + command.timeoutSeconds * 1000;
	const named = await Promise.all(
		command.keys.map(async raw => deps.resolveKey(raw)),
	);

	// Once a space reported closed, watching every space forgets it.
	const toCursor = (seen: WatchCursor) =>
		encodeCursor(
			named.length > 0
				? seen
				: Object.fromEntries(
						Object.entries(seen).filter(
							([, value]) => stateOf(value) !== 'no_session',
						),
					),
		);

	const read = async () =>
		readSpaces(deps, {
			keys: named.length > 0 ? named : null,
			// A space in the cursor that has since closed still reports, as no_session.
			also: Object.keys(command.since ?? {}),
			watcher: await callerOf(deps),
		});
	const targets = targetStates(command.until);
	let reports = await read();
	if (isNotAsked(reports)) return reports;
	// Without a cursor, every space already in a target state is news; with no
	// targets either, only what changes from here on is.
	let baseline =
		command.since ??
		(targets
			? {}
			: Object.fromEntries(
					Object.entries(snapshot(reports)).filter(
						([, value]) => stateOf(value) !== 'no_session',
					),
				));
	for (;;) {
		const changed = changesSince(baseline, reports, targets);
		const cursor = toCursor({...baseline, ...snapshot(reports)});
		if (changed.length > 0) {
			return {
				result: 'changed',
				changes: describeChanges(changed, baseline),
				cursor,
			};
		}

		const left = deadline - deps.now().getTime();
		if (left <= 0) return {result: 'timed_out', changes: [], cursor};
		// A space that leaves a target state and comes back, say to a second
		// prompt, is news even though it ends where it started.
		baseline = {...baseline, ...snapshot(reports)};
		// The screen-only states (a usage limit, a draft) change no reported
		// status.
		await deps.waitForStatusChange(Math.min(SCREEN_POLL_MS, left));
		const next = await read();
		if (isNotAsked(next)) return next;
		reports = next;
	}
}

// Codex redraws its composer once the dialog closes.
const MODEL_SWITCH_SETTLE_MS = 500;

// How long an agent gets to redraw after an answer before it counts as not taken.
const ANSWER_SETTLE_MS = 3000;
const ANSWER_POLL_MS = 250;

/** What the person sees on a prompt: answering it changes this. */
function promptShown(report: AgentStateReport): string {
	return JSON.stringify([
		report.state,
		permissionIdentity(report.permission),
		report.question?.question,
		report.question?.options.map(option => [option.selected, option.checked]),
		report.question?.textOption,
		report.codexDialog?.title,
		report.codexDialog?.selected,
		report.agyDialog,
	]);
}

async function answerTaken(
	key: string,
	before: AgentStateReport,
	deps: SuperviseDeps,
): Promise<AgentStateReport | null | NotAsked> {
	const shown = promptShown(before);
	return settlesOn(key, report => promptShown(report) !== shown, deps);
}

/**
 * Whether the agent took a press. Claude can take a digit typed right after
 * its prompt appears as a move of its selection only, most often with a
 * draft in the input box; then the option is selected and Enter takes it.
 */
async function answerSettled(
	key: string,
	before: AgentStateReport,
	option: number | undefined,
	deps: SuperviseDeps,
): Promise<AgentStateReport | null | NotAsked> {
	const taken = await answerTaken(key, before, deps);
	if (taken) return taken;
	const {permission} = before;
	if (
		option === undefined ||
		permission?.choose !== 'digit' ||
		permission.source === 'agy'
	)
		return null;
	const now = await readReport(key, deps);
	if (isNotAsked(now)) return now;
	const selected = now.permission?.options.find(
		candidate => candidate.selected,
	);
	// The same diff to another file reads the same command; only the very
	// prompt that was judged may be approved.
	if (
		JSON.stringify(permissionIdentity(now.permission)) !==
			JSON.stringify(permissionIdentity(permission)) ||
		selected?.number !== option
	)
		return null;
	if ((await deps.sendKeys(key, [named('Enter')])) !== 'sent') return null;
	return answerTaken(key, before, deps);
}

type AnswerStep = {
	keys?: AgentKey[];
	text?: string;
	/** What the screen shows once the agent took the step. */
	expect: string;
	shows: (report: AgentStateReport) => boolean;
};

const sameRows = (a: readonly number[], b: readonly number[]) =>
	a.length === b.length && a.every((number, index) => number === b[index]);

/**
 * The steps that answer a question with typed text or with the ticks of a
 * multi-select, or why it can't be. Each one is checked on screen before the
 * next, since a key the dialog ignores looks the same as one it took.
 */
function planQuestionAnswer(
	command: Extract<SuperviseCommand, {verb: 'answer'}>,
	question: QuestionDialog,
): {steps: AnswerStep[]; sent: string} | string {
	const asked = question.question;
	const left: AnswerStep = {
		keys: [named('Enter')],
		expect: 'the next question or the end of the dialog',
		shows: report =>
			report.state !== 'question' || report.question?.question !== asked,
	};
	const row = question.textOption;
	// While the free-text row is open it takes every key as text, digits too.
	if (row?.text)
		return `its free-text row already holds "${row.text}"; a person clears it, or with the row open (cursor on it) --keys C-e --keys C-u deletes it`;
	const leaveRow: AnswerStep[] = row?.open
		? [
				{
					keys: [named(row.closeKey ?? 'Up')],
					expect: 'the cursor off the free-text row',
					shows: report =>
						report.question?.question === asked &&
						report.question.textOption?.open === false,
				},
			]
		: [];

	if (command.text !== undefined) {
		const {text} = command;
		if (question.multiSelect)
			return 'typed answers on a multi-select question are not supported; tick options with --option';
		if (!row) return 'this question has no row to type an answer into';
		if (/[\r\n]/.test(text))
			return 'the free-text row takes one line; Enter would submit the rest';
		const flat = (value: string) => value.replaceAll(/\s+/g, ' ').trim();
		return {
			sent: text,
			steps: [
				...(row.open
					? []
					: [
							{
								keys: numberKeys(row.number),
								expect: 'the free-text row open for typing',
								shows: (report: AgentStateReport) =>
									report.question?.textOption?.open === true,
							},
						]),
				{
					text,
					expect: `"${text}" in the free-text row`,
					// Only the row's first line shows, so a long answer is checked
					// as far as it fits.
					shows(report) {
						const typed = flat(report.question?.textOption?.text ?? '');
						return typed !== '' && flat(text).startsWith(typed);
					},
				},
				left,
			],
		};
	}

	const wanted = [...new Set(command.options)].sort((a, b) => a - b);
	const numbers = question.options.map(option => option.number);
	if (row && wanted.includes(row.number))
		return `option ${row.number} is the free-text row; answer it with --text`;
	const missing = wanted.find(number => !numbers.includes(number));
	if (missing !== undefined) return `the question has no option ${missing}`;
	const labels = question.options
		.filter(option => wanted.includes(option.number))
		.map(option => `${option.number}. ${option.label}`);

	if (!question.multiSelect) {
		if (wanted.length > 1)
			return 'more than one --option answers a multi-select question; this is a single-select one';
		return {
			sent: labels.join(', '),
			steps: [...leaveRow, {...left, keys: numberKeys(wanted[0]!)}],
		};
	}

	const ticked = new Set(
		question.options
			.filter(option => option.checked)
			.map(option => option.number),
	);
	const toggles = numbers.filter(
		number => wanted.includes(number) !== ticked.has(number),
	);
	const tickedOn = (report: AgentStateReport) =>
		(report.question?.options ?? [])
			.filter(option => option.checked)
			.map(option => option.number);
	const lastRow = row?.number ?? Math.max(...numbers);
	const cursor = leaveRow.length > 0 ? lastRow - 1 : question.cursor;
	// Submit or Next sits under the last numbered row.
	const downs = cursor === null ? 0 : lastRow - cursor + 1;
	return {
		sent: labels.join(', '),
		steps: [
			...leaveRow,
			...(toggles.length > 0
				? [
						{
							keys: toggles.flatMap(number => numberKeys(number)),
							expect: `options ${wanted.join(', ')} ticked`,
							shows: (report: AgentStateReport) =>
								sameRows(tickedOn(report), wanted),
						},
					]
				: []),
			...(downs > 0
				? [
						{
							keys: Array.from({length: downs}, () => named('Down')),
							expect: 'the cursor on Submit or Next',
							shows: (report: AgentStateReport) =>
								report.question?.question === asked &&
								report.question.cursor === null &&
								sameRows(tickedOn(report), wanted),
						},
					]
				: []),
			left,
		],
	};
}

function companionLines(text: string | null): string[] | null {
	return text === null ? null : stripVTControlCharacters(text).split('\n');
}

async function agentLines(
	key: string,
	lines: number,
	deps: SuperviseDeps,
): Promise<string[] | null | NotAsked> {
	const screen = await readScreen(key, lines, deps);
	return isNotAsked(screen) ? screen : (screen?.lines ?? null);
}

/**
 * Why the backend cannot take one of `steps`, checked before any runs: a
 * dialog left half answered is worse than one not touched.
 */
function unsupportedStep(
	steps: readonly AnswerStep[],
	deps: SuperviseDeps,
): string | null {
	for (const step of steps) {
		if (
			step.text !== undefined &&
			deps.runtime.textEntry.mode === 'submit-only'
		) {
			return `typing an answer without Enter is not supported under backend: ${deps.backend}`;
		}

		const key = step.keys?.find(key => !deps.runtime.canPress(key));
		if (key) {
			return `${keyName(key)} cannot be typed under backend: ${deps.backend}`;
		}
	}

	return null;
}

/** Runs each step and waits for it on screen; why it stopped, if it did. */
async function runSteps(
	key: string,
	steps: AnswerStep[],
	deps: SuperviseDeps,
): Promise<string | null | NotAsked> {
	for (const step of steps) {
		const sent =
			step.text === undefined
				? await deps.sendKeys(key, step.keys ?? [])
				: await deps.typeText(key, step.text);
		if (sent === 'unsupported') {
			return `typing an answer without Enter is not supported under backend: ${deps.backend}`;
		}

		const settled =
			sent === 'sent' ? await settlesOn(key, step.shows, deps) : null;
		if (isNotAsked(settled)) return settled;
		if (!settled) return `${step.expect} didn't show on screen`;
	}

	return null;
}

async function settlesOn(
	key: string,
	shows: (report: AgentStateReport) => boolean,
	deps: SuperviseDeps,
): Promise<AgentStateReport | null | NotAsked> {
	for (let waited = 0; waited < ANSWER_SETTLE_MS; waited += ANSWER_POLL_MS) {
		await deps.sleep(ANSWER_POLL_MS);
		const report = await readReport(key, deps, {quota: 'never'});
		if (isNotAsked(report) || shows(report)) return report;
	}

	return null;
}

/**
 * Agy's inline subagent banner offers `ctrl+k approve · alt+j manage` with no
 * direct deny key. Denying opens the manage view (`openKeys`), verifies both
 * the pending tool/call and the `No, deny` row before pressing Enter, and
 * closes the manage view if agy stays on the subagent detail screen.
 */
async function denyAgySubagentBanner(
	key: string,
	before: AgentStateReport,
	openKeys: AgentKey[],
	deps: SuperviseDeps,
): Promise<
	{ok: true; after: AgentStateReport} | {ok: false; stuck: string} | NotAsked
> {
	if ((await deps.sendKeys(key, openKeys)) !== 'sent') {
		return {ok: false, stuck: 'the subagent manage view'};
	}

	const managed = await settlesOn(
		key,
		report => report.agyDialog === 'subagent_manage',
		deps,
	);
	if (isNotAsked(managed)) return managed;
	if (!managed) return {ok: false, stuck: 'the subagent manage view'};
	const approval = parseAgySubagentManageApproval(managed.screen);
	if (!approval) {
		await deps.sendKeys(key, [named('Escape')]);
		return {ok: false, stuck: 'the No, deny option in subagent manage'};
	}

	if (!matchesSubagentManage(before.permission, approval)) {
		await deps.sendKeys(key, [named('Escape')]);
		return {ok: false, stuck: 'the matching approval in subagent manage'};
	}

	const denyKeys = arrowKeys(approval.cursor, approval.denyNumber);
	if ((await deps.sendKeys(key, denyKeys)) !== 'sent') {
		return {ok: false, stuck: 'the subagent action denied'};
	}

	let after = await settlesOn(
		key,
		report =>
			report.agyDialog !== 'subagent_manage' ||
			!report.screen.includes('Approval Required'),
		deps,
	);
	if (isNotAsked(after)) return after;
	if (!after) return {ok: false, stuck: 'the subagent action denied'};
	if (after.agyDialog === 'subagent_manage') {
		if ((await deps.sendKeys(key, [named('Escape')])) !== 'sent') {
			return {ok: false, stuck: 'closing the subagent manage view'};
		}

		const closed = await settlesOn(
			key,
			report => report.agyDialog !== 'subagent_manage',
			deps,
		);
		if (isNotAsked(closed)) return closed;
		if (!closed) return {ok: false, stuck: 'closing the subagent manage view'};
		after = closed;
	}

	return promptShown(after) === promptShown(before)
		? {ok: false, stuck: 'the subagent banner cleared'}
		: {ok: true, after};
}

async function pressAndSettle(
	key: string,
	before: AgentStateReport,
	{
		keys,
		option,
		denyingSubagent,
	}: {
		keys: AgentKey[];
		option: number | undefined;
		denyingSubagent: boolean;
	},
	deps: SuperviseDeps,
): Promise<
	| {ok: true; after: AgentStateReport}
	| {ok: false; detail?: string; message: string; sent: string}
> {
	const sent = keysShown(keys);
	const notPressed = (read: NotAsked) => ({
		ok: false as const,
		sent,
		detail: `unavailable: ${read.reason}`,
		message: notAskedMessage(read),
	});
	if (denyingSubagent) {
		const denied = await denyAgySubagentBanner(key, before, keys, deps);
		if (isNotAsked(denied)) return notPressed(denied);
		return denied.ok
			? denied
			: {
					ok: false,
					sent,
					detail: `stuck: ${denied.stuck}`,
					message: `Answering ${key} stopped: ${denied.stuck} didn't show on screen. Check it with \`pappardelle screen ${key}\``,
				};
	}

	if ((await deps.sendKeys(key, keys)) !== 'sent') {
		return {ok: false, sent, message: `Could not press ${sent} in ${key}`};
	}

	const after = await answerSettled(key, before, option, deps);
	if (isNotAsked(after)) return notPressed(after);
	if (!after) {
		return {
			ok: false,
			sent,
			detail: 'the prompt did not change',
			message: `Pressed ${sent} in ${key}, but it still shows the same prompt. Check it with \`pappardelle screen ${key}\``,
		};
	}

	return {ok: true, after};
}

const isPromptlessBlocked = (report: AgentStateReport): boolean =>
	!report.permission &&
	!report.question &&
	!report.codexDialog &&
	!report.agyDialog &&
	(report.state === 'permission' ||
		report.state === 'question' ||
		report.state === 'auth');

/**
 * Refuses an option when the cursor went into a text field after the prompt was
 * read, which `promptShown` leaves out: the field's row keeps its label.
 */
async function refuseInTextField(
	report: AgentStateReport,
	key: string,
	entry: ActionEntry,
	deps: SuperviseDeps,
	log: (entry: SuperviseEntry) => Promise<void>,
): Promise<boolean> {
	const field = report.permission?.textField;
	if (!field) return false;
	const {verdict, message} = textFieldRefusal(field, key);
	await log({...entry, verdict});
	deps.err(message);
	return true;
}

/**
 * Declines a prompt for the chef: presses its No (or Escape), tells the
 * agent to carry on, and records the hold. A retry of a prompt already held
 * reuses its open hold.
 */
async function holdPrompt(
	key: string,
	before: AgentStateReport,
	plan: HoldPlan,
	deps: SuperviseDeps,
	log: (entry: SuperviseEntry) => Promise<void>,
): Promise<number> {
	const {reason, prompt, entry} = plan;
	const now = await readReport(key, deps);
	if (isNotAsked(now)) return reportNotAsked(now, deps);
	if (promptShown(now) !== promptShown(before)) {
		await log({...entry, detail: 'the prompt changed before it could be held'});
		deps.err(
			`${key}'s prompt changed before it could be held; nothing was pressed`,
		);
		return 1;
	}

	if (await refuseInTextField(now, key, entry, deps, log))
		return POLICY_REFUSED_EXIT;

	const {permission} = before;
	const deny = permission?.options.find(option => option.kind === 'deny');
	const keys = (permission && deny && optionKeys(permission, deny.number)) ?? [
		named('Escape'),
	];
	const outcome = await pressAndSettle(
		key,
		before,
		{
			keys,
			option: deny?.number,
			denyingSubagent: Boolean(permission?.subagentBanner),
		},
		deps,
	);
	if (!outcome.ok) {
		if (outcome.detail)
			await log({...entry, sent: outcome.sent, detail: outcome.detail});
		deps.err(outcome.message);
		return 1;
	}

	// Screen clears before some agents drop OSC `blocked`; wait for a promptless
	// stale blocked status to clear so `send` does not refuse with `'prompt'`.
	if (isPromptlessBlocked(outcome.after)) {
		await settlesOn(key, report => !isPromptlessBlocked(report), deps);
	}

	const store = deps.holds();
	const hold: Hold = holdFor(store.list(), prompt, 'open') ?? {
		...prompt,
		id: deps.newHoldId(),
		reason,
		state: 'open',
		createdAt: deps.now().toISOString(),
		resolvedAt: null,
	};
	const message = holdMessage(hold.id, reason);
	// A draft in the input box can be the user's typing, so it is left for
	// the sous-chef to send the message over once the space is free.
	const sent = await deps.send(key, message);
	await store.save(hold);
	await log({
		action: 'hold',
		key,
		hold: hold.id,
		tool: prompt.tool,
		command: prompt.command,
		reason,
		sent: message,
		detail: sent,
	});
	deps.out(
		[
			`Held ${hold.id}: ${reason}`,
			prompt.command,
			...holdDelivery(key, sent, message),
			...(mayResolveHold(await callerOf(deps)).kind === 'refused'
				? [holdEscalation(hold.id)]
				: []),
		].join('\n'),
	);
	return 0;
}

async function newJob(
	key: string,
	request: ScheduleRequest,
	deps: SuperviseDeps,
): Promise<Job | NotAsked> {
	const id = newJobId();
	const now = deps.now();
	switch (request.kind) {
		case 'at': {
			const at = parseWhen(request.at, now);
			if (!at) throw new SuperviseUsageError(`Can't read --at ${request.at}`);
			if (at <= now) {
				throw new SuperviseUsageError(`--at ${request.at} has already passed`);
			}

			return {
				kind: 'at',
				id,
				key,
				at: at.toISOString(),
				message: request.message,
				arm: 0,
			};
		}

		case 'after_limit': {
			const report = await readReport(key, deps, {quota: 'always'});
			if (isNotAsked(report)) return report;
			const lifts = limitLiftsAt(report);
			if (!lifts) {
				throw new SuperviseUsageError(
					`${key} is ${report.state}, with no usage limit reset to wait for`,
				);
			}

			const soonest = now.getTime() + SOONEST_WAKE_MS;
			return {
				kind: 'after_limit',
				id,
				key,
				at: new Date(Math.max(lifts.getTime(), soonest)).toISOString(),
				message: request.message,
				arm: 0,
			};
		}

		case 'keep_going': {
			const running = deps
				.store()
				.list()
				.find(job => job.kind === 'keep_going' && job.key === key);
			if (running) {
				throw new SuperviseUsageError(
					`${key} already has keep-going job ${running.id}; unschedule it first`,
				);
			}

			const everySeconds = parseDuration(request.every);
			if (!everySeconds) {
				throw new SuperviseUsageError(
					`--every takes a duration such as 10m, not ${request.every}`,
				);
			}

			const until = request.until ? parseWhen(request.until, now) : null;
			if (request.until && !until) {
				throw new SuperviseUsageError(`Can't read --until ${request.until}`);
			}

			return {
				kind: 'keep_going',
				id,
				key,
				everySeconds,
				nudge: request.nudge,
				until: until?.toISOString() ?? null,
				idleChecks: 0,
			};
		}
	}
}

function notSupported(verb: string, deps: SuperviseDeps): number {
	deps.err(`${verb} is not supported under backend: ${deps.backend}`);
	return 1;
}

/**
 * The relay of the prompt a space shows, marked while its relayer's answer
 * presses; `refused` when that prompt already ended in the space, which
 * says so instead of answering whatever the space shows now. Null for an
 * answer by anyone else (a reopened parent's while main holds the relay):
 * the relay stays as it is, so its watcher sees the prompt end in the space
 * and dismisses the relayer's dialog.
 */
async function claimRelay(
	key: string,
	before: AgentStateReport,
	deps: SuperviseDeps,
): Promise<QuestionRelay | 'refused' | null> {
	const store = deps.relays();
	const relay = store.get(key);
	if (!relay || relayExpired(relay, deps.now())) return null;
	if (relay.relayer !== relayerOf(await callerOf(deps))) return null;
	const {state} = relay;
	if (state.kind === 'answered') return null;
	if (state.kind === 'resolved' && state.told) return null;
	const status = relayStatus(relay, before);
	const ended =
		state.kind === 'resolved'
			? state.outcome
			: status === 'gone' || status === 'exited'
				? relayOutcome(status)
				: null;
	if (ended) {
		const told: RelayState = {kind: 'resolved', outcome: ended, told: true};
		if (!(await store.transition(relay, told)))
			return claimRelay(key, before, deps);
		const answer: RelayAnswer =
			ended === 'closed'
				? await relayAnswer(relay, deps)
				: {kind: 'unrecorded'};
		const another = relayedPrompt(before)
			? `. ${key} now shows another prompt: read it with space_state and relay it anew`
			: '';
		deps.err(
			`The prompt you relayed from ${relayEnding(relay, ended, answer)}; nothing was pressed. Drop that relay${another}`,
		);
		return 'refused';
	}

	const answering: RelayState = {
		kind: 'answering',
		since: deps.now().toISOString(),
	};
	if (!(await store.transition(relay, answering)))
		return claimRelay(key, before, deps);
	return {...relay, state: answering};
}

/**
 * Back to open while the space still shows the relayed prompt (the next
 * question of a dialog of several, a failed press), else answered.
 */
async function releaseRelay(
	relay: QuestionRelay,
	deps: SuperviseDeps,
): Promise<void> {
	const after = await readReport(relay.key, deps, {quota: 'never'});
	const status = isNotAsked(after) ? 'unknown' : relayStatus(relay, after);
	await deps
		.relays()
		.transition(
			relay,
			status === 'shows' || status === 'unknown'
				? {kind: 'open'}
				: {kind: 'answered'},
		);
}

/** What the chef chose in a relayed space, when its agent recorded it. */
async function relayAnswer(
	relay: QuestionRelay,
	deps: SuperviseDeps,
): Promise<RelayAnswer> {
	const prompts = await deps.prompts(relay.key);
	return prompts.answer(relay);
}

async function relayQuestions(
	keys: readonly string[],
	deps: SuperviseDeps,
	log: (entry: SuperviseEntry) => Promise<void>,
): Promise<number> {
	const relayer = relayerOf(await callerOf(deps));
	const group = deps.newRelayGroup();
	const createdAt = deps.now().toISOString();
	const relays: QuestionRelay[] = [];
	for (const key of keys) {
		const report = await readReport(key, deps, {quota: 'never'});
		if (isNotAsked(report)) return reportNotAsked(report, deps);
		const prompt = relayedPrompt(report);
		if (!prompt) {
			throw new SuperviseUsageError(
				`${key} is ${report.state}, with no question or whole permission prompt to relay`,
			);
		}

		relays.push({
			...prompt,
			key,
			group,
			header: relayHeader(key),
			relayer,
			state: {kind: 'open'},
			createdAt,
			dialogEndedAt: null,
		});
	}

	const headers = relays.map(relay => relay.header);
	if (new Set(headers).size !== headers.length) {
		throw new SuperviseUsageError(
			`${keys.join(', ')} share a header; relay them in separate questions`,
		);
	}

	const store = deps.relays();
	const stored = store.list();
	const expired = stored
		.filter(relay => relayExpired(relay, deps.now()))
		.map(relay => relay.group);
	await store.deleteGroups([...new Set(expired)]);
	// An older relay under one of these headers would take the new dialog for
	// its group's own. Its siblings stay, so a late answer to them is still
	// refused.
	await store.deleteRelays(
		stored
			.filter(
				relay => relay.relayer === relayer && headers.includes(relay.header),
			)
			.map(relay => relay.key),
	);
	await store.save(relays);
	deps.spawnRelayWatch(group);
	for (const relay of relays) {
		await log({
			action: 'relay',
			key: relay.key,
			detail: `${group}: ${relay.question}`,
		});
	}

	deps.out(
		[
			...relays.map(relay => `Relayed ${relay.key}, header ${relay.header}`),
			"Use each header as its question's header. If the chef ends them all in their spaces, Pappardelle dismisses your question and tells you",
		].join('\n'),
	);
	return 0;
}

function relayWatchDeps(
	group: string,
	relayer: string,
	deps: SuperviseDeps,
): RelayWatchDeps {
	const read = async (key: string) => {
		const report = await readReport(key, deps, {quota: 'never'});
		return isNotAsked(report) ? null : report;
	};

	return {
		group,
		relays: deps.relays(),
		read,
		readRelayer: async () => read(relayer),
		pressEscapeOnRelayer: async () => deps.sendKeys(relayer, [named('Escape')]),
		sendToRelayer: async text => deps.send(relayer, text),
		lockRelayer: async task => deps.withAnswerLock(relayer, task),
		answerOf: async relay => relayAnswer(relay, deps),
		async log(entry) {
			await (deps.log ?? recordSupervision)(
				deps.repo(),
				`relay:${group}`,
				{...entry, key: relayer},
				deps.now(),
			);
		},
		now: deps.now,
		waitForChange: deps.waitForStatusChange,
	};
}

/** What the TUI's automations child runs on. */
function automationDeps(deps: SuperviseDeps): AutomationsChildDeps {
	const repo = deps.repo();
	return {
		tryLock: async () =>
			tryPidLock(automationLockPath(DEFAULT_REPO_STATE_ROOT, repo)),
		config: deps.config,
		observeConfig: deps.observeConfig,
		onStop: deps.onStop,
		runner: {
			repoName: repo,
			mainRoot: deps.mainRoot(),
			now: () => deps.now().getTime(),
			baseEnv: deps.scriptBaseEnv(),
		},
		delivery: {
			readState: async key => readState(key, deps, {quota: 'never'}),
			channel: deps.messageChannel,
			send: deps.send,
			log(entry) {
				void (deps.log ?? recordSupervision)(
					repo,
					'automations',
					{
						action: 'message',
						key: entry.key,
						sent: entry.sent,
						detail: `${entry.detail} (${entry.via})`,
					},
					deps.now(),
				);
			},
		},
		openRecords: deps.openAutomationRecords,
		emit: event => deps.out(encodeAutomationEvent(event)),
		sleep: deps.sleep,
		waitForChange: deps.waitForStatusChange,
	};
}

/**
 * The supervisor's MCP server runs this as its child and writes each of the
 * supervisor's `space_watch` results to its stdin; it ends with the server.
 * Each baseline it prints is where a restart takes up from.
 */
function wakeDeps(
	since: WatchCursor | undefined,
	supervisor: string,
	deps: SuperviseDeps,
): SupervisorWakeDeps {
	let acks: WatchAck[] = [];
	let open = true;
	deps.followStdin(
		line => {
			const ack = parseWatchAck(line);
			if (ack) acks.push(ack);
		},
		() => {
			open = false;
		},
	);
	const read = async (key: string) => {
		const report = await readReport(key, deps, {quota: 'never'});
		return isNotAsked(report) ? null : report;
	};

	return {
		stations: () => currentStations(deps),
		wakeLoopRuns: deps.wakeLoopRuns,
		...(supervisor === MAIN_WORKTREE_KEY
			? {}
			: {takeLoopLock: async () => deps.takeWakeLoopLock(supervisor)}),
		async readSpaces(covered, also) {
			const live = await liveSpaces(also, deps);
			if (isNotAsked(live)) return live;
			const reports = await readAgents(
				live.filter(key => covered(key)),
				deps,
			);
			return isNotAsked(reports)
				? reports
				: withoutRestingPartners(reports, deps.isPartnerAgent);
		},
		readSupervisor: async () => read(supervisor),
		sendToSupervisor: async (text, options) =>
			deps.send(supervisor, text, options),
		...(deps.postToSession ? {postToSupervisor: deps.postToSession} : {}),
		supervisorChannel: async () =>
			deps.messageChannel(supervisor, PAPPARDELLE_SENDER),
		takeAcks() {
			const taken = acks;
			acks = [];
			return taken;
		},
		log(entry) {
			(deps.log ?? recordSupervision)(
				deps.repo(),
				'wake',
				{action: 'send', key: supervisor, ...entry},
				deps.now(),
			);
		},
		logger: deps.logger,
		now: deps.now,
		waitForChange: deps.waitForStatusChange,
		running: () => open,
		...(since ? {since} : {}),
		reportBaseline: cursor => deps.out(cursor),
	};
}

/** Sends a reply through the agent's own API, and says how it went. */
async function replyThroughAgent(
	key: string,
	prompt: PendingPrompt,
	reply: PromptReply,
	entry: ActionEntry,
	deps: SuperviseDeps,
	log: (entry: SuperviseEntry) => void,
): Promise<boolean> {
	const prompts = await deps.prompts(key);
	const through =
		prompt.source.kind === 'structured' ? prompt.source.from : undefined;
	const outcome = prompts.reply
		? await prompts.reply(prompt, reply)
		: ({
				kind: 'refused',
				reason: 'its agent takes answers only as keys',
			} as const);
	switch (outcome.kind) {
		case 'replied': {
			log({...entry, ...(through ? {through} : {})});
			return true;
		}

		case 'changed': {
			log({...entry, detail: 'the prompt changed before it was answered'});
			deps.err(
				`${key}'s prompt changed before it was answered; nothing was answered`,
			);
			return false;
		}

		case 'refused': {
			deps.err(`${key}: ${outcome.reason}; nothing was answered`);
			return false;
		}

		case 'unavailable': {
			log({...entry, detail: `unavailable: ${outcome.reason}`});
			deps.err(
				`${outcome.reason}; nothing was answered in ${key}. Try again shortly`,
			);
			return false;
		}
	}
}

const throughName = (prompt: PendingPrompt) =>
	prompt.source.kind === 'structured'
		? sourceName(prompt.source.from)
		: 'its agent';

/**
 * Every question of a prompt its agent takes answers to by API, answered at
 * once: options by their number in each question's list.
 */
async function answerQuestionsByApi(
	command: Extract<SuperviseCommand, {verb: 'answer'}>,
	key: string,
	before: AgentStateReport,
	deps: SuperviseDeps,
	log: (entry: SuperviseEntry) => void,
): Promise<number> {
	const {prompt} = before;
	if (prompt?.kind !== 'question' || !answersByApi(prompt)) {
		deps.err(
			`--answers answers a question Codex or OpenCode keeps pending; ${key} is ${before.state}${prompt?.source.kind === 'screen' ? `, read from the screen (${prompt.source.because})` : ''}. Answer one question at a time with --option or --text`,
		);
		return 1;
	}

	const picks = command.answers ?? [
		{options: command.options, text: command.text ?? null},
	];
	if (picks.length !== prompt.questions.length) {
		deps.err(
			`${key} asks ${prompt.questions.length} questions; answer them all at once with --answers`,
		);
		return 1;
	}

	const answers: QuestionAnswer[] = [];
	for (const [index, pick] of picks.entries()) {
		const asked = prompt.questions[index]!;
		const which = `Question ${index + 1} of ${key} (${asked.question})`;
		const labels: string[] = [];
		for (const number of pick.options) {
			const option = asked.options[number - 1];
			if (!option) {
				deps.err(`${which} has no option ${number}`);
				return 1;
			}

			labels.push(option.label);
		}

		if (pick.text !== null && !asked.other) {
			deps.err(`${which} takes no typed answer`);
			return 1;
		}

		if (
			!asked.multiSelect &&
			labels.length + (pick.text === null ? 0 : 1) > 1
		) {
			deps.err(`${which} takes one answer`);
			return 1;
		}

		answers.push({picks: labels, text: pick.text});
	}

	const sent = answers
		.map(({picks: chosen, text}) =>
			[...chosen, ...(text === null ? [] : [text])].join(', '),
		)
		.join(' | ');
	const answered = await replyThroughAgent(
		key,
		prompt,
		{kind: 'question', answers},
		{
			action: 'answer',
			key,
			sent,
			detail: prompt.questions.map(asked => asked.question).join(' | '),
		},
		deps,
		log,
	);
	if (!answered) return 1;
	deps.out(`Answered ${key} through ${throughName(prompt)}: ${sent}`);
	return 0;
}

/** The grant an approval's chosen option makes, when its agent takes it by API. */
function grantByApi(
	before: AgentStateReport,
	option: number | undefined,
): 'once' | 'deny' | null {
	const {prompt, permission} = before;
	if (prompt?.kind !== 'approval' || !answersByApi(prompt) || !permission)
		return null;
	const kind = permission.options.find(each => each.number === option)?.kind;
	return kind === 'approve_once' ? 'once' : kind === 'deny' ? 'deny' : null;
}

async function answerSpace(
	command: Extract<SuperviseCommand, {verb: 'answer'}>,
	key: string,
	before: AgentStateReport,
	deps: SuperviseDeps,
	log: (entry: SuperviseEntry) => Promise<void>,
): Promise<number> {
	const {question, prompt} = before;
	if (
		command.answers ||
		(before.state === 'question' &&
			prompt?.kind === 'question' &&
			answersByApi(prompt) &&
			(command.text !== undefined || command.options.length > 0))
	)
		return answerQuestionsByApi(command, key, before, deps, log);
	if (
		before.state === 'question' &&
		question &&
		(command.text !== undefined || command.options.length > 0)
	) {
		const plan = planQuestionAnswer(command, question);
		if (typeof plan === 'string') {
			deps.err(`${key}: ${plan}`);
			return 1;
		}

		const entry: SuperviseEntry = {
			action: 'answer',
			key,
			sent: plan.sent,
			detail: question.question,
		};
		const unsupported = unsupportedStep(plan.steps, deps);
		if (unsupported) {
			deps.err(`Nothing typed in ${key}: ${unsupported}`);
			return 1;
		}

		const stuck = await runSteps(key, plan.steps, deps);
		if (isNotAsked(stuck)) {
			await log({
				...entry,
				detail: `${question.question}; unavailable: ${stuck.reason}`,
			});
			return reportNotAsked(stuck, deps);
		}

		if (stuck) {
			await log({...entry, detail: `${question.question}; stuck: ${stuck}`});
			deps.err(
				`Answering ${key} stopped: ${stuck}. Check it with \`pappardelle screen ${key}\``,
			);
			return 1;
		}

		await log(entry);
		deps.out(`Answered ${key}: ${plan.sent}`);
		return 0;
	}

	if (command.text !== undefined) {
		deps.err(`--text answers a question; ${key} is ${before.state}`);
		return 1;
	}

	if (command.options.length > 1) {
		deps.err(
			`More than one --option answers a multi-select question; ${key} is ${before.state === 'question' ? 'showing a single-select question' : before.state}`,
		);
		return 1;
	}

	const holds = deps.holds();
	const decision = await decideAnswer(command, key, before, {
		policy: await deps.policy(key),
		holds: holds.list(),
	});
	if (decision.kind === 'error') {
		if (decision.entry) await log(decision.entry);
		deps.err(decision.message);
		return decision.exit;
	}

	if (decision.kind === 'hold')
		return holdPrompt(key, before, decision, deps, log);

	const {entry, pressed} = decision;
	let allowed = decision.kind === 'press' ? decision.allowed : undefined;
	if (decision.kind === 'check') {
		const verdict = await deps.classify(key, decision.request);
		if (verdict.kind === 'unavailable') {
			await log({...entry, verdict: `unavailable: ${verdict.reason}`});
			deps.err(
				`${verdict.reason}; nothing was pressed in ${key}. Try again shortly`,
			);
			return 1;
		}

		if (verdict.kind === 'hold') {
			return holdPrompt(
				key,
				before,
				holdPlan(decision.prompt, entry, verdict.reason),
				deps,
				log,
			);
		}

		// The check takes seconds, and the key must answer the prompt it
		// judged, not one that replaced it meanwhile.
		const judged = await readReport(key, deps);
		if (isNotAsked(judged)) return reportNotAsked(judged, deps);
		if (promptShown(judged) !== promptShown(before)) {
			await log({...entry, detail: 'the prompt changed during the check'});
			deps.err(
				`${key}'s prompt changed while its command was being checked; nothing was pressed`,
			);
			return 1;
		}

		if (await refuseInTextField(judged, key, entry, deps, log))
			return POLICY_REFUSED_EXIT;

		allowed = verdict.reason ?? '';
		entry.verdict = allowed ? `allowed: ${allowed}` : 'allowed';
	} else {
		// The wait for Claude's prompt record can outlast the prompt it was for.
		const current = await readReport(key, deps);
		if (isNotAsked(current)) return reportNotAsked(current, deps);
		if (promptShown(current) !== promptShown(before)) {
			deps.err(
				`${key}'s prompt changed before it was answered; nothing was pressed`,
			);
			return 1;
		}

		if (
			command.options[0] !== undefined &&
			(await refuseInTextField(current, key, entry, deps, log))
		)
			return POLICY_REFUSED_EXIT;

		// promptShown excludes `selected`, so recheck the cursor on plan
		// approvals in case it moved onto the feedback row before pressing.
		if (
			current.permission?.kind === 'plan_approval' &&
			!command.force &&
			command.options[0] !== undefined
		) {
			const selected = current.permission.options.find(
				candidate => candidate.selected,
			);
			if (selected?.kind === 'other') {
				deps.err(
					`The cursor on ${key}'s plan approval moved onto "${selected.label}"; nothing was pressed`,
				);
				return POLICY_REFUSED_EXIT;
			}
		}
	}

	const grant = grantByApi(before, command.options[0]);
	if (grant) {
		const sent = grant === 'once' ? 'allow once' : 'deny';
		const answered = await replyThroughAgent(
			key,
			before.prompt!,
			{kind: 'approval', grant},
			{...entry, sent},
			deps,
			log,
		);
		if (!answered) return 1;
		await applyHold(decision, key, deps, holds, log);
		deps.out(
			`Answered ${key} through ${throughName(before.prompt!)}: ${sent}${allowed === undefined ? '' : ` (${entry.verdict})`}`,
		);
		return 0;
	}

	const denyingSubagent =
		before.permission?.subagentBanner !== undefined &&
		command.options[0] !== undefined &&
		before.permission.options.find(
			option => option.number === command.options[0],
		)?.kind === 'deny';
	const shown = entry.sent ?? keysShown(pressed);
	const outcome = await pressAndSettle(
		key,
		before,
		{
			keys: pressed,
			option: before.state === 'permission' ? command.options[0] : undefined,
			denyingSubagent,
		},
		deps,
	);
	if (!outcome.ok) {
		if (outcome.detail) await log({...entry, detail: outcome.detail});
		deps.err(outcome.message);
		return 1;
	}

	await log(entry);
	await applyHold(decision, key, deps, holds, log);
	deps.out(
		allowed === undefined
			? `Pressed ${shown} in ${key}`
			: `Pressed ${shown} in ${key} (${entry.verdict})`,
	);
	return 0;
}

/** Only once the answer is taken, so a failed one keeps the approval. */
async function applyHold(
	decision: AnswerDecision,
	key: string,
	deps: SuperviseDeps,
	holds: ReturnType<SuperviseDeps['holds']>,
	log: (entry: SuperviseEntry) => Promise<void>,
): Promise<void> {
	const used = decision.kind === 'press' ? decision.hold : undefined;
	if (!used) return;
	await holds.save(resolveHold(used, 'used', deps.now()));
	await log({action: 'hold_use', key, hold: used.id, command: used.command});
}

async function runLocked(
	key: string,
	deps: SuperviseDeps,
	task: () => Promise<number>,
): Promise<number> {
	const result = await deps.withAnswerLock(key, task);
	if (result === 'busy') {
		deps.err(
			`Another answer or tab read for ${key} is already running; nothing was pressed. Wait for it to finish before trying again`,
		);
		return 1;
	}

	return result;
}

async function execute(
	command: Exclude<SuperviseCommand, {verb: 'help'}>,
	deps: SuperviseDeps,
): Promise<number> {
	const log = async (entry: SuperviseEntry, caller = deps.caller) =>
		(deps.log ?? recordSupervision)(
			deps.repo(),
			callerLabel(caller),
			entry,
			deps.now(),
		);
	switch (command.verb) {
		case 'screen': {
			const key = await deps.resolveKey(command.key);
			const lines = command.companion
				? companionLines(
						await readCompanionPane(
							deps.runtime.companionPanes,
							{repo: deps.repo(), key},
							{pane: command.pane, lines: command.lines},
						),
					)
				: await agentLines(key, command.lines, deps);
			if (isNotAsked(lines)) return reportNotAsked(lines, deps);
			if (!lines) {
				deps.err(`No agent session for ${key}`);
				return 1;
			}

			const shown = lines
				.map(line => line.trimEnd())
				.slice(-command.lines)
				.join('\n')
				.trim();
			deps.out(paneText(shown));
			return 0;
		}

		case 'state': {
			const key = await deps.resolveKey(command.key);
			const run = async (): Promise<number> => {
				const read = await readReport(key, deps);
				if (isNotAsked(read)) return reportNotAsked(read, deps);
				const report = withDeferredSchedules(read, deps.store().list());
				const tabs = command.tabs
					? await readQuestionTabs(key, report, deps)
					: undefined;
				if (isNotAsked(tabs)) return reportNotAsked(tabs, deps);
				deps.out(
					command.json
						? reportJson(
								tabs
									? {
											...report,
											// Without styles only the walk finds the step shown.
											question: {...report.question!, step: tabs.start},
											tabs: tabs.tabs,
										}
									: report,
							)
						: [
								formatState(report),
								...(tabs && tabs.tabs.length > 1
									? [
											formatQuestionTabs(
												report.question!.tabs,
												tabs.tabs,
												tabs.start,
											),
										]
									: []),
							].join('\n'),
				);
				return 0;
			};

			if (!command.tabs) return run();
			return runLocked(key, deps, run);
		}

		case 'wait': {
			const key = await deps.resolveKey(command.key);
			const report = await waitFor(command, key, deps);
			if (isNotAsked(report)) return reportNotAsked(report, deps);
			deps.out(
				command.json
					? reportJson(report)
					: `${report.timedOut ? 'Still ' : ''}${formatState(report)}\n\n${paneText(report.screen)}`,
			);
			return 0;
		}

		case 'watch': {
			const result = await watchSpaces(command, deps);
			if (isNotAsked(result)) return reportNotAsked(result, deps);
			for (const change of result.changes) {
				await log({
					action: 'watch',
					key: change.key,
					detail: `${change.from ?? 'new'} -> ${change.to}`,
				});
			}

			deps.out(
				command.json
					? JSON.stringify(result)
					: result.result === 'timed_out'
						? `Timed out after ${command.timeoutSeconds}s: no watched space changed\nCursor: ${result.cursor}`
						: [
								...result.changes.map(change => formatChange(change)),
								`Cursor: ${result.cursor}`,
							].join('\n'),
			);
			return 0;
		}

		case 'answer': {
			const key = await deps.resolveKey(command.key);
			const refused = await refuseSettle(
				[key],
				maySettle,
				isUnfinishedRelay,
				deps,
			);
			if (refused !== null) return refused;
			return runLocked(key, deps, async () => {
				const before = await readReport(key, deps);
				if (isNotAsked(before)) return reportNotAsked(before, deps);
				const relay = await claimRelay(key, before, deps);
				if (relay === 'refused') return 1;
				try {
					return await answerSpace(command, key, before, deps, log);
				} finally {
					if (relay) await releaseRelay(relay, deps);
				}
			});
		}

		case 'relay': {
			const keys = [
				...new Set(
					await Promise.all(
						command.keys.map(async key => deps.resolveKey(key)),
					),
				),
			];
			const refused = await refuseSettle(keys, mayRelay, isOpenRelay, deps);
			if (refused !== null) return refused;
			return relayQuestions(keys, deps, log);
		}

		case 'relay-watch': {
			// One `relay` call records a whole group, so its relays share a relayer.
			const [relay] = deps.relays().group(command.group);
			if (relay) {
				const stopFollowing = deps.followConfig();
				try {
					await watchRelayGroup(
						relayWatchDeps(command.group, relay.relayer, deps),
					);
				} finally {
					stopFollowing();
				}
			}

			return 0;
		}

		case 'wake': {
			const caller = await callerOf(deps);
			if (caller.kind !== 'space') {
				throw new SuperviseUsageError(
					'watch --wake wakes the agent of the space it runs in; run it from a space',
				);
			}

			const stopFollowing = deps.followConfig();
			try {
				await wakeSupervisor(
					caller.key,
					wakeDeps(command.since, caller.key, deps),
				);
			} finally {
				stopFollowing();
			}

			return 0;
		}

		case 'queue': {
			const key = await deps.resolveKey(command.key);
			const text = command.text ?? (await deps.readStdin());
			if (!text)
				throw new SuperviseUsageError(
					'queue needs text, as an argument or on stdin',
				);
			// Queued text waits for a send that an unreachable runtime never makes.
			const read = await readState(key, deps, {quota: 'never'});
			if (read.kind === 'unavailable')
				return reportNotAsked(notAsked(key, read), deps);
			await deps.store().queue(key, text);
			await log({action: 'queue', key, sent: text});
			deps.out(`Queued for ${key}'s next scheduled send`);
			return 0;
		}

		case 'message': {
			const key = await deps.resolveKey(command.key);
			const text = command.text ?? (await deps.readStdin());
			if (!text)
				throw new SuperviseUsageError(
					'message needs text, as an argument or on stdin',
				);
			const from = await deps.resolveKey(command.from);
			const sender = await deps.messageSender(from);
			const body = formatSpaceMessage(sender, text);
			const outcome = await notifySpace(key, body, sender, deps);
			if (isNotAsked(outcome)) return reportNotAsked(outcome, deps);
			// A Codex caller's environment names no space, so the log takes the
			// sender the message is tagged with.
			await log(
				{
					action: 'message',
					key,
					sent: body,
					detail: messageDetail(outcome),
				},
				{kind: 'space', key: from},
			);
			const problem = messageProblem(outcome, key);
			if (problem) {
				deps.err(problem);
				return 1;
			}

			deps.out(
				outcome.kind === 'delivered'
					? `Delivered to ${key} through ${outcome.channel}`
					: `Typed into ${key}'s input box and sent`,
			);
			return 0;
		}

		case 'reparent': {
			const keys = [
				...new Set(
					await Promise.all(
						command.keys.map(async key => deps.resolveKey(key)),
					),
				),
			];
			const to =
				command.parent === null ? null : await deps.resolveKey(command.parent);
			const caller = await callerOf(deps);
			const moved = await moveSpaces({caller, keys, to}, deps.moves());
			if (moved.kind === 'unreadable')
				return reportNotAsked(
					{
						kind: 'unavailable',
						what: 'the state database',
						reason: String(moved.error),
					},
					deps,
				);
			if (moved.kind === 'refused') {
				deps.err(
					`${moved.refusals
						.map(({key, reason}) => {
							const why = describeMoveRefusal(reason, {key, to});
							return key === null ? why : `${key}: ${why}`;
						})
						.join('\n')}. Nothing was moved`,
				);
				return 1;
			}

			for (const outcome of moved.outcomes) {
				if (outcome.kind === 'failed')
					deps.err(describeMoveOutcome(outcome, to));
				else deps.out(describeMoveOutcome(outcome, to));
				const detail = moveLogDetail(outcome, to);
				if (detail) await log({action: 'reparent', key: outcome.key, detail});
			}

			await sendMoveNotes(moved, caller, deps);
			return moved.outcomes.some(outcome => outcome.kind === 'failed') ? 1 : 0;
		}

		case 'schedule': {
			const key = await deps.resolveKey(command.key);
			const job = await newJob(key, command.request, deps);
			if (isNotAsked(job)) return reportNotAsked(job, deps);
			await deps.store().save(job);
			try {
				await deps.timers().create(job, timerWhen(job));
			} catch (error) {
				await deps.store().delete(job.id);
				throw error;
			}

			await log({action: 'schedule', key, detail: describeJob(job)});
			deps.out(`Scheduled ${describeJob(job)}`);
			return 0;
		}

		case 'fire': {
			const job = deps.store().load(command.id);
			if (!job) {
				deps.err(`No scheduled job ${command.id}`);
				return 1;
			}

			const caller: Caller = {kind: 'timer', id: job.id};
			// Removed only after the log line is written: on macOS, booting out
			// the job that fired ends this process.
			const retired: Job[] = [];
			let lastState: AgentState | null = null;
			const result: FireResult = await fireJob(job, {
				store: deps.store(),
				now: deps.now(),
				async readState(key) {
					const read = await readState(key, deps, {
						quota: job.kind === 'after_limit' ? 'always' : 'on_notice',
					});
					lastState = read.kind === 'report' ? read.report.state : null;
					return read;
				},
				async send(key, text) {
					const outcome = await deps.send(key, text);
					await log({action: 'send', key, sent: text, detail: outcome}, caller);
					return outcome;
				},
				async dismissDialog(key, report) {
					const outcome = await deps.sendKeys(key, [named('Escape')]);
					const label =
						report.agyDialog === 'quota_panel'
							? 'closed Models & Quota panel'
							: 'kept the current model';
					await log(
						{
							action: 'answer',
							key,
							sent: 'Escape',
							detail: `${label}: ${outcome}`,
						},
						caller,
					);
					await deps.sleep(MODEL_SWITCH_SETTLE_MS);
				},
				async createTimer(next) {
					await deps.timers().create(next, timerWhen(next));
				},
				async removeTimer(done) {
					retired.push(done);
				},
			});
			const next = deps.store().load(job.id);
			const fireDetail =
				next && next.kind !== 'keep_going'
					? next.deferReason
						? `${result} (${next.deferReason}, state: ${lastState ?? 'unknown'}), next at ${next.at}`
						: `${result}, next at ${next.at}`
					: result;
			await log(
				{
					action: 'fire',
					key: job.key,
					detail: fireDetail,
				},
				caller,
			);
			for (const done of retired) await deps.timers().remove(done);
			deps.out(`${job.id}: ${result}`);
			return 0;
		}

		case 'schedules': {
			const key = command.key ? await deps.resolveKey(command.key) : undefined;
			const jobs = deps
				.store()
				.list()
				.filter(job => !key || job.key === key);
			deps.out(
				jobs.length > 0
					? jobs.map(job => describeJob(job)).join('\n')
					: 'No scheduled wake-ups',
			);
			return 0;
		}

		case 'unschedule': {
			const job = deps.store().load(command.id);
			if (!job) {
				deps.err(`No scheduled job ${command.id}`);
				return 1;
			}

			await deps.timers().remove(job);
			await deps.store().delete(job.id);
			await log({action: 'unschedule', key: job.key, detail: describeJob(job)});
			deps.out(`Cancelled ${describeJob(job)}`);
			return 0;
		}

		case 'holds': {
			const key = command.key ? await deps.resolveKey(command.key) : undefined;
			const holds = deps
				.holds()
				.list()
				.filter(
					hold =>
						(!key || hold.key === key) &&
						(command.all || hold.state === 'open'),
				);
			deps.out(
				command.json
					? JSON.stringify(holds, null, 2)
					: holds.length > 0
						? holds.map(hold => describeHold(hold)).join('\n')
						: command.all
							? 'No holds'
							: 'No open holds',
			);
			return 0;
		}

		case 'hold-resolve': {
			const caller = await callerOf(deps);
			const ruling = mayResolveHold(caller);
			if (ruling.kind === 'refused') {
				deps.err(describeHoldRefusal(ruling.reason));
				return POLICY_REFUSED_EXIT;
			}

			const store = deps.holds();
			const hold = store.load(command.id);
			if (!hold) {
				deps.err(`No hold ${command.id}`);
				return 1;
			}

			if (hold.state !== 'open') {
				deps.err(`Hold ${hold.id} is already ${hold.state}`);
				return 1;
			}

			if (
				command.resolution === 'approve' &&
				caller.kind === 'space' &&
				caller.key === hold.key
			) {
				deps.err(
					`${hold.key} can't approve its own hold; the chef decides ${hold.id}`,
				);
				return POLICY_REFUSED_EXIT;
			}

			if (command.resolution === 'approve' && !hold.approvable) {
				deps.err(
					`${hold.id} is a Codex edit or a prompt that can't be read whole, which an approval can't match; answer it in ${hold.key} or dismiss it`,
				);
				return POLICY_REFUSED_EXIT;
			}

			const state = command.resolution === 'approve' ? 'approved' : 'dismissed';
			await store.save(resolveHold(hold, state, deps.now()));
			await log({
				action:
					command.resolution === 'approve' ? 'hold_approve' : 'hold_dismiss',
				key: hold.key,
				hold: hold.id,
				command: hold.command,
			});
			deps.out(
				command.resolution === 'approve'
					? `Approved ${hold.id}: ${hold.key}'s retry of that prompt goes through once. Tell the agent to retry it`
					: `Dismissed ${hold.id}`,
			);
			return 0;
		}

		case 'panes': {
			if (!deps.railTools) return notSupported('panes', deps);
			const panes = await deps.railTools.panes();
			if (panes.kind === 'failed') {
				deps.err(panes.reason);
				return 1;
			}

			deps.out(panes.text);
			return 0;
		}

		case 'automations': {
			const stopFollowing = deps.followConfig();
			try {
				await runAutomations(automationDeps(deps));
			} finally {
				stopFollowing();
			}

			return 0;
		}

		case 'focus-log': {
			if (!deps.railTools) return notSupported('focus-log', deps);
			const logged = await deps.railTools.focusLog(command.seconds, deps.out);
			if (logged.kind === 'done') return 0;
			deps.err(logged.reason);
			return 1;
		}
	}
}

/**
 * Deliver a message to `key`'s agent as a space message from `sender`, or
 * say why the runtime could not be asked.
 */
async function notifySpace(
	key: string,
	body: string,
	sender: string,
	deps: SuperviseDeps,
): Promise<SpaceMessageOutcome | NotAsked> {
	const read = await readState(key, deps, {quota: 'never'});
	if (read.kind === 'unavailable') return notAsked(key, read);
	return deliverSpaceMessage(read.report, body, {
		channel: await deps.messageChannel(key, sender),
		send: async typed => deps.send(key, typed),
	});
}

/**
 * Tell the moved spaces and their supervisors. A note that does not arrive
 * leaves the move done: its text is printed for the caller to pass on.
 */
async function sendMoveNotes(
	moved: Extract<MoveResult, {kind: 'done'}>,
	caller: Caller,
	deps: SuperviseDeps,
): Promise<void> {
	const mover =
		caller.kind === 'space'
			? `@${await deps.messageSender(caller.key)}`
			: 'the chef';
	const reports = new Map<string, string>();
	if (deps.sousChefMode())
		for (const outcome of moved.outcomes)
			if (outcome.kind === 'moved')
				reports.set(outcome.key, await deps.reportToSousChef(outcome.key));
	const notes = moveNotes(moved.outcomes, moved, {
		caller,
		mover,
		sousChefReport: deps.sousChefMode() ? key => reports.get(key)! : null,
	});
	for (const note of notes) {
		const outcome = await notifySpace(
			note.to,
			note.body,
			PAPPARDELLE_SENDER,
			deps,
		);
		const problem = isNotAsked(outcome)
			? notAskedMessage(outcome)
			: messageProblem(outcome, note.to);
		if (problem)
			deps.err(`${problem}. Pass this on to ${note.to} yourself: ${note.body}`);
	}
}

/** What the log keeps of one key's move; null for a key nothing was written for. */
function moveLogDetail(
	outcome: MoveOutcome,
	parent: string | null,
): string | null {
	if (outcome.kind === 'unchanged') return null;
	if (outcome.kind === 'failed') {
		const {reason} = outcome;
		return reason.kind === 'changed-meanwhile' &&
			reason.trackerParent.kind === 'set'
			? `tracker parent set to ${parent} (was ${reason.trackerParent.was ?? 'none'}), link not changed`
			: null;
	}

	const {from, to, trackerParent} = outcome;
	const base = to && baseBranchOf(to);
	const where = `from ${from?.parent ?? 'no parent'} to ${to?.parent ?? 'no parent'}${base ? ` on ${base}` : ''}`;
	switch (trackerParent.kind) {
		case 'set': {
			return `${where}; tracker parent set (was ${trackerParent.was ?? 'none'})`;
		}

		case 'kept': {
			return `${where}; tracker parent kept`;
		}

		case 'untouched': {
			return where;
		}
	}
}

export async function runSuperviseCommand(
	argv: string[],
	deps: SuperviseDeps,
): Promise<number> {
	try {
		const command = parseSuperviseArgs(argv);
		if (command.verb === 'help') {
			deps.out(command.text);
			return 0;
		}

		return await execute(command, deps);
	} catch (error) {
		deps.err((error as Error).message);
		return error instanceof SuperviseUsageError ? 2 : 1;
	} finally {
		deps.stopStatusWatch();
	}
}

function messageDetail(outcome: SpaceMessageOutcome): string {
	switch (outcome.kind) {
		case 'delivered': {
			return outcome.channel;
		}

		case 'sent': {
			return outcome.fallback
				? `sent (${outcome.fallback.channel} unavailable: ${outcome.fallback.reason})`
				: 'sent';
		}

		case 'channel-failed': {
			return `${outcome.channel} failed: ${outcome.detail}`;
		}

		case 'refused': {
			return outcome.fallback
				? `${outcome.reason} (${outcome.fallback.channel} unavailable: ${outcome.fallback.reason})`
				: outcome.reason;
		}
	}
}

/** What `pappardelle message` prints when the message did not go through. */
function messageProblem(
	outcome: SpaceMessageOutcome,
	key: string,
): string | undefined {
	const retry = 'Carry on, and retry once after space_wait with until idle';
	switch (outcome.kind) {
		case 'delivered':
		case 'sent': {
			return undefined;
		}

		case 'channel-failed': {
			return `Not confirmed: ${outcome.channel} failed for ${key} (${outcome.detail}). It may still arrive, so check \`pappardelle screen ${key}\` before sending again`;
		}

		case 'refused': {
			switch (outcome.reason) {
				case 'no-session': {
					return `No agent is running in ${key}`;
				}

				case 'exited': {
					return `${key}'s agent has exited; nothing was sent`;
				}

				case 'draft': {
					return `Not sent: ${key}'s input box has text a person is writing. ${retry}`;
				}

				case 'prompt': {
					return `Not sent: ${key} is showing a permission prompt, a question or a dialog. ${retry}`;
				}

				case 'busy': {
					return `Not sent: another send to ${key} is still running. ${retry}`;
				}

				case 'no-composer': {
					return `Not sent: ${key}'s input box isn't on screen, so a person may have a dialog such as /model open. Leave it to them: carry on, and retry once in a few minutes`;
				}

				case 'unsubmitted': {
					return `Not submitted: the message is in ${key}'s input box but two Enters did not send it. Check \`pappardelle screen ${key}\` before sending again`;
				}

				case 'unconfirmed': {
					return `Not confirmed: the message was pasted into ${key}, but not seen to go through, so it may still be in its input box. Check \`pappardelle screen ${key}\` before sending again`;
				}

				case 'failed':
				case 'unavailable': {
					return `Failed to message ${key}. Check \`pappardelle screen ${key}\` before sending again`;
				}
			}
		}
	}
}
