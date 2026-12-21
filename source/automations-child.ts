// The process that runs a repo's automations: the TUI starts it with a pipe
// on its stdin, and it ends when that pipe closes, so it never outlives the
// TUI. One per repo runs them, whichever holds the lock; another waits.

import {Buffer} from 'node:buffer';
import {mkdir, rename, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {
	AutomationDelivery,
	DELIVERY_POLL_MS,
	type AutomationDeliveryDeps,
	type PartnerKind,
} from './automation-delivery.ts';
import type {AutomationEvent} from './automation-events.ts';
import {
	AutomationRunner,
	MAX_OUTPUT_BYTES,
	type AutomationRunnerDeps,
	type LastRuns,
	type LongLivedRun,
	type ScriptSpec,
} from './automation-runner.ts';
import type {PappardelleConfig} from './config.ts';
import {createLogger} from './logger.ts';
import {findPartnerAgent} from './partner-agents.ts';
import {processStarted} from './process-tree.ts';
import {
	KILL_GRACE_MS,
	runProcess,
	signalGroup,
	startProcess,
	textChunks,
} from './subprocess.ts';
import type {PidLock} from './tui-marker.ts';

const log = createLogger('automations');

/** How often a waiting child tries the lock another holds. */
const LOCK_RETRY_MS = 5000;
/** Kept for the rail line of a long-lived script that ends. */
const STDERR_TAIL_BYTES = 4096;
/** What a scheduled run may print before it is ended; the runner cuts what it sends far shorter. */
const RUN_OUTPUT_LIMIT_BYTES = 1024 * 1024;

export type AutomationsChildDeps = {
	tryLock: () => Promise<PidLock>;
	config: () => PappardelleConfig | null;
	observeConfig: (listener: () => void) => () => void;
	/** Calls `listener` once, when stdin closes or the process is signalled. */
	onStop: (listener: () => void) => void;
	runner: Omit<
		AutomationRunnerDeps,
		| 'output'
		| 'raise'
		| 'dismiss'
		| 'lastRuns'
		| 'runScheduled'
		| 'startLongLived'
	>;
	delivery: Omit<
		AutomationDeliveryDeps,
		'raise' | 'dismiss' | 'requestStart' | 'partnerKind' | 'now'
	>;
	lastRunsFile: string;
	/** The process groups of the scripts running, for a child that took over after this one was killed. */
	groupsFile: string;
	emit: (event: AutomationEvent) => void;
	sleep: (ms: number) => Promise<void>;
	waitForChange: (ms: number) => Promise<void>;
};

export function partnerKind(
	config: PappardelleConfig | null,
	partner: string,
): PartnerKind | null {
	const agent = config ? findPartnerAgent(config, partner) : undefined;
	if (!agent) return null;
	return agent.attach ? 'attached' : 'launched';
}

async function readRecord<T>(file: string): Promise<Record<string, T>> {
	try {
		return (await Bun.file(file).json()) as Record<string, T>;
	} catch {
		return {};
	}
}

/** Writes a JSON file whole, one write at a time, the last one winning. */
function recordWriter(file: string, what: string) {
	let writing = Promise.resolve();
	return async (content: unknown) => {
		const text = JSON.stringify(content);
		writing = writing
			.then(async () => {
				await mkdir(path.dirname(file), {recursive: true});
				const staged = `${file}.${process.pid}`;
				await writeFile(staged, text);
				await rename(staged, file);
			})
			.catch((error: unknown) => {
				log.warn(`Could not record ${what}`, error as Error);
			});
		return writing;
	};
}

/** Last run times in one JSON file, written whole on each change. */
export async function fileLastRuns(file: string): Promise<LastRuns> {
	// None recorded yet, or unreadable: every automation runs at once.
	let runs = await readRecord<number>(file);
	const write = recordWriter(file, "the automations' last runs");
	return {
		get: (partner, name) => runs[`${partner}/${name}`],
		set(partner, name, at) {
			runs = {...runs, [`${partner}/${name}`]: at};
			void write(runs);
		},
	};
}

/** A script starts in a session of its own, so its pid names its group. */
function signalScriptGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// Already gone.
	}
}

/** The process groups of running scripts, by pid, with their leaders' start times. */
export type ScriptGroups = {
	started(pid: number): void;
	ended(pid: number): void;
};

/**
 * Ends the script groups a child that was killed left running, so the
 * scripts don't run twice, then records the groups this child starts.
 */
export async function takeOverScriptGroups(
	file: string,
): Promise<ScriptGroups> {
	const left = await readRecord<string>(file);
	await Promise.all(
		Object.entries(left).map(async ([pid, started]) => {
			// A pid given to another process since is left alone.
			if ((await processStarted(Number(pid))) !== started) return;
			log.warn(
				`Ending automation script group ${pid}, left by a child that was killed`,
			);
			signalScriptGroup(Number(pid), 'SIGTERM');
			await Bun.sleep(KILL_GRACE_MS);
			signalScriptGroup(Number(pid), 'SIGKILL');
		}),
	);

	let groups: Record<string, string> = {};
	const ended = new Set<number>();
	const write = recordWriter(file, "the automations' script groups");
	await write(groups);
	return {
		started(pid) {
			void processStarted(pid).then(started => {
				if (started === undefined || ended.has(pid)) return;
				groups = {...groups, [pid]: started};
				void write(groups);
			});
		},
		ended(pid) {
			ended.add(pid);
			if (!(pid in groups)) return;
			const {[pid]: _, ...rest} = groups;
			groups = rest;
			void write(groups);
		},
	};
}

export async function runScheduledScript(
	spec: ScriptSpec,
	timeoutMs: number,
	signal: AbortSignal,
	groups: ScriptGroups,
) {
	let pid: number | undefined;
	const outcome = await runProcess('sh', ['-c', spec.automation.run], {
		cwd: spec.cwd,
		env: spec.env,
		detached: true,
		timeoutMs,
		signal,
		maxOutputBytes: RUN_OUTPUT_LIMIT_BYTES,
		onStarted(started) {
			pid = started;
			groups.started(started);
		},
	});
	if (pid !== undefined) groups.ended(pid);
	return outcome;
}

export function startLongLivedScript(
	spec: ScriptSpec,
	onLine: (line: string) => void,
	groups: ScriptGroups,
): ReturnType<AutomationRunnerDeps['startLongLived']> {
	const started = startProcess('sh', ['-c', spec.automation.run], {
		cwd: spec.cwd,
		env: spec.env,
		detached: true,
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (started.kind !== 'started') return started;
	const child = started.process;
	groups.started(child.pid);
	const readLines = async () => {
		let partial = '';
		for await (const chunk of textChunks(child.stdout)) {
			const lines = (partial + chunk).split('\n');
			partial = lines.pop()!;
			// A line that never ends is sent in pieces rather than held forever.
			if (Buffer.byteLength(partial) > MAX_OUTPUT_BYTES) {
				lines.push(partial);
				partial = '';
			}

			for (const line of lines) onLine(line);
		}

		if (partial) onLine(partial);
	};

	// Drained as it comes, or a script that writes enough of it blocks.
	const readTail = async () => {
		let tail = '';
		for await (const chunk of textChunks(child.stderr)) {
			tail = (tail + chunk).slice(-STDERR_TAIL_BYTES);
			for (const line of chunk.split('\n'))
				if (line.trim())
					log.info(
						`${spec.partner}/${spec.automation.name} stderr: ${line.trim()}`,
					);
		}

		return tail;
	};

	const lines = readLines().catch(() => undefined);
	const tail = readTail().catch(() => '');
	const ended = (async () => {
		await child.exited;
		groups.ended(child.pid);
		await lines;
		const stderrTail = await tail;
		const outcome =
			child.exitCode === null
				? {
						kind: 'signaled' as const,
						signal: child.signalCode!,
						stdout: '',
						stderr: stderrTail,
					}
				: {
						kind: 'exited' as const,
						code: child.exitCode,
						stdout: '',
						stderr: stderrTail,
					};
		return {outcome, stderrTail};
	})();
	let stopping: Promise<void> | undefined;
	return {
		ended,
		async stop() {
			stopping ??= (async () => {
				signalGroup(child, 'SIGTERM');
				const killed = setTimeout(() => {
					signalGroup(child, 'SIGKILL');
				}, KILL_GRACE_MS);
				await child.exited;
				clearTimeout(killed);
			})();
			return stopping;
		},
	} satisfies LongLivedRun;
}

/** Runs the automations until stopped, then ends their scripts and lets the lock go. */
export async function runAutomations(
	deps: AutomationsChildDeps,
): Promise<void> {
	const state = {stopped: false};
	let wake: (() => void) | undefined;
	deps.onStop(() => {
		state.stopped = true;
		wake?.();
	});
	const stoppable = async (ms: number, wait: (ms: number) => Promise<void>) =>
		Promise.race([
			wait(ms),
			new Promise<void>(resolve => {
				wake = resolve;
			}),
		]);

	let lock: PidLock = {held: false, holder: null};
	while (!state.stopped) {
		lock = await deps.tryLock();
		if (lock.held) break;
		await stoppable(LOCK_RETRY_MS, deps.sleep);
	}

	if (!lock.held) return;
	try {
		const delivery = new AutomationDelivery({
			...deps.delivery,
			now: deps.runner.now,
			partnerKind: partner => partnerKind(deps.config(), partner),
			requestStart(partner, why) {
				deps.emit({kind: 'start-partner', partner, why});
			},
			raise: line => deps.emit({kind: 'raise', line}),
			dismiss: line => deps.emit({kind: 'dismiss', line}),
		});
		const groups = await takeOverScriptGroups(deps.groupsFile);
		const runner = new AutomationRunner({
			...deps.runner,
			runScheduled: async (spec, timeoutMs, signal) =>
				runScheduledScript(spec, timeoutMs, signal, groups),
			startLongLived: (spec, onLine) =>
				startLongLivedScript(spec, onLine, groups),
			lastRuns: await fileLastRuns(deps.lastRunsFile),
			output: output => delivery.enqueue(output),
			raise: line => deps.emit({kind: 'raise', line}),
			dismiss: line => deps.emit({kind: 'dismiss', line}),
		});
		const follow = () => {
			const config = deps.config();
			runner.reconcile(config);
			if (config) delivery.forgetRemoved();
		};

		follow();
		const stopObserving = deps.observeConfig(follow);
		runner.start();
		try {
			while (!state.stopped) {
				await delivery.pass();
				await stoppable(DELIVERY_POLL_MS, deps.waitForChange);
			}
		} finally {
			stopObserving();
			await runner.stop();
		}
	} finally {
		await lock.release();
	}
}
