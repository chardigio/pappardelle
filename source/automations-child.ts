// The process that runs a repo's automations: the TUI starts it with a pipe
// on its stdin, and it ends when that pipe closes, so it never outlives the
// TUI. One per repo runs them, whichever holds the lock; another waits.

import {Buffer} from 'node:buffer';
import {
	AutomationDelivery,
	DELIVERY_POLL_MS,
	type AutomationDeliveryDeps,
	type PartnerKind,
} from './automation-delivery.ts';
import type {AutomationEvent} from './automation-events.ts';
import {takeOverScriptGroups, type ScriptGroups} from './automation-groups.ts';
import {keepRecord, type AutomationRecordsDao} from './automation-records.ts';
import {
	automationKey,
	AutomationRunner,
	MAX_OUTPUT_BYTES,
	type AutomationRunnerDeps,
	type LongLivedRun,
	type ScriptSpec,
} from './automation-runner.ts';
import type {PappardelleConfig} from './config.ts';
import {createLogger} from './logger.ts';
import {findPartnerAgent} from './partner-agents.ts';
import {
	endGroup,
	runProcess,
	startProcess,
	textChunks,
	type ProcessOutcome,
} from './subprocess.ts';
import type {PidLock} from './tui-marker.ts';

const log = createLogger('automations');

/** How often a waiting child tries the lock another holds. */
const LOCK_RETRY_MS = 5000;
/** How often a child whose records can't be opened tries them again. */
const RECORDS_RETRY_MS = 5000;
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
		| 'failures'
		| 'runScheduled'
		| 'startLongLived'
	>;
	delivery: Omit<
		AutomationDeliveryDeps,
		'raise' | 'dismiss' | 'requestStart' | 'partnerKind' | 'now'
	>;
	/**
	 * What the child before this one recorded, whichever build it was. Called
	 * once this one holds the lock, so no other still writes it.
	 */
	openRecords: () => Promise<AutomationRecordsDao>;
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

const scriptKey = (spec: ScriptSpec) =>
	automationKey(spec.partner, spec.automation.name);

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
			groups.started(started, scriptKey(spec));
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
	groups.started(child.pid, scriptKey(spec));
	const closing = new AbortController();
	const readLines = async () => {
		let partial = '';
		for await (const chunk of textChunks(child.stdout, closing.signal)) {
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
		for await (const chunk of textChunks(child.stderr, closing.signal)) {
			tail = (tail + chunk).slice(-STDERR_TAIL_BYTES);
			for (const line of chunk.split('\n'))
				if (line.trim()) log.info(`${scriptKey(spec)} stderr: ${line.trim()}`);
		}

		return tail;
	};

	const lines = readLines().catch(() => undefined);
	const tail = readTail().catch(() => '');
	let stopping: Promise<void> | undefined;
	const ended = (async (): Promise<ProcessOutcome> => {
		await child.exited;
		await lines;
		const stderr = await tail;
		await stopping;
		groups.ended(child.pid);
		return child.exitCode === null
			? {kind: 'signaled', signal: child.signalCode!, stdout: '', stderr}
			: {kind: 'exited', code: child.exitCode, stdout: '', stderr};
	})();
	return {
		ended,
		async stop() {
			stopping ??= endGroup(child.pid);
			await stopping;
			await child.exited;
			// Something that left the group can still hold the pipes.
			closing.abort();
			await ended;
		},
	} satisfies LongLivedRun;
}

async function keepRecords(records: AutomationRecordsDao) {
	return {
		groups: await takeOverScriptGroups(records.scriptGroups),
		lastRuns: keepRecord(records.lastRuns, "the automations' last runs"),
		failures: keepRecord(records.failures, "the automations' failures"),
	};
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
	// A promise of its own for each wait: racing one that lasts as long as
	// the child would keep something of every turn.
	const orStopped = async (wait: Promise<void>) => {
		if (state.stopped) return;
		await Promise.race([
			wait,
			new Promise<void>(resolve => {
				wake = resolve;
			}),
		]);
	};

	let lock: PidLock = {held: false, holder: null};
	while (!state.stopped) {
		lock = await deps.tryLock();
		if (lock.held) break;
		await orStopped(deps.sleep(LOCK_RETRY_MS));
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
		// Without them a script that still runs would be started again.
		let kept: Awaited<ReturnType<typeof keepRecords>> | undefined;
		while (!kept && !state.stopped) {
			try {
				kept = await keepRecords(await deps.openRecords());
			} catch (error) {
				log.warn(
					`Could not open the automations' records; trying again in ${RECORDS_RETRY_MS / 1000}s`,
					error as Error,
				);
				await orStopped(deps.sleep(RECORDS_RETRY_MS));
			}
		}

		// Stopped meanwhile: a due run would count as run without having run.
		if (!kept || state.stopped) return;
		const {groups, lastRuns, failures} = kept;
		const runner = new AutomationRunner({
			...deps.runner,
			runScheduled: async (spec, timeoutMs, signal) =>
				runScheduledScript(spec, timeoutMs, signal, groups),
			startLongLived: (spec, onLine) =>
				startLongLivedScript(spec, onLine, groups),
			lastRuns,
			failures,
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
				await orStopped(deps.waitForChange(DELIVERY_POLL_MS));
			}
		} finally {
			stopObserving();
			await runner.stop();
			// The child that takes the lock next reads them.
			await Promise.all([lastRuns.saved(), failures.saved(), groups.saved()]);
		}
	} finally {
		await lock.release();
	}
}
