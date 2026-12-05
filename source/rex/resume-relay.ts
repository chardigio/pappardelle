// The status filter is the agent's terminal, so it is the agent's OSC 7577
// terminal too: it gives the agent a token of its own, keeps the records the
// agent's reports make, and reports the one it would resume to Rex as its own
// program, since Rex takes a report only from a process on its terminal.

import {
	buildResumeReport,
	chooseResumeRecord,
	ResumeRecords,
	verifyResumeReport,
	type ResumeState,
	type ResumeTimers,
} from '../program-resume.ts';
import type {ProcessInspector} from '../process-tree.ts';

export type ResumeRelay = {
	/** What goes to Rex in place of the agent's report with `body`. */
	report(body: string): string;
	/** Clear what was reported once its owner has gone. */
	checkOwners(): void;
	stop(): void;
};

export function resumeRelay(deps: {
	/** The token Rex gave the filter. */
	rexToken: string;
	/** The token the filter gave the agent. */
	token: string;
	/** The filter's pid, which owns what it reports to Rex. */
	pid: number;
	/** The first process on the filter's terminal. */
	childPid: number;
	uid: number;
	inspector: ProcessInspector;
	timers: ResumeTimers;
	now: () => number;
	/** Writes to Rex outside a report: a clear, once the owner exited. */
	write: (sequence: string) => void;
}): ResumeRelay {
	const {token} = deps;
	const seconds = () => Math.floor(deps.now() / 1000);
	// The record last reported, so an unchanged choice isn't reported again.
	let reported: string | undefined;
	let send = deps.write;

	const relay = (state: ResumeState) => {
		const chosen = chooseResumeRecord(state.records, deps.uid);
		const key = chosen && JSON.stringify([chosen.argv, chosen.cwd]);
		if (key === reported) return;
		reported = key;
		send(
			buildResumeReport(
				chosen
					? {
							pid: deps.pid,
							time: seconds(),
							argv: chosen.argv,
							...(chosen.cwd ? {cwd: chosen.cwd} : {}),
						}
					: {pid: deps.pid, time: seconds(), clear: true},
				deps.rexToken,
			),
		);
	};

	const records = new ResumeRecords({
		panePid: deps.childPid,
		uid: deps.uid,
		inspector: deps.inspector,
		timers: deps.timers,
		save: relay,
	});

	return {
		report(body) {
			let out = '';
			send = sequence => {
				out += sequence;
			};
			try {
				records.handle(verifyResumeReport(body, token, seconds()));
			} finally {
				send = deps.write;
			}
			return out;
		},
		checkOwners() {
			records.checkOwners();
		},
		stop() {
			records.stop();
		},
	};
}
