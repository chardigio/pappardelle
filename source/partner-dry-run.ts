// `pappardelle partner dry-run`: runs a partner's automation once by hand and
// prints what would be sent to the partner, sending nothing.

import {
	cp,
	lstat,
	mkdtemp,
	readlink,
	rm,
	symlink,
	unlink,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {ScriptGroups} from './automation-groups.ts';
import {
	deliveryText,
	failureText,
	runTimeoutMs,
	scriptEnv,
	type ScriptSpec,
} from './automation-runner.ts';
import {runScheduledScript, startLongLivedScript} from './automations-child.ts';
import {
	automationStateDir,
	isFirstRun,
	type PartnerAgent,
} from './partner-agents.ts';
import {parseAutomation, type AutomationConfig} from './partner-automations.ts';
import {pathExists} from './path-exists.ts';
import {succeeded, type ProcessOutcome} from './subprocess.ts';

export type DryRunDeps = {
	repoName: string;
	mainRoot: string;
	/** The caller's environment: the TUI's own isn't known here. */
	env: NodeJS.ProcessEnv;
	/** How long a long-lived automation runs. */
	forMs: number;
	/** Calls `listener` when the process is told to end. */
	onStop: (listener: () => void) => void;
	out: (text: string) => void;
	err: (text: string) => void;
	home?: string;
};

/** The recorded groups are the automations child's, which would end one it didn't start. */
const UNRECORDED: ScriptGroups = {
	started() {},
	ended() {},
	async written() {},
};

/** A socket or a pipe the running script made there can't be copied, and the copy's script makes its own. */
async function copyState(from: string, to: string): Promise<void> {
	const links: string[] = [];
	await cp(from, to, {
		recursive: true,
		async filter(source, destination) {
			const stat = await lstat(source);
			if (stat.isSymbolicLink()) links.push(destination);
			return !stat.isSocket() && !stat.isFIFO();
		},
	});
	// The copied links lead where the originals do, so one that leads into
	// `from` would let the script write there.
	for (const link of links) {
		const target = path.relative(from, await readlink(link));
		if (target.split(path.sep)[0] === '..') continue;
		await unlink(link);
		await symlink(path.join(to, target), link);
	}
}

/** Exit codes: 0 when the script did well or was stopped, else 1. */
export async function dryRunAutomation(
	partner: Pick<PartnerAgent, 'name'>,
	config: AutomationConfig,
	deps: DryRunDeps,
): Promise<number> {
	const automation = parseAutomation(config);
	const stopping = new AbortController();
	deps.onStop(() => {
		stopping.abort();
	});
	// A copy, so a script that remembers what it reported still reports it
	// when it runs for real.
	const stateDir = await mkdtemp(path.join(tmpdir(), 'pappardelle-dry-run-'));
	try {
		const kept = automationStateDir(
			deps.repoName,
			partner.name,
			automation.name,
			deps.home,
		);
		if (await pathExists(kept)) await copyState(kept, stateDir);
		const firstRun = await isFirstRun(stateDir);
		if (firstRun)
			deps.err('No run has done well yet: PAPPARDELLE_AUTOMATION_FIRST_RUN=1');
		const spec: ScriptSpec = {
			partner: partner.name,
			automation,
			cwd: deps.mainRoot,
			env: scriptEnv(deps.env, {
				partner: partner.name,
				automation: automation.name,
				stateDir,
				firstRun,
			}),
		};
		let sent = false;
		const send = (stdout: string) => {
			const text = deliveryText(automation, stdout);
			if (!text) return;
			sent = true;
			deps.out(text);
		};

		const {schedule} = automation;
		const end =
			schedule.kind === 'long-lived'
				? AbortSignal.any([stopping.signal, AbortSignal.timeout(deps.forMs)])
				: stopping.signal;
		const outcome =
			schedule.kind === 'long-lived'
				? await runLongLived(spec, send, end)
				: await runScheduledScript(
						spec,
						runTimeoutMs(schedule.everySeconds * 1000),
						end,
						UNRECORDED,
					);
		if ('stderr' in outcome && outcome.stderr.trim())
			deps.err(outcome.stderr.trimEnd());
		if (stopping.signal.aborted) return 0;
		if (!end.aborted && !succeeded(outcome)) {
			deps.err(`${automation.name} failed: ${failureText(outcome)}`);
			return 1;
		}

		if (schedule.kind === 'scheduled' && succeeded(outcome))
			send(outcome.stdout);
		if (schedule.kind === 'long-lived' && !end.aborted)
			deps.err(
				`${automation.name} ended: with no every: it is long-lived, and started again each time it ends`,
			);
		if (!sent) deps.err('Nothing to send');
		return 0;
	} finally {
		await rm(stateDir, {recursive: true, force: true});
	}
}

async function runLongLived(
	spec: ScriptSpec,
	onLine: (line: string) => void,
	signal: AbortSignal,
): Promise<ProcessOutcome> {
	const run = startLongLivedScript(spec, onLine, UNRECORDED);
	if (!('ended' in run)) return run;
	const stop = () => {
		void run.stop();
	};

	if (signal.aborted) stop();
	else signal.addEventListener('abort', stop);
	return run.ended;
}
