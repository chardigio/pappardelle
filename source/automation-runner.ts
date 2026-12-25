// Runs the automations of the configured partner agents: a scheduled one each
// `every` inside its window, a long-lived one for as long as its partner is
// configured, started again when it ends. What they print goes to `output`;
// what goes wrong goes to the rail as a line that stays until it is fixed.

import {Buffer} from 'node:buffer';
import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import type {FileRecord} from './file-record.ts';
import {createLogger} from './logger.ts';
import {
	automationStateDir,
	isFirstRun,
	listPartnerAgents,
	RAN_MARKER,
} from './partner-agents.ts';
import {
	inWindow,
	parseAutomation,
	type PartnerAutomation,
} from './partner-automations.ts';
import type {PappardelleConfig} from './config.ts';
import {restartBackoff, type RestartBackoff} from './restart-backoff.ts';
import {processFailure, type ProcessOutcome} from './subprocess.ts';

type NeverStarted = Extract<
	ProcessOutcome,
	{kind: 'not-found' | 'spawn-failed'}
>;

const log = createLogger('automations');

/** How often due runs and restarts are checked, against the wall clock so a suspend can't stretch a wait. */
export const HEARTBEAT_MS = 1000;
/** What one run, or one line of a long-lived one, may send. */
export const MAX_OUTPUT_BYTES = 16 * 1024;
/** Past this a scheduled run is ended as stuck; longer than any interval it could keep up with. */
export const MIN_RUN_TIMEOUT_MS = 60_000;
/** A long-lived automation that ran this long was healthy, so its next restart waits the least. */
export const HEALTHY_RUN_MS = 60_000;
export const LONG_LIVED_BACKOFF = {
	initialMs: 1000,
	maxMs: 5 * 60_000,
	resetAfterMs: HEALTHY_RUN_MS,
};

/** One automation's script, as it is started. */
export type ScriptSpec = {
	partner: string;
	automation: PartnerAutomation;
	cwd: string;
	env: NodeJS.ProcessEnv;
};

export type LongLivedRun = {
	/** Its outcome's stderr is only the tail of what it wrote there. */
	ended: Promise<ProcessOutcome>;
	/** SIGTERM to its process group, then SIGKILL; resolves once it has ended. */
	stop(): Promise<void>;
};

export type AutomationOutput = {
	partner: string;
	automation: string;
	text: string;
};

export type AutomationRunnerDeps = {
	repoName: string;
	mainRoot: string;
	now: () => number;
	/** The environment every script starts from, with nothing of a space's in it. */
	baseEnv: NodeJS.ProcessEnv;
	runScheduled(
		spec: ScriptSpec,
		timeoutMs: number,
		signal: AbortSignal,
	): Promise<ProcessOutcome>;
	startLongLived(
		spec: ScriptSpec,
		onLine: (line: string) => void,
	): LongLivedRun | NeverStarted;
	output(output: AutomationOutput): void;
	raise(line: string): void;
	dismiss(line: string): void;
	/** When each automation's last scheduled run started, by `automationKey`, kept across restarts. */
	lastRuns: Pick<FileRecord<number>, 'get' | 'set'>;
	/** Why each failing automation failed, by `automationKey`, kept across restarts. */
	failures: Pick<FileRecord<string>, 'entries' | 'set' | 'delete'>;
	home?: string;
};

type Running = {
	key: string;
	partner: string;
	automation: PartnerAutomation;
	/** What the definition was, to tell an edit from no change. */
	definition: string;
	/** The rail line raised for it, until it runs well again. */
	raised: string | null;
	/** Whether its script is told that no run has done well yet. */
	firstRun: boolean;
	stopping: boolean;
} & (
	| {
			kind: 'scheduled';
			dueAt: number;
			run: {abort: AbortController; ended: Promise<void>} | null;
	  }
	| {
			kind: 'long-lived';
			run: LongLivedRun | null;
			startedAt: number;
			restartAt: number | null;
			backoff: RestartBackoff;
	  }
);

export function automationKey(partner: string, automation: string): string {
	return `${partner}/${automation}`;
}

/** A last run as its file holds it. */
export const parseLastRun = (value: unknown): number | undefined =>
	typeof value === 'number' ? value : undefined;

/** A failure as its file holds it. */
export const parseFailure = (value: unknown): string | undefined =>
	typeof value === 'string' ? value : undefined;

/** Output past `MAX_OUTPUT_BYTES` is cut, saying how much was left out. */
export function cutOutput(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= maxBytes) return text;
	// A cut inside a character drops its broken tail.
	const kept = bytes
		.subarray(0, maxBytes)
		.toString('utf8')
		.replace(/\uFFFD+$/, '');
	return `${kept}\n[cut: ${bytes.length - Buffer.byteLength(kept)} more bytes]`;
}

/** What of `stdout` is sent: the lines `ignore:` doesn't match, cut to size. */
export function deliveryText(
	{ignore}: Pick<PartnerAutomation, 'ignore'>,
	stdout: string,
): string {
	const kept = stdout.split('\n').filter(line => {
		// Else `$` never matches a line that ends in CRLF.
		const text = line.replace(/\r$/, '');
		return !ignore.some(pattern => pattern.test(text));
	});
	return cutOutput(kept.join('\n').trim());
}

const MAX_DETAIL_CHARS = 200;

const SPACE_VARIABLES = new Set([
	'TMUX',
	'TMUX_PANE',
	'REX_BLOCK',
	'PAPPARDELLE_SPACE',
	'PAPPARDELLE_REPO',
]);

const FIRST_RUN_VARIABLE = 'PAPPARDELLE_AUTOMATION_FIRST_RUN';

/** The variables an automation's script runs with. */
export function scriptEnv(
	base: NodeJS.ProcessEnv,
	spec: {
		partner: string;
		automation: string;
		stateDir: string;
		firstRun: boolean;
	},
): NodeJS.ProcessEnv {
	// The child runs in the rail's pane, and a script is in no space: these
	// would point its tmux or pappardelle calls at the rail or at a space. A
	// first-run flag exported to try a script by hand would make every run one.
	const env = Object.fromEntries(
		Object.entries(base).filter(
			([name]) => !SPACE_VARIABLES.has(name) && name !== FIRST_RUN_VARIABLE,
		),
	);
	return {
		...env,
		PAPPARDELLE_PARTNER: spec.partner,
		PAPPARDELLE_AUTOMATION: spec.automation,
		PAPPARDELLE_AUTOMATION_STATE_DIR: spec.stateDir,
		...(spec.firstRun ? {[FIRST_RUN_VARIABLE]: '1'} : {}),
		// Python holds what it prints to a pipe until a buffer fills.
		PYTHONUNBUFFERED: '1',
	};
}

function describe(outcome: ProcessOutcome): string {
	switch (outcome.kind) {
		case 'exited': {
			return `exit ${outcome.code}`;
		}

		case 'signaled': {
			return `ended by ${outcome.signal}`;
		}

		case 'timed-out': {
			return `timed out after ${Math.round(outcome.timeoutMs / 1000)}s`;
		}

		case 'output-too-large': {
			return `printed too much on ${outcome.stream}`;
		}

		case 'not-found':
		case 'spawn-failed': {
			return `could not start: ${processFailure(outcome)}`;
		}
	}
}

/**
 * `: ` and the last line of what `outcome` wrote to stderr, short enough for
 * the rail and with no colours or other control characters, or nothing.
 */
function stderrDetail(outcome: ProcessOutcome): string {
	if (!('stderr' in outcome)) return '';
	const line = stripVTControlCharacters(outcome.stderr)
		.split(/[\r\n]/)
		.map(line => line.replaceAll(/\p{Cc}+/gu, ' ').trim())
		.findLast(line => line !== '');
	if (!line) return '';
	return line.length > MAX_DETAIL_CHARS
		? `: ${line.slice(0, MAX_DETAIL_CHARS)}...`
		: `: ${line}`;
}

/** Why a run failed, on one line, such as `exit 2: 401 Unauthorized`. */
export function failureText(outcome: ProcessOutcome): string {
	return `${describe(outcome)}${stderrDetail(outcome)}`;
}

/** How long a scheduled run may take before it is ended as stuck. */
export function runTimeoutMs(everyMs: number): number {
	return Math.max(everyMs, MIN_RUN_TIMEOUT_MS);
}

export class AutomationRunner {
	private readonly running = new Map<string, Running>();
	/** The stops still going, by key: a replacement waits for the script it replaces. */
	private readonly ending = new Map<string, Promise<void>>();
	private config: PappardelleConfig | null = null;
	private stopped = false;
	private heartbeat: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly deps: AutomationRunnerDeps) {}

	/** Checks due runs and restarts every `HEARTBEAT_MS` until stopped. */
	start(): void {
		this.heartbeat ??= setInterval(() => {
			this.tick();
		}, HEARTBEAT_MS);
	}

	/**
	 * Starts the automations a partner gained, stops the ones it lost, and
	 * restarts the ones whose definition changed. A config that couldn't be
	 * read changes nothing.
	 */
	reconcile(config: PappardelleConfig | null): void {
		if (!config || this.stopped) return;
		this.config = config;
		const wanted = new Map<
			string,
			{partner: string; automation: PartnerAutomation; definition: string}
		>();
		for (const partner of listPartnerAgents(config))
			for (const raw of partner.automations ?? []) {
				const automation = parseAutomation(raw);
				wanted.set(automationKey(partner.name, automation.name), {
					partner: partner.name,
					automation,
					definition: JSON.stringify(raw),
				});
			}

		for (const [key, entry] of this.running) {
			const next = wanted.get(key);
			if (next?.definition === entry.definition) continue;
			this.stopOne(entry);
			this.deps.failures.delete(key);
		}

		// Removed while no TUI ran.
		for (const [key] of this.deps.failures.entries())
			if (!wanted.has(key)) this.deps.failures.delete(key);

		for (const [key, next] of wanted)
			if (!this.running.has(key) && !this.ending.has(key)) this.add(key, next);
		this.tick();
	}

	/** Stops every automation and resolves once their scripts have ended. */
	async stop(): Promise<void> {
		this.stopped = true;
		clearInterval(this.heartbeat);
		this.heartbeat = undefined;
		for (const entry of this.running.values()) this.stopOne(entry);
		await Promise.all(this.ending.values());
	}

	tick(): void {
		const now = this.deps.now();
		for (const entry of this.running.values()) {
			if (entry.stopping) continue;
			if (entry.kind === 'long-lived') {
				if (entry.run && now - entry.startedAt >= HEALTHY_RUN_MS)
					this.didWell(entry);
				if (!entry.run && entry.restartAt !== null && now >= entry.restartAt)
					void this.startLongLived(entry);
				continue;
			}

			if (now < entry.dueAt) continue;
			if (entry.run) {
				log.info(`${entry.key} is still running; skipped a run`);
				entry.dueAt = now + this.everyMs(entry);
				continue;
			}

			const {schedule} = entry.automation;
			// Waits for the window to open, then runs at once.
			if (
				schedule.kind === 'scheduled' &&
				schedule.window &&
				!inWindow(schedule.window, new Date(now))
			)
				continue;
			const abort = new AbortController();
			entry.run = {abort, ended: this.runScheduled(entry, now, abort.signal)};
		}
	}

	private everyMs(entry: Running): number {
		const {schedule} = entry.automation;
		return schedule.kind === 'scheduled' ? schedule.everySeconds * 1000 : 0;
	}

	private add(
		key: string,
		wanted: Pick<Running, 'partner' | 'automation' | 'definition'>,
	): void {
		const {automation} = wanted;
		const base = {
			...wanted,
			key,
			raised: null,
			firstRun: false,
			stopping: false,
		};
		if (automation.schedule.kind === 'scheduled') {
			const last = this.deps.lastRuns.get(key);
			const every = automation.schedule.everySeconds * 1000;
			this.running.set(key, {
				...base,
				kind: 'scheduled',
				dueAt: last === undefined ? this.deps.now() : last + every,
				run: null,
			});
			return;
		}

		const entry: Running = {
			...base,
			kind: 'long-lived',
			run: null,
			startedAt: 0,
			restartAt: this.deps.now(),
			backoff: restartBackoff(LONG_LIVED_BACKOFF),
		};
		this.running.set(key, entry);
	}

	private stopOne(entry: Running): void {
		entry.stopping = true;
		this.running.delete(entry.key);
		this.setRaised(entry, null);
		const end = async () => {
			if (entry.kind === 'scheduled') {
				entry.run?.abort.abort();
				await entry.run?.ended;
			} else {
				await entry.run?.stop();
			}

			this.ending.delete(entry.key);
			this.reconcile(this.config);
		};

		this.ending.set(entry.key, end());
	}

	private setRaised(entry: Running, line: string | null): void {
		if (entry.raised === line) return;
		if (entry.raised) this.deps.dismiss(entry.raised);
		entry.raised = line;
		if (line) this.deps.raise(line);
	}

	/** Takes down what an earlier failure left, from the last TUI's runs too. */
	private didWell(entry: Running): void {
		this.setRaised(entry, null);
		this.deps.failures.delete(entry.key);
		if (!entry.firstRun) return;
		entry.firstRun = false;
		Bun.write(path.join(this.stateDir(entry), RAN_MARKER), '').catch(
			(error: unknown) => {
				log.warn(`Could not record that ${entry.key} has run`, error as Error);
			},
		);
	}

	private fail(entry: Running, verb: string, outcome: ProcessOutcome): void {
		this.deps.failures.set(entry.key, failureText(outcome));
		this.setRaised(
			entry,
			`${entry.partner}: automation ${entry.automation.name} ${verb} (${describe(outcome)})${stderrDetail(outcome)}`,
		);
	}

	private stateDir(entry: Running): string {
		return automationStateDir(
			this.deps.repoName,
			entry.partner,
			entry.automation.name,
			this.deps.home,
		);
	}

	private async spec(entry: Running): Promise<ScriptSpec> {
		const stateDir = this.stateDir(entry);
		await mkdir(stateDir, {recursive: true});
		entry.firstRun = await isFirstRun(stateDir);
		return {
			partner: entry.partner,
			automation: entry.automation,
			cwd: this.deps.mainRoot,
			env: scriptEnv(this.deps.baseEnv, {
				partner: entry.partner,
				automation: entry.automation.name,
				stateDir,
				firstRun: entry.firstRun,
			}),
		};
	}

	private async runScheduled(
		entry: Extract<Running, {kind: 'scheduled'}>,
		now: number,
		signal: AbortSignal,
	): Promise<void> {
		const every = this.everyMs(entry);
		entry.dueAt = now + every;
		this.deps.lastRuns.set(entry.key, now);
		let outcome: ProcessOutcome;
		try {
			outcome = await this.deps.runScheduled(
				await this.spec(entry),
				runTimeoutMs(every),
				signal,
			);
		} catch (error) {
			outcome = {kind: 'spawn-failed', error: error as Error};
		} finally {
			entry.run = null;
		}

		if (entry.stopping) return;
		if ('stderr' in outcome && outcome.stderr.trim())
			log.info(`${entry.key} stderr: ${outcome.stderr.trim()}`);
		if (outcome.kind === 'exited' && outcome.code === 0) {
			this.didWell(entry);
			this.output(entry, outcome.stdout);
			return;
		}

		log.warn(`${entry.key} failed: ${failureText(outcome)}`);
		this.fail(entry, 'failed', outcome);
	}

	private output(entry: Running, stdout: string): void {
		const text = deliveryText(entry.automation, stdout);
		if (text)
			this.deps.output({
				partner: entry.partner,
				automation: entry.automation.name,
				text,
			});
	}

	private async startLongLived(
		entry: Extract<Running, {kind: 'long-lived'}>,
	): Promise<void> {
		entry.restartAt = null;
		entry.startedAt = this.deps.now();
		let started: LongLivedRun | NeverStarted;
		try {
			const spec = await this.spec(entry);
			if (entry.stopping) return;
			started = this.deps.startLongLived(spec, line => {
				if (!entry.stopping) this.output(entry, line);
			});
		} catch (error) {
			started = {kind: 'spawn-failed', error: error as Error};
		}

		if (!('ended' in started)) {
			this.ended(entry, started);
			return;
		}

		entry.run = started;
		const outcome = await started.ended;
		entry.run = null;
		this.ended(entry, outcome);
	}

	private ended(
		entry: Extract<Running, {kind: 'long-lived'}>,
		outcome: ProcessOutcome,
	): void {
		if (entry.stopping) return;
		const now = this.deps.now();
		const ran = now - entry.startedAt;
		const wait = entry.backoff.delay(ran);
		entry.restartAt = now + wait;
		log.warn(
			`${entry.key} ended after ${Math.round(ran / 1000)}s (${describe(outcome)}); starting it again in ${wait / 1000}s`,
		);
		if (ran >= HEALTHY_RUN_MS) {
			this.didWell(entry);
			return;
		}

		// One that ends soon after it starts, even cleanly, is not doing its job:
		// a scheduled script missing `every:` looks just like this.
		this.fail(entry, 'keeps ending', outcome);
	}
}
