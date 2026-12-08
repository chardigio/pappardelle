// Keeping each space block's resume record while the Rex server runs, so it
// is still there to restore after the server restarts: Rex empties a block's
// records once it has restored the block. Only the rail does this.

import type {ResumePanes} from '../resume-panes.ts';
import {readBlockMetaMap} from './block-meta.ts';
import {
	blockOwnsRepo,
	listBlocks,
	readBlockProcess,
	type RexPlace,
} from './blocks.ts';
import type {RexClient} from './client.ts';
import {followRepoSession, REX_RESUBSCRIBE_MS} from './report-watch.ts';
import {
	isRestoredShell,
	restoredByServer,
	resumePaneOf,
	serverStartedAtMs,
	syncBlockRecords,
} from './resume.ts';

export function mirrorRexResumeRecords(
	repo: string,
	place: RexPlace,
	client: RexClient,
	resume: ResumePanes,
	retryMs = REX_RESUBSCRIBE_MS,
): () => void {
	let serverStartedAt = Number.POSITIVE_INFINITY;
	// Blocks Rex restored with something running in them, which stay.
	const adopted = new Set<string>();
	const syncing = new Map<string, Promise<void>>();

	const spaceBlock = async (blockId: string) => {
		const metas = await readBlockMetaMap(place, client);
		const meta = metas.get(blockId) ?? null;
		return blockOwnsRepo(meta, repo) ? meta : null;
	};

	const restoredShell = (blockId: string) =>
		restoredByServer(blockId, serverStartedAt) && !adopted.has(blockId);

	// One read and save at a time for a block, so an older list never lands last.
	const sync = (sessionId: string, blockId: string) => {
		const run = async () => {
			const meta = await spaceBlock(blockId);
			if (!meta) return;
			await syncBlockRecords(
				resume,
				meta.key,
				resumePaneOf(meta),
				sessionId,
				blockId,
				client,
			);
		};

		const next = (syncing.get(blockId) ?? Promise.resolve()).then(run);
		syncing.set(blockId, next);
		void next.finally(() => {
			if (syncing.get(blockId) === next) syncing.delete(blockId);
		});
	};

	return followRepoSession(
		repo,
		place,
		client,
		{
			async connected(sessionId) {
				const [started, listed] = await Promise.all([
					serverStartedAtMs(client),
					listBlocks(sessionId, client),
				]);
				if (!started.ok || !listed.ok) return false;
				// A block adopted before a restart is a new block's id after it.
				if (started.value !== serverStartedAt) adopted.clear();
				serverStartedAt = started.value;
				for (const block of listed.value) {
					const meta = await spaceBlock(block.block_id);
					if (!meta) continue;
					if (!restoredByServer(block.block_id, serverStartedAt)) {
						sync(sessionId, block.block_id);
						continue;
					}

					// A restored shell is closed and its pane started again with the
					// records it has; one running a program already brought it back.
					const proc = await readBlockProcess(
						sessionId,
						block.block_id,
						client,
					);
					if (!proc.ok || isRestoredShell(proc.value)) continue;
					// Rex emptied its records when it restored the block, so what it
					// holds now replaces the copy from before the restart.
					adopted.add(block.block_id);
					sync(sessionId, block.block_id);
				}

				return true;
			},

			event(sessionId, {type, payload}) {
				const blockId =
					typeof payload['block_id'] === 'string' ? payload['block_id'] : null;
				if (!blockId) return;
				// A restored shell's copy is what its pane restores, whatever Rex
				// now says about the block.
				if (restoredShell(blockId)) return;
				if (
					type === 'block_event' &&
					payload['creator_name'] === 'com.superlogical.terminal' &&
					payload['name'] === 'program_resume_changed'
				) {
					sync(sessionId, blockId);
					return;
				}

				// A block whose shell exited takes its records with it. One that
				// Pappardelle closed has no metadata left by now.
				if (type === 'block_closed') {
					void (async () => {
						const meta = await spaceBlock(blockId);
						if (meta)
							await resume.dropLaunch(meta.key, resumePaneOf(meta), blockId);
					})();
				}
			},
		},
		retryMs,
	);
}
