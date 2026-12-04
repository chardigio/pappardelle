// Launching a space's resumable panes: the token and restore of each launch,
// the monitor that keeps the pane's records, and the records' upkeep as
// panes are rearranged and closed.

import {getRepoName} from './config.ts';
import type {CompanionSplit} from './companion-splits.ts';
import {createLogger} from './logger.ts';
import type {ResumePane, ResumeRecord} from './program-resume.ts';
import {
	finishPaneLaunch,
	finishRestoreLaunch,
	preparePaneLaunch,
	prepareRestoreLaunch,
	type PaneLaunch,
	type RestoreLaunch,
} from './resume-launch.ts';
import {resumeMonitorCommand} from './resume-monitor.ts';
import {
	tokenHash,
	type SplitLaunch,
	type StoredSplit,
} from './resume-records-sqlite.ts';
import type {SpaceIdentity} from './space-identity.ts';
import type {StateDaos} from './state-daos.ts';

const log = createLogger('resume-panes');

export class ResumePanes {
	constructor(
		private readonly daos: Pick<
			StateDaos,
			'resumeRecords' | 'stateDir' | 'dbPath'
		>,
	) {}

	/**
	 * The launch of one of a space's resumable panes. A launch that can't be
	 * prepared still starts the pane, with no token and nothing restored.
	 */
	prepare(
		identity: SpaceIdentity,
		pane: ResumePane,
		startDir: string,
		restore = true,
	): PaneLaunch | undefined {
		try {
			return preparePaneLaunch(
				{
					dao: this.daos.resumeRecords,
					repo: identity.repo,
					stateDir: this.daos.stateDir,
				},
				identity.key,
				pane,
				startDir,
				{restore},
			);
		} catch (error) {
			log.warn(
				`Could not prepare the resume token of ${identity.key}`,
				error instanceof Error ? error : undefined,
			);
			return undefined;
		}
	}

	async finish(
		identity: SpaceIdentity,
		launch: PaneLaunch | undefined,
		created: boolean,
		split?: SplitLaunch,
	): Promise<void> {
		try {
			await finishPaneLaunch(
				{dao: this.daos.resumeRecords},
				identity.key,
				launch,
				created,
				split,
			);
		} catch (error) {
			log.warn(
				`Could not record the resume launch of ${identity.key}`,
				error instanceof Error ? error : undefined,
			);
		}
	}

	/** `prepare` for a terminal that gives the token itself: Rex. */
	prepareRestore(
		identity: Pick<SpaceIdentity, 'repo' | 'key'>,
		pane: ResumePane,
		startDir: string,
		restore = true,
	): RestoreLaunch | undefined {
		try {
			return prepareRestoreLaunch(
				{
					dao: this.daos.resumeRecords,
					repo: identity.repo,
					stateDir: this.daos.stateDir,
				},
				identity.key,
				pane,
				startDir,
				{restore},
			);
		} catch (error) {
			log.warn(
				`Could not prepare the restore of ${identity.key}`,
				error instanceof Error ? error : undefined,
			);
			return undefined;
		}
	}

	/** `blockId`: the block the launch started, or none when it didn't. */
	async finishRestore(
		identity: Pick<SpaceIdentity, 'key'>,
		launch: RestoreLaunch | undefined,
		blockId: string | undefined,
		split?: SplitLaunch,
	): Promise<void> {
		try {
			await finishRestoreLaunch(
				{dao: this.daos.resumeRecords},
				identity.key,
				launch,
				blockId,
				split,
			);
		} catch (error) {
			log.warn(
				`Could not record the resume launch of ${identity.key}`,
				error instanceof Error ? error : undefined,
			);
		}
	}

	/**
	 * The records the terminal keeps for the pane `blockId` runs, while
	 * that block is the pane's current launch.
	 */
	async keepRecords(
		spaceKey: string,
		pane: ResumePane,
		blockId: string,
		records: ResumeRecord[],
	): Promise<void> {
		try {
			await this.daos.resumeRecords.save(spaceKey, pane, tokenHash(blockId), {
				records,
				times: {},
			});
		} catch (error) {
			log.warn(
				`Could not keep the resume records of ${spaceKey}`,
				error instanceof Error ? error : undefined,
			);
		}
	}

	/**
	 * A block the terminal brought back with its program running: the
	 * records from before are used up.
	 */
	async dropRecordsBefore(
		spaceKey: string,
		pane: ResumePane,
		blockId: string,
		seconds: number,
	): Promise<void> {
		const {records} = this.daos.resumeRecords.read(spaceKey, pane);
		const kept = records.filter(record => record.time >= seconds);
		if (kept.length < records.length)
			await this.keepRecords(spaceKey, pane, blockId, kept);
	}

	/** The pane's block ended on its own while it was the current launch. */
	async dropLaunch(
		spaceKey: string,
		pane: ResumePane,
		blockId: string,
	): Promise<void> {
		try {
			await this.daos.resumeRecords.removeLaunch(
				spaceKey,
				pane,
				tokenHash(blockId),
			);
		} catch (error) {
			log.warn(
				`Could not drop the resume records of ${spaceKey}`,
				error instanceof Error ? error : undefined,
			);
		}
	}

	/** A split's arrangement as it is now, for when its records bring it back. */
	keepArrangement(
		spaceKey: string,
		split: Pick<CompanionSplit, 'name' | 'split' | 'size' | 'order'>,
	): void {
		this.daos.resumeRecords
			.setArrangement(
				spaceKey,
				{kind: 'split', name: split.name},
				{split: split.split, size: split.size, order: split.order},
			)
			.catch((error: unknown) => {
				log.warn(
					`Could not keep the arrangement of ${split.name} in ${spaceKey}`,
					error instanceof Error ? error : undefined,
				);
			});
	}

	/** The splits opened with `companion run` that a restart brings back, in their order. */
	storedSplits(spaceKey: string): StoredSplit[] {
		return this.daos.resumeRecords.storedSplits(spaceKey);
	}

	/** A companion pane closed on purpose takes its records with it. */
	forget(spaceKey: string, pane: ResumePane): void {
		this.daos.resumeRecords.remove(spaceKey, pane).catch((error: unknown) => {
			log.warn(
				`Could not drop the resume records of ${spaceKey}`,
				error instanceof Error ? error : undefined,
			);
		});
	}

	/**
	 * pipe-pane for a companion pane's resume monitor. In the same command
	 * list as the command that starts the pane, it sees the program's first
	 * output.
	 */
	monitorPipeArgs(
		issueKey: string,
		repoName: string | undefined,
		target: string,
		launch: PaneLaunch,
	): string[] {
		return [
			'pipe-pane',
			'-o',
			'-t',
			target,
			resumeMonitorCommand({
				repo: repoName ?? getRepoName(),
				key: issueKey,
				launch,
				dbPath: this.daos.dbPath,
			}),
		];
	}
}

/**
 * Run a record: its directory and argv are the shell's arguments, so no part
 * of them is ever parsed as shell source. A non-interactive /bin/sh does the
 * cd, since it reads no rc file that could define a function named after it,
 * and env runs only a program, never a builtin. The shell waits for it rather
 * than exec'ing it, so a program killed by a signal leaves the user's shell
 * nothing to report but its exit status. What the pane runs today runs only
 * when the record's program could not start.
 */
export function restoreScript(fallback: string): string {
	const run = `/bin/sh -c '[ $# -gt 1 ] && cd -- "$1" || exit 127; shift; env -- "$@"; exit $?' sh "$@"`;
	if (fallback.trim() === '') return run;
	return [
		`${run}; __pappardelle_resume=$?`,
		`if [ "$__pappardelle_resume" -eq 126 ] || [ "$__pappardelle_resume" -eq 127 ]; then printf '\\033[A\\033[2K'; ${fallback}`,
		'fi',
	].join('\n');
}
