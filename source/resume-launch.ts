// Getting a resumable pane's launch ready: its token, and the record it
// restores. Nothing here is committed until the pane exists, so a launch
// that fails or loses a race leaves the records for the next one.

import {chmod, mkdir, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createLogger} from './logger.ts';
import {
	chooseResumeRecord,
	resumePaneId,
	type ResumePane,
} from './program-resume.ts';
import {
	tokenHash,
	type ResumeRecordDao,
	type SplitLaunch,
} from './resume-records-sqlite.ts';
import {hasControlCharacter} from './program-status.ts';
import {pathExists} from './path-exists.ts';
import {DEFAULT_STATE_DIR} from './state-db.ts';

const log = createLogger('resume-launch');

export type PaneLaunch = {
	pane: ResumePane;
	token: string;
	/** Read and deleted by the pane's first process. */
	tokenFile: string;
	/** Read and deleted by the pane's monitor. */
	monitorTokenFile: string;
	/** The record's directory and argv, read and deleted by the pane. */
	restoreFile?: string;
};

/**
 * The one-shot files a pane's first process reads and deletes.
 * `terminalToken`: the terminal that started the pane gave its first
 * process a token of its own, which it keeps.
 */
export type PaneLaunchFiles = {
	tokenFile?: string;
	restoreFile?: string;
	terminalToken?: true;
};

export function launchFiles(launch: PaneLaunch | undefined): PaneLaunchFiles {
	return launch
		? {tokenFile: launch.tokenFile, restoreFile: launch.restoreFile}
		: {};
}

export type LaunchDeps = {
	dao: ResumeRecordDao;
	repo: string;
	stateDir?: string;
	uid?: number;
	exists?: (dir: string) => Promise<boolean>;
};

export function resumeDir(stateDir: string, repo: string, key: string): string {
	return path.join(
		stateDir,
		'resume',
		encodeURIComponent(repo),
		encodeURIComponent(key),
	);
}

async function privateDir(dir: string, stateDir: string): Promise<void> {
	await mkdir(dir, {recursive: true, mode: 0o700});
	for (
		let current = dir;
		current.startsWith(stateDir) && current !== stateDir;
		current = path.dirname(current)
	)
		await chmod(current, 0o700);
}

async function writePrivate(file: string, content: string): Promise<void> {
	await writeFile(file, content, {mode: 0o600, flag: 'wx'});
}

export async function readOneShot(file: string): Promise<string | undefined> {
	try {
		return await Bun.file(file).text();
	} catch {
		return undefined;
	} finally {
		await rm(file, {force: true});
	}
}

/**
 * A pane launch where the terminal, Rex, gives the token and checks the
 * reports: Pappardelle only restores the pane's record. It is committed
 * with the id of the block that runs it.
 */
export type RestoreLaunch = {pane: ResumePane; restoreFile?: string};

type LaunchPlace = {uid: number; dir: string; id: string};

async function launchPlace(
	deps: LaunchDeps,
	key: string,
	pane: ResumePane,
): Promise<LaunchPlace | undefined> {
	const uid = deps.uid ?? process.getuid?.();
	if (uid === undefined || uid === 0) return undefined;
	const stateDir = deps.stateDir ?? DEFAULT_STATE_DIR;
	const dir = resumeDir(stateDir, deps.repo, key);
	await privateDir(dir, stateDir);
	const id = `${resumePaneId(pane).replace(':', '-')}.${crypto.getRandomValues(new Uint8Array(6)).toHex()}`;
	return {uid, dir, id};
}

/** The restore file of the pane's record, or none when it has none to restore. */
async function writeRestoreFile(
	deps: LaunchDeps,
	key: string,
	pane: ResumePane,
	startDir: string,
	place: LaunchPlace,
): Promise<string | undefined> {
	const exists = deps.exists ?? pathExists;
	const record = chooseResumeRecord(
		deps.dao.read(key, pane).records,
		place.uid,
	);
	if (!record) return undefined;
	let cwd = startDir;
	if (record.cwd && (await exists(record.cwd))) cwd = record.cwd;
	else if (record.cwdSource === 'report') {
		log.info(
			`Not restoring ${key} ${resumePaneId(pane)}: its directory is gone`,
		);
		return undefined;
	}
	// The restore file holds one element a line.
	if ([cwd, ...record.argv].some(line => hasControlCharacter(line))) {
		log.warn(
			`Not restoring ${key} ${resumePaneId(pane)}: a control character in its directory or argv`,
		);
		return undefined;
	}
	const restoreFile = path.join(place.dir, `${place.id}.restore`);
	await writePrivate(
		restoreFile,
		[cwd, ...record.argv].map(line => `${line}\n`).join(''),
	);
	log.info(
		`Restoring ${key} ${resumePaneId(pane)}: ${path.basename(record.argv[0]!)}`,
	);
	return restoreFile;
}

/**
 * The launch of `pane`: a fresh token in two one-shot files, and the
 * record it restores, if any. Nothing when Pappardelle runs as root, which
 * neither records nor restores.
 */
export async function preparePaneLaunch(
	deps: LaunchDeps,
	key: string,
	pane: ResumePane,
	startDir: string,
	options: {restore?: boolean} = {},
): Promise<PaneLaunch | undefined> {
	const place = await launchPlace(deps, key, pane);
	if (!place) return undefined;
	const token = crypto
		.getRandomValues(new Uint8Array(32))
		.toBase64({alphabet: 'base64url', omitPadding: true});
	const launch: PaneLaunch = {
		pane,
		token,
		tokenFile: path.join(place.dir, `${place.id}.token`),
		monitorTokenFile: path.join(place.dir, `${place.id}.monitor-token`),
	};
	await writePrivate(launch.tokenFile, token);
	await writePrivate(launch.monitorTokenFile, token);
	if (options.restore === false) return launch;
	const restoreFile = await writeRestoreFile(deps, key, pane, startDir, place);
	if (restoreFile) launch.restoreFile = restoreFile;
	return launch;
}

/** `preparePaneLaunch` for a terminal that gives the token itself. */
export async function prepareRestoreLaunch(
	deps: LaunchDeps,
	key: string,
	pane: ResumePane,
	startDir: string,
	options: {restore?: boolean} = {},
): Promise<RestoreLaunch | undefined> {
	const place = await launchPlace(deps, key, pane);
	if (!place) return undefined;
	if (options.restore === false) return {pane};
	const restoreFile = await writeRestoreFile(deps, key, pane, startDir, place);
	return restoreFile ? {pane, restoreFile} : {pane};
}

/**
 * After the pane's `new-session` or `respawn-pane`: when it made the pane,
 * the records are used up and the launch's token is the current one. When
 * it didn't, the one-shot files go and the records stay.
 */
export async function finishPaneLaunch(
	deps: Pick<LaunchDeps, 'dao'>,
	key: string,
	launch: PaneLaunch | undefined,
	created: boolean,
	split?: SplitLaunch,
): Promise<void> {
	if (!launch) return;
	if (created) {
		await deps.dao.commitLaunch(
			key,
			launch.pane,
			tokenHash(launch.token),
			split,
		);
		return;
	}
	for (const file of [
		launch.tokenFile,
		launch.monitorTokenFile,
		launch.restoreFile,
	])
		if (file) await rm(file, {force: true});
}

/**
 * `finishPaneLaunch` for a restore launch: when `blockId` started, its
 * hash is the pane's current launch.
 */
export async function finishRestoreLaunch(
	deps: Pick<LaunchDeps, 'dao'>,
	key: string,
	launch: RestoreLaunch | undefined,
	blockId: string | undefined,
	split?: SplitLaunch,
): Promise<void> {
	if (!launch) return;
	if (blockId) {
		await deps.dao.commitLaunch(key, launch.pane, tokenHash(blockId), split);
		return;
	}
	if (launch.restoreFile) await rm(launch.restoreFile, {force: true});
}

/** A closed space's leftover one-shot files. */
export async function removeResumeFiles(
	stateDir: string,
	repo: string,
	key: string,
): Promise<void> {
	await rm(resumeDir(stateDir, repo, key), {recursive: true, force: true});
}
