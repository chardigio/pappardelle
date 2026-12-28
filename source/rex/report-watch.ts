// Watching Rex's event stream for OSC 7501 program status updates on a repo's
// agent blocks, so the rail reflects status changes without waiting for a poll.

import {readBlockMetaMap, resolveBlockMeta} from './block-meta.ts';
import {
	blockOwnsRepo,
	invalidateRepoSession,
	listBlocks,
	resolveRepoSession,
	type RexPlace,
} from './blocks.ts';
import type {RexClient, RexEvent, RexEventStream} from './client.ts';

export const REX_RESUBSCRIBE_MS = 2000;

const TERMINAL_STATUS_EVENTS = new Set([
	'program_status_changed',
	'program_status_removed',
	'child_exited',
]);

export type RexSessionEvent = {type: string; payload: Record<string, unknown>};

/** What a follower of a repo's Rex session does with it. */
export type RexSessionFollower = {
	/**
	 * The stream (re)connected to `sessionId`, which events start reaching
	 * once this settles. False: try again later.
	 */
	connected(sessionId: string): Promise<boolean>;
	event(sessionId: string, event: RexSessionEvent): void;
	destroyed?(): void;
};

/**
 * Follow the events of the Rex session holding `repo`'s blocks, connecting
 * again when the session does not exist yet, is destroyed or the stream drops.
 */
export function followRepoSession(
	repo: string,
	place: RexPlace,
	client: RexClient,
	follower: RexSessionFollower,
	retryMs = REX_RESUBSCRIBE_MS,
): () => void {
	let stopped = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let stream: RexEventStream | undefined;
	let activeSessionId: string | null = null;

	const onEvent = (event: RexEvent) => {
		if (stopped) return;
		if (event.type === 'session_event' && activeSessionId) {
			const inner = event.payload['event'] as
				| {type?: unknown; payload?: Record<string, unknown>}
				| undefined;
			if (inner && typeof inner === 'object') {
				follower.event(activeSessionId, {
					type: typeof inner.type === 'string' ? inner.type : '',
					payload: inner.payload ?? {},
				});
			}

			return;
		}

		if (
			event.type === 'session_destroyed' &&
			event.payload['session_id'] === activeSessionId
		) {
			follower.destroyed?.();
			// Rex keeps the stream of a destroyed session open, so it never ends
			// by itself.
			stream?.close();
			stream = undefined;
			scheduleRetry();
		}
	};

	const scheduleRetry = () => {
		if (stopped || retryTimer) return;
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			// The session may be gone, and another in its place.
			invalidateRepoSession(repo, client);
			void connect();
		}, retryMs);
		retryTimer.unref();
	};

	const connect = async () => {
		if (stopped) return;
		stream?.close();
		stream = undefined;

		const resolved = await resolveRepoSession(repo, place, client, {
			create: false,
		});
		if (stopped) return;
		if (!resolved.ok || resolved.value.kind !== 'session') {
			scheduleRetry();
			return;
		}

		const {sessionId} = resolved.value;
		activeSessionId = sessionId;
		const ready = await follower.connected(sessionId);
		if (stopped) return;
		if (!ready) {
			scheduleRetry();
			return;
		}

		stream = client.streamEvents(
			{sessionId},
			{
				onEvent,
				onEnd() {
					stream = undefined;
					scheduleRetry();
				},
			},
		);
	};

	void connect();

	return () => {
		stopped = true;
		clearTimeout(retryTimer);
		retryTimer = undefined;
		stream?.close();
		stream = undefined;
	};
}

/**
 * Subscribe to the Rex session holding `repo`'s agent blocks and invoke
 * `listener(spaceKey)` whenever an agent's reported status may have changed.
 * Retries automatically if the session does not exist yet or the stream drops.
 */
export function watchRexReports(
	repo: string,
	place: RexPlace,
	client: RexClient,
	listener: (key: string) => void,
	retryMs = REX_RESUBSCRIBE_MS,
): () => void {
	let stopped = false;
	let subscriptions = 0;
	const blockToSpace = new Map<string, string>();

	const refreshMap = async (sessionId: string, notifyAll: boolean) => {
		const listed = await listBlocks(sessionId, client);
		if (stopped || !listed.ok) return;
		const metaMap = await readBlockMetaMap(place, client);
		const seen = new Set<string>();
		for (const block of listed.value) {
			const parsed = resolveBlockMeta(block, metaMap);
			if (blockOwnsRepo(parsed, repo) && parsed.kind === 'agent') {
				seen.add(block.block_id);
				const prev = blockToSpace.get(block.block_id);
				blockToSpace.set(block.block_id, parsed.key);
				if (notifyAll || prev === undefined) {
					listener(parsed.key);
				}
			}
		}

		for (const [blockId, key] of blockToSpace) {
			if (!seen.has(blockId)) {
				blockToSpace.delete(blockId);
				listener(key);
			}
		}
	};

	const stopFollowing = followRepoSession(
		repo,
		place,
		client,
		{
			async connected(sessionId) {
				// Seed map before streaming so immediate status events match right away.
				const listed = await listBlocks(sessionId, client);
				if (!listed.ok) return false;
				blockToSpace.clear();
				const metaMap = await readBlockMetaMap(place, client);
				for (const block of listed.value) {
					const parsed = resolveBlockMeta(block, metaMap);
					if (blockOwnsRepo(parsed, repo) && parsed.kind === 'agent') {
						blockToSpace.set(block.block_id, parsed.key);
					}
				}

				if (subscriptions > 0) {
					for (const key of new Set(blockToSpace.values())) listener(key);
				}

				subscriptions++;
				return true;
			},

			event(sessionId, {type, payload}) {
				if (type === 'block_created') {
					void refreshMap(sessionId, false);
					return;
				}

				if (type === 'block_closed') {
					const blockId =
						typeof payload['block_id'] === 'string'
							? payload['block_id']
							: null;
					if (blockId) {
						const key = blockToSpace.get(blockId);
						if (key) {
							blockToSpace.delete(blockId);
							listener(key);
						}
					}

					return;
				}

				if (type === 'block_event') {
					const {creator_name: creator, name, block_id: blockId} = payload;
					if (
						creator !== 'com.superlogical.terminal' ||
						typeof name !== 'string' ||
						!TERMINAL_STATUS_EVENTS.has(name) ||
						typeof blockId !== 'string'
					) {
						return;
					}

					const key = blockToSpace.get(blockId);
					if (key) {
						listener(key);
					} else {
						// Race: status arrived before `block_created` refresh finished.
						void refreshMap(sessionId, false);
					}
				}
			},

			destroyed() {
				for (const key of new Set(blockToSpace.values())) listener(key);
				blockToSpace.clear();
			},
		},
		retryMs,
	);

	return () => {
		stopped = true;
		stopFollowing();
	};
}
