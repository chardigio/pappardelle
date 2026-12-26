// The process groups of the automation scripts that run, by their leaders'
// pids: for a child that takes over from a killed one, and for
// `pappardelle spaces` to say which long-lived automations run.

import {
	keepRecord,
	type AutomationRecordReads,
	type AutomationRecordsDao,
	type ScriptGroup,
} from './automation-records.ts';
import {createLogger} from './logger.ts';
import {processStarted} from './process-tree.ts';
import {endGroup} from './subprocess.ts';

const log = createLogger('automations');

export type ScriptGroups = {
	started(pid: number, key: string): void;
	ended(pid: number): void;
	/** `KeptRecord.saved`, for the groups recorded so far. */
	saved(): Promise<void>;
};

const stillRuns = async (pid: number, group: ScriptGroup) =>
	(await processStarted(pid)) === group.started;

/**
 * Ends the script groups a child that was killed left running, so the
 * scripts don't run twice, then records the groups this child starts.
 */
export async function takeOverScriptGroups(
	table: AutomationRecordsDao['scriptGroups'],
): Promise<ScriptGroups> {
	const record = keepRecord(table, "the automations' script groups");
	await Promise.all(
		record.entries().map(async ([pid, group]) => {
			if (await stillRuns(pid, group)) {
				log.warn(
					`Ending the script of ${group.key}, group ${pid}, left by a child that was killed`,
				);
				await endGroup(pid);
			}

			record.delete(pid);
		}),
	);
	await record.saved();

	const ended = new Set<number>();
	return {
		started(pid, key) {
			// The system gives an ended script's pid out again.
			ended.delete(pid);
			void processStarted(pid).then(started => {
				if (started === undefined || ended.has(pid)) return;
				record.set(pid, {key, started});
			});
		},
		ended(pid) {
			ended.add(pid);
			record.delete(pid);
		},
		saved: record.saved,
	};
}

/** The `automationKey`s of the automations whose scripts run now. */
export async function runningAutomations(
	table: AutomationRecordReads['scriptGroups'],
): Promise<ReadonlySet<string>> {
	const running = await Promise.all(
		[...table.read()].map(async ([pid, group]) =>
			(await stillRuns(pid, group)) ? [group.key] : [],
		),
	);
	return new Set(running.flat());
}
