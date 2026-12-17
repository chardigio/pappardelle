import {isDeepStrictEqual} from './deep-equal.ts';
import {createLogger} from './logger.ts';
import type {RendererOutput} from './renderer-output.ts';
import {wrapForTmux} from './tmux-passthrough.ts';
import {
	encodeProgramReport,
	ID_SEGMENT_PATTERN,
	statusPriority,
	type ProgramReport,
	type ProgramState,
} from './program-status.ts';
import type {StatusNotificationsMode} from './status-notifications.ts';
import type {SpaceData} from './types.ts';

const log = createLogger('status-report');

const PAPPARDELLE_APP = 'pappardelle';

/**
 * The TUI runs in a pane of the outer tmux server, so its reports cross one
 * tmux. A tmux running inside another tmux would need a deeper wrap; that
 * setup goes without reports.
 */
export const TUI_TMUX_DEPTH = 1;

const encoder = new TextEncoder();

/**
 * Writes reports through the renderer's output queue, wrapped for tmux.
 * Refuses until the renderer exists and once it is closing.
 */
export function statusReportWriter(
	output: () => RendererOutput | undefined,
	tmuxDepth: number,
): (sequence: string) => boolean {
	return sequence => {
		const queue = output();
		if (!queue?.open) return false;
		return queue.write(encoder.encode(wrapForTmux(sequence, tmuxDepth)));
	};
}

/** The bare `clear`: every record the TUI put in the terminal goes. */
const CLEAR_ALL: ProgramReport = {state: 'clear', id: ''};

/**
 * What a space reports. Done means unread here, as in the rail: a native
 * `done` the user has seen goes out as `idle`, and an unread space stays
 * `done` while its own status is unknown.
 */
function reportedState(
	space: SpaceData,
	isUnread: boolean,
): ProgramState | undefined {
	if (isUnread) return 'done';
	const status = space.programStatus?.status;
	if (status === undefined || status === 'unknown') return undefined;
	return status === 'done' ? 'idle' : status;
}

function childReport(
	space: SpaceData,
	state: ProgramState,
	label: string,
	id: string,
): ProgramReport {
	const info = space.programStatus;
	const issueTitle = (space.trackerIssue ?? space.linearIssue)?.title;
	const message = info?.message ?? info?.tool;
	return {
		state,
		id,
		...(state === 'blocked' && info?.kind ? {kind: info.kind} : {}),
		...((state === 'working' || state === 'blocked') &&
		info?.progress !== undefined
			? {progress: info.progress}
			: {}),
		title: issueTitle ? `${label} ${issueTitle}` : label,
		...(message ? {message} : {}),
	};
}

/**
 * A record the terminal won't ring for: it notifies on blocked, error and
 * done, so a space that isn't the sous-chef reports only working or idle,
 * with its real state in the message for the terminal's preview.
 */
function quietReport(report: ProgramReport): ProgramReport {
	if (report.state === 'working' || report.state === 'idle') return report;
	const {kind: _kind, progress: _progress, message, ...rest} = report;
	return {
		...rest,
		state: 'idle',
		message: message ? `${report.state}: ${message}` : report.state,
	};
}

/**
 * One child record per space with a known status, in rail order, then the
 * root record for the most urgent of those that may ring the terminal. Ties
 * go to the higher row. Under the `sous_chef` scope only the main space may
 * ring, and it is the root record rather than a child; every other space
 * reports quietly. Children carry no `app`: they
 * inherit the root's, so the terminal's icon for the TUI doesn't change with
 * whichever agent reported last.
 */
export function spaceStatusReports(
	rows: readonly SpaceData[],
	unread: ReadonlySet<string>,
	labelOf: (space: SpaceData) => string,
	scope: StatusNotificationsMode,
): ProgramReport[] {
	if (scope === 'off') return [];
	const reported = rows.flatMap(space => {
		const state = space.isPending
			? undefined
			: reportedState(space, unread.has(space.name));
		return state ? [{space, state}] : [];
	});
	// Under the sous_chef scope the sous-chef is the root record, not a child.
	const isRoot = (space: SpaceData) =>
		scope === 'sous_chef' && space.isMainWorktree === true;
	// The terminal lists child records by id, so each id leads with the space's
	// place in the rail to keep the rail's order there.
	const digits = Math.max(
		2,
		String(reported.filter(({space}) => !isRoot(space)).length).length,
	);
	let position = 0;
	const children: ProgramReport[] = [];
	const ringing: Array<{report: ProgramReport; label: string}> = [];
	for (const {space, state} of reported) {
		const id = isRoot(space)
			? space.name
			: `${String(++position).padStart(digits, '0')}.${space.name}`;
		// A key kept as typed may not fit the protocol's id grammar; such a space
		// is left out rather than renamed onto an id another space could share.
		if (!ID_SEGMENT_PATTERN.test(id)) continue;
		const label = labelOf(space);
		const report = childReport(space, state, label, id);
		if (scope === 'all') {
			children.push(report);
			ringing.push({report, label});
		} else if (isRoot(space)) {
			ringing.push({report, label});
		} else {
			children.push(quietReport(report));
		}
	}

	let urgent = ringing[0];
	for (const candidate of ringing)
		if (
			statusPriority[candidate.report.state as ProgramState] >
			statusPriority[urgent!.report.state as ProgramState]
		)
			urgent = candidate;
	if (!urgent) return children;
	const {report, label} = urgent;
	const root: ProgramReport = {
		state: report.state,
		id: '',
		app: PAPPARDELLE_APP,
		...(report.kind ? {kind: report.kind} : {}),
		...(report.progress === undefined ? {} : {progress: report.progress}),
		message: `${label}: ${report.message ?? report.state}`,
	};
	return [...children, root];
}

/**
 * Keeps the terminal's records in step with the spaces. tmux passes a report
 * on only while it can, so a write the renderer refused is retried at the next
 * update, and `resync` rebuilds everything for a client that missed reports. The
 * terminal announces every report it gets, so nothing is sent again on a timer.
 */
export class StatusReporter {
	private readonly sent = new Map<string, ProgramReport>();
	/** A TUI that crashed or restarted may have left records behind. */
	private needsClear = true;
	private hasWarned = false;
	private isClosed = false;

	constructor(
		/** Returns false when the sequence was not taken. */
		private readonly write: (sequence: string) => boolean,
	) {}

	/** Sends the records that changed, then clears those that went away. */
	update(reports: readonly ProgramReport[]): void {
		if (this.isClosed) return;
		if (this.needsClear) {
			if (!this.send(CLEAR_ALL)) return;
			this.needsClear = false;
		}

		if (reports.length === 0) {
			if (this.sent.size > 0 && this.send(CLEAR_ALL)) this.sent.clear();
			return;
		}

		const ids = new Set(reports.map(report => report.id));
		for (const id of this.sent.keys())
			if (!ids.has(id) && this.send({state: 'clear', id})) this.sent.delete(id);
		for (const report of reports)
			if (
				!isDeepStrictEqual(this.sent.get(report.id), report) &&
				this.send(report)
			)
				this.sent.set(report.id, report);
	}

	/** Clears the terminal's records and sends every report again. */
	resync(reports: readonly ProgramReport[]): void {
		this.needsClear = true;
		this.sent.clear();
		this.update(reports);
	}

	/** Returns false when the terminal still holds the records. */
	/**
	 * Clears the terminal's records for good: a status change or resync while
	 * the TUI quits would otherwise put them back after the clear.
	 */
	clear(): boolean {
		this.isClosed = true;
		return this.send(CLEAR_ALL);
	}

	private send(report: ProgramReport): boolean {
		const taken = this.write(encodeProgramReport(report));
		if (!taken && !this.hasWarned) {
			this.hasWarned = true;
			log.warn(
				`The renderer did not take a status report for ${report.id || 'root'}; it is retried at the next update`,
			);
		}

		return taken;
	}
}
