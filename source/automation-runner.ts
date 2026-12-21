// Runs the automations of the configured partner agents: a scheduled one each
// `every` inside its window, a long-lived one for as long as its partner is
// configured, started again when it ends. What they print goes to `output`;
// what goes wrong goes to the rail as a line that stays until it is fixed.

import {Buffer} from 'node:buffer';
import {mkdir} from 'node:fs/promises';
import {createLogger} from './logger.ts';
import {listPartnerAgents} from './partner-agents.ts';
import {
	automationStateDir,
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

export type LongLivedEnd = {
	outcome: ProcessOutcome;
	/** The last lines it wrote to stderr. */
	stderrTail: string;
};

export type LongLivedRun = {
	ended: Promise<LongLivedEnd>;
	/** SIGTERM to its process group, then SIGKILL; resolves once it has ended. */
	stop(): Promise<void>;
};

export type AutomationOutput = {
	partner: string;
	automation: string;
	text: string;
};

/** When each automation's last scheduled run started, kept across restarts. */
export type LastRuns = {
	get(partner: string, automation: string): number | undefined;
	set(partner: string, automation: string, at: number): void;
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
	lastRuns: LastRuns;
	home?: string;
};

type Running = {
	partner: string;
	automation: PartnerAutomation;
	/** What the definition was, to tell an edit from no change. */
	definition: string;
	/** The rail line raised for it, until it runs well again. */
	raised: string | null;
	stopping: boolean;
} & (
	| {kind: 'scheduled'; dueAt: number; run: AbortController | null}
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

const SPACE_VARIABLES = new Set([
	'TMUX',
	'TMUX_PANE',
	'REX_BLOCK',
	'PAPPARDELLE_SPACE',
	'PAPPARDELLE_REPO',
]);

/** The variables an automation's script runs with. */
export function scriptEnv(
	base: NodeJS.ProcessEnv,
	spec: {
		repoName: string;
		partner: string;
		automation: string;
		stateDir: string;
	},
): NodeJS.ProcessEnv {
	// The child runs in the rail's pane, and a script is in no space: these
	// would point its tmux or pappardelle calls at the rail or at a space.
	const env = Object.fromEntries(
		Object.entries(base).filter(([name]) => !SPACE_VARIABLES.has(name)),
	);
	return {
		...env,
		PAPPARDELLE_PARTNER: spec.partner,
		PAPPARDELLE_AUTOMATION: spec.automation,
		PAPPARDELLE_AUTOMATION_STATE_DIR: spec.stateDir,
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

function lastLine(text: string): string {
	return text.trim().split('\n').at(-1)?.trim() ?? '';
}

export class AutomationRunner {
	private readonly running = new Map<string, Running>();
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
		if (!config) return;
		const wanted = new Map<
			string,
			{partner: string; automation: PartnerAutomation}
		>();
		for (const partner of listPartnerAgents(config))
			for (const raw of partner.automations ?? []) {
				const automation = parseAutomation(raw);
				wanted.set(automationKey(partner.name, automation.name), {
					partner: partner.name,
					automation,
				});
			}

		for (const [key, entry] of this.running) {
			const next = wanted.get(key);
			if (next && JSON.stringify(next.automation) === entry.definition)
				continue;
			void this.stopOne(key, entry);
		}

		for (const [key, next] of wanted)
			if (!this.running.has(key)) this.add(key, next.partner, next.automation);
		this.tick();
	}

	/** Stops every automation and resolves once their scripts have ended. */
	async stop(): Promise<void> {
		clearInterval(this.heartbeat);
		this.heartbeat = undefined;
		await Promise.all(
			[...this.running].map(async ([key, entry]) => this.stopOne(key, entry)),
		);
	}

	/** Starts what is due. */
	tick(): void {
		const now = this.deps.now();
		for (const entry of this.running.values()) {
			if (entry.stopping) continue;
			if (entry.kind === 'long-lived') {
				if (!entry.run && entry.restartAt !== null && now >= entry.restartAt)
					this.startLongLived(entry);
				continue;
			}

			if (now < entry.dueAt) continue;
			if (entry.run) {
				log.info(
					`${entry.partner}/${entry.automation.name} is still running; skipped a run`,
				);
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
			void this.runScheduled(entry, now);
		}
	}

	private everyMs(entry: Running): number {
		const {schedule} = entry.automation;
		return schedule.kind === 'scheduled' ? schedule.everySeconds * 1000 : 0;
	}

	private add(
		key: string,
		partner: string,
		automation: PartnerAutomation,
	): void {
		const base = {
			partner,
			automation,
			definition: JSON.stringify(automation),
			raised: null,
			stopping: false,
		};
		if (automation.schedule.kind === 'scheduled') {
			const last = this.deps.lastRuns.get(partner, automation.name);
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

	private async stopOne(key: string, entry: Running): Promise<void> {
		entry.stopping = true;
		if (this.running.get(key) === entry) this.running.delete(key);
		this.setRaised(entry, null);
		if (entry.kind === 'scheduled') entry.run?.abort();
		else await entry.run?.stop();
	}

	private setRaised(entry: Running, line: string | null): void {
		if (entry.raised === line) return;
		if (entry.raised) this.deps.dismiss(entry.raised);
		entry.raised = line;
		if (line) this.deps.raise(line);
	}

	private async spec(entry: Running): Promise<ScriptSpec> {
		const stateDir = automationStateDir(
			this.deps.repoName,
			entry.partner,
			entry.automation.name,
			this.deps.home,
		);
		await mkdir(stateDir, {recursive: true});
		return {
			partner: entry.partner,
			automation: entry.automation,
			cwd: this.deps.mainRoot,
			env: scriptEnv(this.deps.baseEnv, {
				repoName: this.deps.repoName,
				partner: entry.partner,
				automation: entry.automation.name,
				stateDir,
			}),
		};
	}

	private async runScheduled(
		entry: Extract<Running, {kind: 'scheduled'}>,
		now: number,
	): Promise<void> {
		const every = this.everyMs(entry);
		entry.dueAt = now + every;
		const run = new AbortController();
		entry.run = run;
		this.deps.lastRuns.set(entry.partner, entry.automation.name, now);
		const name = `${entry.partner}/${entry.automation.name}`;
		let outcome: ProcessOutcome;
		try {
			outcome = await this.deps.runScheduled(
				await this.spec(entry),
				Math.max(every, MIN_RUN_TIMEOUT_MS),
				run.signal,
			);
		} catch (error) {
			outcome = {kind: 'spawn-failed', error: error as Error};
		} finally {
			if (entry.run === run) entry.run = null;
		}

		if (entry.stopping) return;
		if ('stderr' in outcome && outcome.stderr.trim())
			log.info(`${name} stderr: ${outcome.stderr.trim()}`);
		if (outcome.kind === 'exited' && outcome.code === 0) {
			this.setRaised(entry, null);
			const text = outcome.stdout.trim();
			if (text)
				this.deps.output({
					partner: entry.partner,
					automation: entry.automation.name,
					text: cutOutput(text),
				});
			return;
		}

		const why = describe(outcome);
		const detail = 'stderr' in outcome ? lastLine(outcome.stderr) : '';
		log.warn(`${name} failed: ${why}${detail ? `: ${detail}` : ''}`);
		this.setRaised(
			entry,
			`${entry.partner}: automation ${entry.automation.name} failed (${why})${detail ? `: ${detail}` : ''}`,
		);
	}

	private startLongLived(entry: Extract<Running, {kind: 'long-lived'}>): void {
		entry.restartAt = null;
		entry.startedAt = this.deps.now();
		void this.spec(entry).then(spec => {
			if (entry.stopping) return;
			const started = this.deps.startLongLived(spec, line => {
				if (entry.stopping || !line.trim()) return;
				this.deps.output({
					partner: entry.partner,
					automation: entry.automation.name,
					text: cutOutput(line.trim()),
				});
			});
			if (!('ended' in started)) {
				this.ended(entry, {
					outcome: started,
					stderrTail: '',
				});
				return;
			}

			entry.run = started;
			void started.ended.then(end => {
				entry.run = null;
				this.ended(entry, end);
			});
		});
	}

	private ended(
		entry: Extract<Running, {kind: 'long-lived'}>,
		end: LongLivedEnd,
	): void {
		if (entry.stopping) return;
		const now = this.deps.now();
		const ran = now - entry.startedAt;
		const wait = entry.backoff.delay(ran);
		entry.restartAt = now + wait;
		const why = describe(end.outcome);
		const detail = lastLine(end.stderrTail);
		log.warn(
			`${entry.partner}/${entry.automation.name} ended after ${Math.round(ran / 1000)}s (${why}); starting it again in ${wait / 1000}s`,
		);
		// One that ends soon after it starts, even cleanly, is not doing its job:
		// a scheduled script missing `every:` looks just like this.
		this.setRaised(
			entry,
			ran < HEALTHY_RUN_MS
				? `${entry.partner}: automation ${entry.automation.name} keeps ending (${why})${detail ? `: ${detail}` : ''}`
				: null,
		);
	}
}
