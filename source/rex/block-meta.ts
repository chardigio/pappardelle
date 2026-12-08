// Persistent metadata store for Rex blocks, keyed by `block_id`.
//
// Rex renders `block.label` directly in each pane's native title bar, so
// Pappardelle keeps `block.label` human-readable (`rail`, `claude · STE-92`,
// `companion`, `logs`) and records ownership + companion split metadata here.
//
// Storage location by client type:
//   - In-memory fakes (tests): WeakMap per `RexClient` (zero disk I/O).
//   - Isolated local unix:// Rex servers (tests): `<socketDir>/pappardelle-blocks.json`
//     so separate clients talking to the same isolated server share state.
//   - Real Rex server: `~/.pappardelle/rex-blocks.json` (atomic rename writes).

import {mkdir, readFile, rename, stat, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {createLogger} from '../logger.ts';
import {
	blockOwnsRepo,
	parseBlockLabel,
	type ParsedBlockLabel,
	type RexBlockSummary,
	type RexPlace,
} from './blocks.ts';
import {isRealRexClient, type RexClient} from './client.ts';
import {withFileLock} from './file-lock.ts';

const log = createLogger('rex-block-meta');

export type RexBlockMeta = ParsedBlockLabel;

const memoryStore = new WeakMap<RexClient, Map<string, RexBlockMeta>>();

function memoryMapFor(client: RexClient): Map<string, RexBlockMeta> {
	let map = memoryStore.get(client);
	if (!map) {
		map = new Map();
		memoryStore.set(client, map);
	}

	return map;
}

function metaFilePath(place: RexPlace, client: RexClient): string | null {
	if (!isRealRexClient(client)) return null;
	if (place.server?.startsWith('unix://')) {
		const socketPath = place.server.slice('unix://'.length);
		return path.join(path.dirname(socketPath), 'pappardelle-blocks.json');
	}

	return path.join(homedir(), '.pappardelle', 'rex-blocks.json');
}

type DiskReadResult = {
	map: Record<string, RexBlockMeta>;
	corrupt: boolean;
};

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function readDiskMap(filePath: string): Promise<DiskReadResult> {
	try {
		const raw = await readFile(filePath, 'utf8');
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			log.warn(`Rex block metadata file is malformed: ${filePath}`);
			return {map: {}, corrupt: true};
		}

		return {map: parsed as Record<string, RexBlockMeta>, corrupt: false};
	} catch (error) {
		if (isMissing(error)) return {map: {}, corrupt: false};
		log.warn(
			`Could not parse Rex block metadata file ${filePath}`,
			error instanceof Error ? error : undefined,
		);
		return {map: {}, corrupt: true};
	}
}

async function backupCorruptFile(filePath: string): Promise<void> {
	try {
		const backup = `${filePath}.corrupt.${Date.now()}`;
		await rename(filePath, backup);
		log.warn(`Backed up corrupt Rex block metadata file to ${backup}`);
	} catch {
		// Best-effort backup.
	}
}

async function writeDiskMap(
	filePath: string,
	map: Record<string, RexBlockMeta>,
): Promise<void> {
	try {
		await mkdir(path.dirname(filePath), {recursive: true});
		const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
		await writeFile(tmp, JSON.stringify(map), 'utf8');
		await rename(tmp, filePath);
	} catch {
		// Best-effort persistence; block labels still exist on the Rex server.
	}
}

export async function setBlockMeta(
	place: RexPlace,
	client: RexClient,
	blockId: string,
	meta: RexBlockMeta,
): Promise<void> {
	const filePath = metaFilePath(place, client);
	if (!filePath) {
		memoryMapFor(client).set(blockId, meta);
		return;
	}

	await withFileLock(filePath, async () => {
		const {map, corrupt} = await readDiskMap(filePath);
		if (corrupt) await backupCorruptFile(filePath);
		map[blockId] = meta;
		await writeDiskMap(filePath, map);
	});
}

export async function deleteBlockMeta(
	place: RexPlace,
	client: RexClient,
	blockId: string,
): Promise<void> {
	const filePath = metaFilePath(place, client);
	if (!filePath) {
		memoryMapFor(client).delete(blockId);
		return;
	}

	await withFileLock(filePath, async () => {
		const {map, corrupt} = await readDiskMap(filePath);
		if (corrupt || !(blockId in map)) return;
		const next = Object.fromEntries(
			Object.entries(map).filter(([id]) => id !== blockId),
		);
		await writeDiskMap(filePath, next);
	});
}

/**
 * Remove stale metadata entries for `repo` whose block IDs are no longer
 * present in `liveBlockIds` (e.g. blocks whose shell exited on its own).
 *
 * `snapshotStartedAtMs` is captured *before* `session.list_blocks` runs: if
 * another process wrote to the sidecar file near or after that timestamp,
 * pruning is skipped so newly spawned blocks are never deleted by a stale list.
 */
export async function pruneRepoBlockMeta(
	place: RexPlace,
	client: RexClient,
	repo: string,
	liveBlockIds: ReadonlySet<string>,
	snapshotStartedAtMs: number,
): Promise<void> {
	const filePath = metaFilePath(place, client);
	if (!filePath) {
		const map = memoryMapFor(client);
		for (const [id, meta] of map) {
			if (blockOwnsRepo(meta, repo) && !liveBlockIds.has(id)) {
				map.delete(id);
			}
		}

		return;
	}

	await withFileLock(filePath, async () => {
		try {
			const {mtimeMs} = await stat(filePath);
			if (mtimeMs >= snapshotStartedAtMs - 1_000) {
				return;
			}
		} catch {
			return;
		}

		const {map, corrupt} = await readDiskMap(filePath);
		if (corrupt) return;
		let changed = false;
		const next: Record<string, RexBlockMeta> = {};
		for (const [id, meta] of Object.entries(map)) {
			if (blockOwnsRepo(meta, repo) && !liveBlockIds.has(id)) {
				changed = true;
				continue;
			}

			next[id] = meta;
		}

		if (changed) await writeDiskMap(filePath, next);
	});
}

export async function readBlockMetaMap(
	place: RexPlace,
	client: RexClient,
): Promise<ReadonlyMap<string, RexBlockMeta>> {
	const filePath = metaFilePath(place, client);
	if (!filePath) return memoryMapFor(client);
	const {map} = await readDiskMap(filePath);
	return new Map(Object.entries(map));
}

// The spaces a Rex restart took down, by repo: the process that closes their
// restored shells may only be launching the rail, which starts them again.
const restoredMemory = new WeakMap<RexClient, Map<string, Set<string>>>();

function restoredFilePath(place: RexPlace, client: RexClient): string | null {
	const metaPath = metaFilePath(place, client);
	return metaPath && metaPath.replace(/\.json$/, '-restored.json');
}

async function readRestored(
	filePath: string,
): Promise<Record<string, string[]>> {
	try {
		const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, string[]>)
			: {};
	} catch {
		return {};
	}
}

export async function markRestoredSpace(
	place: RexPlace,
	client: RexClient,
	repo: string,
	key: string,
): Promise<void> {
	const filePath = restoredFilePath(place, client);
	if (!filePath) {
		let byRepo = restoredMemory.get(client);
		if (!byRepo) {
			byRepo = new Map();
			restoredMemory.set(client, byRepo);
		}

		byRepo.set(repo, new Set([...(byRepo.get(repo) ?? []), key]));
		return;
	}

	await withFileLock(filePath, async () => {
		const all = await readRestored(filePath);
		all[repo] = [...new Set([...(all[repo] ?? []), key])];
		await mkdir(path.dirname(filePath), {recursive: true});
		await writeFile(filePath, JSON.stringify(all), 'utf8');
	});
}

/** The spaces of `repo` a Rex restart took down, forgotten as they're read. */
export async function takeRestoredSpaces(
	place: RexPlace,
	client: RexClient,
	repo: string,
): Promise<string[]> {
	const filePath = restoredFilePath(place, client);
	if (!filePath) {
		const keys = restoredMemory.get(client)?.get(repo) ?? [];
		restoredMemory.get(client)?.delete(repo);
		return [...keys];
	}

	return withFileLock(filePath, async () => {
		const all = await readRestored(filePath);
		const keys = all[repo] ?? [];
		if (keys.length === 0) return [];
		const rest = Object.fromEntries(
			Object.entries(all).filter(([each]) => each !== repo),
		);
		await writeFile(filePath, JSON.stringify(rest), 'utf8');
		return keys;
	});
}

/**
 * Resolve a Rex block's Pappardelle metadata: prefer the metadata store by
 * `block_id`, falling back to legacy `pappa:` labels so blocks created by
 * earlier versions remain recognized.
 */
export function resolveBlockMeta(
	block: Pick<RexBlockSummary, 'block_id' | 'label'>,
	metaMap: ReadonlyMap<string, RexBlockMeta>,
): RexBlockMeta | null {
	return metaMap.get(block.block_id) ?? parseBlockLabel(block.label ?? '');
}
