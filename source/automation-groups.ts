// The process groups of the automation scripts that run, by their leaders'
// pids: for a child that takes over from a killed one, and for
// `pappardelle spaces` to say which long-lived automations run.

import {openFileRecord, readFileRecord} from './file-record.ts';
import {createLogger} from './logger.ts';
import {processStarted} from './process-tree.ts';
import {endGroup} from './subprocess.ts';

const log = createLogger('automations');

type ScriptGroup = {
	/** The automation's `automationKey`. */
	key: string;
	/** The leader's start time, which tells it from a process given its pid since. */
	started: string;
};

export type ScriptGroups = {
	started(pid: number, key: string): void;
	ended(pid: number): void;
	/** Resolves once the changes made so far are on disk. */
	written(): Promise<void>;
};

function parseGroup(value: unknown): ScriptGroup | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const {key, started} = value as Record<string, unknown>;
	return typeof key === 'string' && typeof started === 'string'
		? {key, started}
		: undefined;
}

const stillRuns = async (pid: string, group: ScriptGroup) =>
	(await processStarted(Number(pid))) === group.started;

/**
 * Ends the script groups a child that was killed left running, so the
 * scripts don't run twice, then records the groups this child starts.
 */
export async function takeOverScriptGroups(
	file: string,
): Promise<ScriptGroups> {
	const record = await openFileRecord(
		file,
		"the automations' script groups",
		parseGroup,
	);
	await Promise.all(
		record.entries().map(async ([pid, group]) => {
			if (await stillRuns(pid, group)) {
				log.warn(
					`Ending the script of ${group.key}, group ${pid}, left by a child that was killed`,
				);
				await endGroup(Number(pid));
			}

			record.delete(pid);
		}),
	);
	await record.written();

	const ended = new Set<number>();
	return {
		started(pid, key) {
			// The system gives an ended script's pid out again.
			ended.delete(pid);
			void processStarted(pid).then(started => {
				if (started === undefined || ended.has(pid)) return;
				record.set(String(pid), {key, started});
			});
		},
		ended(pid) {
			ended.add(pid);
			record.delete(String(pid));
		},
		written: record.written,
	};
}

/** The `automationKey`s of the automations whose scripts run now. */
export async function runningAutomations(
	file: string,
): Promise<ReadonlySet<string>> {
	const groups = await readFileRecord(file, parseGroup);
	const running = await Promise.all(
		[...groups].map(async ([pid, group]) =>
			(await stillRuns(pid, group)) ? [group.key] : [],
		),
	);
	return new Set(running.flat());
}
