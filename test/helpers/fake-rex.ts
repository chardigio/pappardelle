// In-memory fake Rex server implementing `RexClient`.
//
// Models sessions, windows, tiled binary split trees with fractional rects,
// detached vs placed blocks, terminal output/input, process state, OSC 7501
// program status records, connected clients, and live event streams.

import type {
	RexBlockSummary,
	RexProcessResult,
	RexProgramStatusRecord,
	RexTerminalSize,
} from '../../source/rex/blocks.ts';
import type {
	RexClient,
	RexEvent,
	RexEventStream,
} from '../../source/rex/client.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	type RexResult,
} from '../../source/rex/failure.ts';
import type {
	RexLayoutNode,
	RexRect,
	RexSessionView,
	RexSplitNode,
	RexViewWindow,
} from '../../source/rex/layout-tree.ts';

export type FakeRexBlock = {
	block_id: string;
	session_id: string;
	label: string;
	flavor: string;
	cwd: string;
	command: string[];
	placement: 'detached' | 'placed';
	window_id: string | null;
	exited: boolean;
	exitCode: number | null;
	screen: string;
	cols: number;
	rows: number;
	records: RexProgramStatusRecord[];
	/** OSC 7577 records, as `program_resume_records` lists them. */
	resumeRecords: FakeRexResumeRecord[];
	/** Rex restored it after a restart: only the user's shell runs in it. */
	restoredShell: boolean;
	/** The program in front of the block's command, `cat` unless a test says. */
	foreground?: string;
};

export type FakeRexResumeRecord = {
	owner: {pid: number; name: string};
	program: string;
	cwd?: string;
	reported_at: string;
	chosen?: boolean;
	command: string[];
};

type FakeNode =
	| {kind: 'leaf'; blockId: string}
	| {
			kind: 'split';
			splitId: string;
			direction: 'horizontal' | 'vertical';
			ratio: number;
			before: FakeNode;
			after: FakeNode;
	  };

type FakeFloatingLayer = {
	layer_id: string;
	bounds: RexRect;
	blockId: string;
	previousFocused: string | null;
};

type FakeWindow = {
	window_id: string;
	label: string;
	focused_block_id: string | null;
	zoomed_block_id: string | null;
	layout: FakeNode | null;
	floatingLayers: FakeFloatingLayer[];
};

type FakeSession = {
	session_id: string;
	label: string;
	revision: number;
	active_window_id: string | null;
	windows: FakeWindow[];
	blocks: Map<string, FakeRexBlock>;
};

export type FakeRexClientInfo = {
	client_id: string;
	kind: 'app' | 'cli';
	/** What the client calls itself, such as `rexling` for the phone app. */
	name?: string;
	connectionState?: 'connected' | 'lost';
	allowPerform?: boolean;
};

export const DESKTOP_APP: FakeRexClientInfo = {
	client_id: 'client:desk',
	kind: 'app',
	name: 'Rex Rune',
};
export const PHONE_APP: FakeRexClientInfo = {
	client_id: 'client:phone',
	kind: 'app',
	name: 'rexling',
};

export type FakeRexOptions = {
	windowCols?: number;
	windowRows?: number;
	clients?: FakeRexClientInfo[];
};

function computeLayoutNode(node: FakeNode, rect: RexRect): RexLayoutNode {
	if (node.kind === 'leaf') {
		return {rect, block_id: node.blockId};
	}

	const [x, y, w, h] = rect;
	const beforeRect: RexRect =
		node.direction === 'horizontal'
			? [x, y, w * node.ratio, h]
			: [x, y, w, h * node.ratio];
	const afterRect: RexRect =
		node.direction === 'horizontal'
			? [x + w * node.ratio, y, w * (1 - node.ratio), h]
			: [x, y + h * node.ratio, w, h * (1 - node.ratio)];
	const split: RexSplitNode = {
		split_id: node.splitId,
		direction: node.direction,
		ratio: node.ratio,
		before: computeLayoutNode(node.before, beforeRect),
		after: computeLayoutNode(node.after, afterRect),
	};
	return {rect, split};
}

function collectLeafIds(node: FakeNode | null): string[] {
	if (!node) return [];
	if (node.kind === 'leaf') return [node.blockId];
	return [...collectLeafIds(node.before), ...collectLeafIds(node.after)];
}

function containsLeaf(node: FakeNode | null, blockId: string): boolean {
	return collectLeafIds(node).includes(blockId);
}

function removeLeaf(node: FakeNode | null, blockId: string): FakeNode | null {
	if (!node) return null;
	if (node.kind === 'leaf') {
		return node.blockId === blockId ? null : node;
	}

	const before = removeLeaf(node.before, blockId);
	const after = removeLeaf(node.after, blockId);
	if (!before) return after;
	if (!after) return before;
	return {...node, before, after};
}

function insertBesideLeaf(
	node: FakeNode,
	anchorId: string,
	newBlockId: string,
	direction: 'horizontal' | 'vertical',
	side: 'before' | 'after',
	ratio: number,
	splitId: string,
): {node: FakeNode; inserted: boolean} {
	if (node.kind === 'leaf') {
		if (node.blockId !== anchorId) return {node, inserted: false};
		const newLeaf: FakeNode = {kind: 'leaf', blockId: newBlockId};
		return {
			inserted: true,
			node: {
				kind: 'split',
				splitId,
				direction,
				ratio,
				before: side === 'before' ? newLeaf : node,
				after: side === 'before' ? node : newLeaf,
			},
		};
	}

	const left = insertBesideLeaf(
		node.before,
		anchorId,
		newBlockId,
		direction,
		side,
		ratio,
		splitId,
	);
	if (left.inserted) {
		return {inserted: true, node: {...node, before: left.node}};
	}

	const right = insertBesideLeaf(
		node.after,
		anchorId,
		newBlockId,
		direction,
		side,
		ratio,
		splitId,
	);
	if (right.inserted) {
		return {inserted: true, node: {...node, after: right.node}};
	}

	return {node, inserted: false};
}

function resizeInnermostSplit(
	node: FakeNode | null,
	direction: 'horizontal' | 'vertical',
	beforeId: string,
	afterId: string,
	ratio: number,
): boolean {
	if (!node || node.kind === 'leaf') return false;
	if (resizeInnermostSplit(node.before, direction, beforeId, afterId, ratio)) {
		return true;
	}

	if (resizeInnermostSplit(node.after, direction, beforeId, afterId, ratio)) {
		return true;
	}

	if (
		node.direction === direction &&
		containsLeaf(node.before, beforeId) &&
		containsLeaf(node.after, afterId)
	) {
		node.ratio = ratio;
		return true;
	}

	return false;
}

export function fakeRex(options: FakeRexOptions = {}) {
	let windowCols = options.windowCols ?? 160;
	let windowRows = options.windowRows ?? 50;
	const clients: FakeRexClientInfo[] = options.clients ?? [];

	let seq = 0;
	// UUIDv7 ids whose time says what came first, after the server started.
	let lastMs = Date.now();
	let serverStartedAtMs = lastMs;
	const tick = () => {
		lastMs = Math.max(Date.now(), lastMs + 1);
		return lastMs;
	};

	const nextId = (prefix: string) => {
		const time = tick().toString(16).padStart(12, '0');
		return `${prefix}:${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${String(++seq).padStart(12, '0')}`;
	};

	const sessions = new Map<string, FakeSession>();
	const calls: Array<{method: string; sessionId?: string; args?: unknown}> = [];
	/** The methods of each `callInOrder`, which are in `calls` too. */
	const batches: string[][] = [];
	const sentKeys: Array<{sessionId: string; blockId: string; keys: string[]}> =
		[];
	const subscribers: Array<{
		sessionId?: string;
		onEvent: (event: RexEvent) => void;
		onEnd: (reason: string) => void;
	}> = [];

	const emitTopLevelEvent = (
		type: string,
		payload: Record<string, unknown>,
	) => {
		const event: RexEvent = {type, payload};
		const snapshot = [...subscribers];
		for (const sub of snapshot) {
			if (!sub.sessionId) {
				sub.onEvent(event);
			}
		}
	};

	const emitSessionEvent = (
		sessionId: string,
		type: string,
		payload: Record<string, unknown>,
	) => {
		const wrapped: RexEvent = {
			type: 'session_event',
			payload: {session_id: sessionId, event: {type, payload}},
		};
		const snapshot = [...subscribers];
		for (const sub of snapshot) {
			if (!sub.sessionId || sub.sessionId === sessionId) {
				sub.onEvent(wrapped);
			}
		}
	};

	const syncWindowBlockSizes = (session: FakeSession, win: FakeWindow) => {
		if (!win.layout) return;
		const tree = computeLayoutNode(win.layout, [0, 0, 1, 1]);
		const visit = (node: RexLayoutNode) => {
			if (node.block_id) {
				const blk = session.blocks.get(node.block_id);
				if (blk) {
					blk.cols = Math.max(1, Math.round(node.rect[2] * windowCols));
					blk.rows = Math.max(1, Math.round(node.rect[3] * windowRows));
				}
			}

			if (node.split) {
				visit(node.split.before);
				visit(node.split.after);
			}
		};

		visit(tree);
	};

	const viewOf = (session: FakeSession): RexSessionView => {
		const windows: RexViewWindow[] = session.windows.map(win => {
			syncWindowBlockSizes(session, win);
			const layout = win.layout
				? computeLayoutNode(win.layout, [0, 0, 1, 1])
				: null;
			const leafIds = collectLeafIds(win.layout);
			return {
				window_id: win.window_id,
				label: win.label,
				focused_block_id: win.focused_block_id,
				zoomed_block_id: win.zoomed_block_id,
				layers: [
					{
						layer_id: `layer:${win.window_id}`,
						kind: 'tiled',
						bounds: [0, 0, 1, 1],
						layout,
						blocks: leafIds
							.map(id => session.blocks.get(id))
							.filter((b): b is FakeRexBlock => b !== undefined)
							.map(b => ({
								block_id: b.block_id,
								label: b.label,
								creator_name: 'com.superlogical.terminal',
								flavor: b.flavor,
							})),
					},
					...win.floatingLayers.map(layer => {
						const blk = session.blocks.get(layer.blockId);
						return {
							layer_id: layer.layer_id,
							kind: 'floating',
							bounds: layer.bounds,
							layout: {rect: layer.bounds, block_id: layer.blockId},
							blocks: blk
								? [
										{
											block_id: blk.block_id,
											label: blk.label,
											creator_name: 'com.superlogical.terminal',
											flavor: blk.flavor,
										},
									]
								: [],
						};
					}),
				],
			};
		});

		return {
			revision: session.revision,
			session_id: session.session_id,
			label: session.label,
			active_window_id: session.active_window_id,
			windows,
		};
	};

	const makeBlock = (
		session: FakeSession,
		spec: {label?: string; flavor?: string; options?: Record<string, unknown>},
	): FakeRexBlock => {
		const opts = spec.options ?? {};
		const block: FakeRexBlock = {
			block_id: nextId('block'),
			session_id: session.session_id,
			label: spec.label ?? 'shell',
			flavor: spec.flavor ?? 'com.superlogical.terminal.shell',
			cwd: typeof opts['cwd'] === 'string' ? opts['cwd'] : '/',
			command: Array.isArray(opts['command'])
				? (opts['command'] as string[])
				: [],
			placement: 'detached',
			window_id: null,
			exited: false,
			exitCode: null,
			screen: '',
			cols: 80,
			rows: 24,
			records: [],
			resumeRecords: [],
			restoredShell: false,
		};
		session.blocks.set(block.block_id, block);
		return block;
	};

	const createSession = (label?: string): FakeSession => {
		const session: FakeSession = {
			session_id: nextId('session'),
			label: label || `session-${seq}`,
			revision: 0,
			active_window_id: null,
			windows: [],
			blocks: new Map(),
		};
		sessions.set(session.session_id, session);
		return session;
	};

	const detachFromWindows = (session: FakeSession, blockId: string) => {
		for (let i = session.windows.length - 1; i >= 0; i--) {
			const win = session.windows[i]!;
			const floatingIdx = win.floatingLayers.findIndex(
				l => l.blockId === blockId,
			);
			if (floatingIdx !== -1) {
				win.floatingLayers.splice(floatingIdx, 1);
				if (win.focused_block_id === blockId) {
					win.focused_block_id =
						win.floatingLayers.at(-1)?.blockId ??
						collectLeafIds(win.layout)[0] ??
						null;
				}

				if (!win.layout && win.floatingLayers.length === 0) {
					session.windows.splice(i, 1);
					if (session.active_window_id === win.window_id) {
						session.active_window_id = session.windows[0]?.window_id ?? null;
					}
				}

				continue;
			}

			if (!containsLeaf(win.layout, blockId)) continue;
			win.layout = removeLeaf(win.layout, blockId);
			if (!win.layout && win.floatingLayers.length === 0) {
				session.windows.splice(i, 1);
				if (session.active_window_id === win.window_id) {
					session.active_window_id = session.windows[0]?.window_id ?? null;
				}
			} else if (win.focused_block_id === blockId) {
				win.focused_block_id = collectLeafIds(win.layout)[0] ?? null;
			}
		}

		const blk = session.blocks.get(blockId);
		if (blk) {
			blk.placement = 'detached';
			blk.window_id = null;
		}
	};

	const client: RexClient = {
		async call<T = Record<string, unknown>>(
			method: string,
			args?: Record<string, unknown>,
			callOptions?: {sessionId?: string},
		): Promise<RexResult<T>> {
			calls.push({method, sessionId: callOptions?.sessionId, args});
			const sessionId =
				callOptions?.sessionId ??
				(typeof args?.['session_id'] === 'string'
					? args['session_id']
					: undefined);

			const needSession = (): RexResult<FakeSession> => {
				if (!sessionId) {
					return failed(
						reportedFailure({
							call: method,
							code: 'bad_request',
							message: 'session_id is required',
						}),
					);
				}

				const found = sessions.get(sessionId);
				if (!found) {
					return failed(
						reportedFailure({
							call: method,
							code: 'session_not_found',
							message: `session ${sessionId} not found`,
						}),
					);
				}

				return succeeded(found);
			};

			switch (method) {
				case 'server.status': {
					return succeeded({
						started_at: new Date(serverStartedAtMs).toISOString(),
					} as T);
				}

				case 'com.superlogical.terminal.program_resume_records': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					return succeeded({records: blk.resumeRecords} as T);
				}

				case 'session.list': {
					return succeeded({
						sessions: [...sessions.values()].map(s => ({
							session_id: s.session_id,
							label: s.label,
						})),
					} as T);
				}

				case 'target.resolve': {
					const queries = Array.isArray(args?.['queries'])
						? (args['queries'] as string[])
						: [];
					return succeeded({
						results: queries.map(query => {
							const holder = [...sessions.values()].find(s =>
								s.blocks.has(query),
							);
							return holder
								? {
										query,
										status: 'resolved',
										target: {
											kind: 'session',
											session_id: holder.session_id,
											label: holder.label,
										},
									}
								: {query, status: 'not_found'};
						}),
					} as T);
				}

				case 'session.create': {
					const label =
						typeof args?.['label'] === 'string' ? args['label'] : undefined;
					const session = createSession(label);
					return succeeded({session_id: session.session_id} as T);
				}

				case 'session.destroy': {
					const s = needSession();
					if (!s.ok) return s;
					sessions.delete(s.value.session_id);
					// As Rex does, the session's own streams hear of it and stay open.
					const streams = [...subscribers];
					for (const sub of streams)
						if (!sub.sessionId || sub.sessionId === s.value.session_id)
							sub.onEvent({
								type: 'session_destroyed',
								payload: {session_id: s.value.session_id},
							});
					return succeeded({} as T);
				}

				case 'session.list_blocks': {
					const s = needSession();
					if (!s.ok) return s;
					const blocks: RexBlockSummary[] = [...s.value.blocks.values()].map(
						b => ({
							block_id: b.block_id,
							label: b.label,
							creator_name: 'com.superlogical.terminal',
							flavor: b.flavor,
							placement: b.placement,
							window_id: b.window_id,
						}),
					);
					return succeeded({blocks} as T);
				}

				case 'session.describe_block': {
					const s = needSession();
					if (!s.ok) return s;
					const bid = String(args?.['block_id'] ?? '');
					const b = s.value.blocks.get(bid);
					if (!b) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${bid} not found`,
							}),
						);
					}

					return succeeded({
						block: {
							block_id: b.block_id,
							label: b.label,
							creator_name: 'com.superlogical.terminal',
							flavor: b.flavor,
							placement: b.placement,
							window_id: b.window_id,
						},
					} as T);
				}

				case 'session.new_block': {
					const s = needSession();
					if (!s.ok) return s;
					const blk = makeBlock(s.value, {
						label:
							typeof args?.['label'] === 'string' ? args['label'] : undefined,
						flavor:
							typeof args?.['flavor'] === 'string' ? args['flavor'] : undefined,
						options: args?.['options'] as Record<string, unknown> | undefined,
					});
					emitSessionEvent(s.value.session_id, 'block_created', {
						block_id: blk.block_id,
					});
					return succeeded({
						block_id: blk.block_id,
						revision: s.value.revision,
					} as T);
				}

				case 'session.new_window': {
					const s = needSession();
					if (!s.ok) return s;
					const layout = args?.['layout'] as
						| {
								block?: {
									label?: string;
									flavor?: string;
									options?: Record<string, unknown>;
								};
						  }
						| undefined;
					const blk = makeBlock(s.value, layout?.block ?? {});
					const win: FakeWindow = {
						window_id: nextId('window'),
						label:
							typeof args?.['window_label'] === 'string'
								? args['window_label']
								: 'window',
						focused_block_id: blk.block_id,
						zoomed_block_id: null,
						layout: {kind: 'leaf', blockId: blk.block_id},
						floatingLayers: [],
					};
					blk.placement = 'placed';
					blk.window_id = win.window_id;
					s.value.windows.push(win);
					s.value.active_window_id = win.window_id;
					s.value.revision++;
					syncWindowBlockSizes(s.value, win);
					return succeeded({
						window_id: win.window_id,
						block_ids: [blk.block_id],
						revision: s.value.revision,
					} as T);
				}

				case 'session.view': {
					const s = needSession();
					if (!s.ok) return s;
					return succeeded(viewOf(s.value) as T);
				}

				case 'session.move_block': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const anchorId = String(args?.['anchor_block_id'] ?? '');
					const direction =
						args?.['direction'] === 'vertical' ? 'vertical' : 'horizontal';
					const side = args?.['side'] === 'before' ? 'before' : 'after';
					const ratio =
						typeof args?.['ratio'] === 'number' ? args['ratio'] : 0.5;
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					const targetWin = s.value.windows.find(w =>
						containsLeaf(w.layout, anchorId),
					);
					if (!targetWin || !targetWin.layout) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `anchor ${anchorId} not placed`,
							}),
						);
					}

					detachFromWindows(s.value, blockId);
					const splitId = nextId('split');
					const res = insertBesideLeaf(
						targetWin.layout,
						anchorId,
						blockId,
						direction,
						side,
						ratio,
						splitId,
					);
					targetWin.layout = res.node;
					blk.placement = 'placed';
					blk.window_id = targetWin.window_id;
					if (args?.['focus']) targetWin.focused_block_id = blk.block_id;
					s.value.revision++;
					syncWindowBlockSizes(s.value, targetWin);
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({
						created_split_id: splitId,
						revision: s.value.revision,
					} as T);
				}

				case 'session.detach_block': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					if (!s.value.blocks.has(blockId)) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					detachFromWindows(s.value, blockId);
					s.value.revision++;
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({revision: s.value.revision} as T);
				}

				case 'session.resize_pane': {
					const s = needSession();
					if (!s.ok) return s;
					const direction =
						args?.['direction'] === 'vertical' ? 'vertical' : 'horizontal';
					const beforeId = String(args?.['before_block_id'] ?? '');
					const afterId = String(args?.['after_block_id'] ?? '');
					const ratio = Number(args?.['ratio'] ?? 0.5);
					const win = s.value.windows.find(
						w =>
							containsLeaf(w.layout, beforeId) &&
							containsLeaf(w.layout, afterId),
					);
					if (
						!win ||
						!resizeInnermostSplit(
							win.layout,
							direction,
							beforeId,
							afterId,
							ratio,
						)
					) {
						return failed(
							reportedFailure({
								call: method,
								code: 'bad_request',
								message: `no ${direction} split separates ${beforeId} and ${afterId}`,
							}),
						);
					}

					s.value.revision++;
					syncWindowBlockSizes(s.value, win);
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({revision: s.value.revision} as T);
				}

				case 'session.focus_block': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const win = s.value.windows.find(
						w =>
							containsLeaf(w.layout, blockId) ||
							w.floatingLayers.some(l => l.blockId === blockId),
					);
					if (!win) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not placed`,
							}),
						);
					}

					win.focused_block_id = blockId;
					s.value.active_window_id = win.window_id;
					s.value.revision++;
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({revision: s.value.revision} as T);
				}

				case 'session.float_block': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const win = s.value.windows.find(w =>
						containsLeaf(w.layout, blockId),
					);
					if (!win) {
						const alreadyFloating = s.value.windows.some(w =>
							w.floatingLayers.some(l => l.blockId === blockId),
						);
						return failed(
							reportedFailure({
								call: method,
								code: alreadyFloating ? 'bad_request' : 'not_found',
								message: alreadyFloating
									? `block ${blockId} is already floating`
									: `block ${blockId} not in window layout`,
							}),
						);
					}

					const rawBounds = args?.['bounds'];
					const bounds: RexRect =
						Array.isArray(rawBounds) && rawBounds.length === 4
							? [
									Number(rawBounds[0]),
									Number(rawBounds[1]),
									Number(rawBounds[2]),
									Number(rawBounds[3]),
								]
							: [0.1, 0.1, 0.8, 0.8];
					win.layout = removeLeaf(win.layout, blockId);
					win.zoomed_block_id = null;
					const layerId = nextId('layer');
					win.floatingLayers.push({
						layer_id: layerId,
						bounds,
						blockId,
						previousFocused: win.focused_block_id,
					});
					s.value.revision++;
					syncWindowBlockSizes(s.value, win);
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({
						layer_id: layerId,
						revision: s.value.revision,
					} as T);
				}

				case 'session.list_clients': {
					const s = needSession();
					if (!s.ok) return s;
					return succeeded({
						clients: clients.map(c => ({
							client_id: c.client_id,
							info: {kind: c.kind, name: c.name},
							connection_state: c.connectionState ?? 'connected',
						})),
					} as T);
				}

				case 'session.set_block_label': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					blk.label = String(args?.['label'] ?? '');
					if (blk.placement === 'placed') s.value.revision++;
					return succeeded({revision: s.value.revision} as T);
				}

				case 'session.set_label': {
					const s = needSession();
					if (!s.ok) return s;
					s.value.label = String(args?.['label'] ?? '');
					return succeeded({} as T);
				}

				case 'session.set_window_label': {
					const s = needSession();
					if (!s.ok) return s;
					const winId = String(args?.['window_id'] ?? '');
					const win = s.value.windows.find(w => w.window_id === winId);
					if (!win) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `window ${winId} not found`,
							}),
						);
					}

					win.label = String(args?.['label'] ?? '');
					s.value.revision++;
					return succeeded({revision: s.value.revision} as T);
				}

				case 'session.new_layer': {
					const s = needSession();
					if (!s.ok) return s;
					const winId =
						typeof args?.['window_id'] === 'string'
							? args['window_id']
							: s.value.active_window_id;
					const win = s.value.windows.find(w => w.window_id === winId);
					if (!win) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `window ${String(winId)} not found`,
							}),
						);
					}

					const layout = args?.['layout'] as
						| {
								block?: {
									label?: string;
									flavor?: string;
									options?: Record<string, unknown>;
								};
						  }
						| undefined;
					const bounds = (args?.['bounds'] as RexRect | undefined) ?? [
						0.1, 0.1, 0.8, 0.8,
					];
					const blk = makeBlock(s.value, layout?.block ?? {});
					blk.placement = 'placed';
					blk.window_id = win.window_id;
					blk.cols = Math.max(1, Math.round(bounds[2] * windowCols));
					blk.rows = Math.max(1, Math.round(bounds[3] * windowRows));
					const layerId = nextId('layer');
					win.floatingLayers.push({
						layer_id: layerId,
						bounds,
						blockId: blk.block_id,
						previousFocused: win.focused_block_id,
					});
					if (args?.['focus']) win.focused_block_id = blk.block_id;
					s.value.revision++;
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({
						layer_id: layerId,
						block_ids: [blk.block_id],
						revision: s.value.revision,
					} as T);
				}

				case 'session.close_layer': {
					const s = needSession();
					if (!s.ok) return s;
					const layerId = String(args?.['layer_id'] ?? '');
					let foundWin: FakeWindow | undefined;
					let foundIdx = -1;
					for (const win of s.value.windows) {
						const idx = win.floatingLayers.findIndex(
							l => l.layer_id === layerId,
						);
						if (idx !== -1) {
							foundWin = win;
							foundIdx = idx;
							break;
						}
					}

					if (!foundWin || foundIdx === -1) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `layer ${layerId} not found`,
							}),
						);
					}

					const [removed] = foundWin.floatingLayers.splice(foundIdx, 1);
					s.value.blocks.delete(removed!.blockId);
					if (foundWin.focused_block_id === removed!.blockId) {
						foundWin.focused_block_id = removed!.previousFocused;
					}

					s.value.revision++;
					emitSessionEvent(s.value.session_id, 'layer_closed', {
						layer_id: layerId,
					});
					emitSessionEvent(s.value.session_id, 'session_view_changed', {
						revision: s.value.revision,
					});
					return succeeded({revision: s.value.revision} as T);
				}

				case 'block.close': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					if (!s.value.blocks.has(blockId)) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					detachFromWindows(s.value, blockId);
					s.value.blocks.delete(blockId);
					s.value.revision++;
					emitSessionEvent(s.value.session_id, 'block_closed', {
						block_id: blockId,
					});
					return succeeded({
						block_id: blockId,
						revision: s.value.revision,
					} as T);
				}

				case 'block.event': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					const event = args?.['event'] as
						| {type?: string; payload?: {text?: string}}
						| undefined;
					if (
						event?.type === 'paste' &&
						typeof event.payload?.text === 'string'
					) {
						blk.screen += event.payload.text;
					}

					return succeeded({} as T);
				}

				case 'com.superlogical.terminal.write': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					const data = String(
						(args?.['args'] as {data?: string} | undefined)?.data ?? '',
					);
					blk.screen += data;
					return succeeded({bytes_written: data.length} as T);
				}

				case 'com.superlogical.terminal.format': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					return succeeded({content: blk.screen, eof: true} as T);
				}

				case 'com.superlogical.terminal.process': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					const proc: RexProcessResult = blk.exited
						? {last_exit: {exit_code: blk.exitCode ?? 0}}
						: blk.restoredShell
							? {
									last_exit: null,
									child: {pid: 1000, user_id: 502, name: 'zsh', cwd: blk.cwd},
									foreground: {
										pid: 1000,
										user_id: 502,
										name: 'zsh',
										cwd: blk.cwd,
									},
								}
							: {
									last_exit: null,
									child: {
										pid: 1000,
										user_id: 502,
										name: 'sh',
										argv0: blk.command[0] ?? 'sh',
										cwd: blk.cwd,
									},
									foreground: {
										pid: 1001,
										user_id: 502,
										name: blk.foreground ?? 'cat',
										cwd: blk.cwd,
									},
								};
					return succeeded(proc as T);
				}

				case 'com.superlogical.terminal.program_status': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					return succeeded({records: blk.records} as T);
				}

				case 'com.superlogical.terminal.size': {
					const s = needSession();
					if (!s.ok) return s;
					const blockId = String(args?.['block_id'] ?? '');
					const blk = s.value.blocks.get(blockId);
					if (!blk) {
						return failed(
							reportedFailure({
								call: method,
								code: 'not_found',
								message: `block ${blockId} not found`,
							}),
						);
					}

					const size: RexTerminalSize = {
						columns: blk.cols,
						rows: blk.rows,
						cell_width_px: 8,
						cell_height_px: 16,
						owner: null,
					};
					return succeeded(size as T);
				}

				case 'client.list': {
					return succeeded({
						clients: clients.map(c => ({
							client_id: c.client_id,
							info: {kind: c.kind},
						})),
					} as T);
				}

				case 'client.perform': {
					const cid = String(args?.['client_id'] ?? '');
					const found = clients.find(c => c.client_id === cid);
					if (!found?.allowPerform) {
						return failed(
							reportedFailure({
								call: method,
								code: 'bad_request',
								message: 'Remote Control is disabled',
							}),
						);
					}

					return succeeded({} as T);
				}

				default: {
					return failed(
						reportedFailure({
							call: method,
							code: 'method_not_found',
							message: `unknown fake method ${method}`,
						}),
					);
				}
			}
		},

		async callInOrder(ordered, callOptions) {
			batches.push(ordered.map(({method}) => method));
			const results: Array<RexResult<Record<string, unknown>>> = [];
			for (const {method, args} of ordered) {
				const result = await client.call(method, args, callOptions);
				results.push(result);
				if (!result.ok) break;
			}

			return results;
		},

		async sendKeys(sessionId, blockId, keys) {
			const s = sessions.get(sessionId);
			const blk = s?.blocks.get(blockId);
			if (!blk) {
				return failed(
					reportedFailure({
						call: 'send-key',
						code: 'not_found',
						message: `block ${blockId} not found`,
					}),
				);
			}

			sentKeys.push({sessionId, blockId, keys: [...keys]});
			for (const k of keys) {
				if (k === 'enter') blk.screen += '\n';
			}

			return succeeded(undefined);
		},

		streamEvents(streamOptions, handlers): RexEventStream {
			const sub = {
				sessionId: streamOptions.sessionId,
				onEvent: handlers.onEvent,
				onEnd: handlers.onEnd,
			};
			subscribers.push(sub);
			return {
				close() {
					const idx = subscribers.indexOf(sub);
					if (idx !== -1) subscribers.splice(idx, 1);
				},
			};
		},
	};

	return {
		client,
		sessions,
		calls,
		batches,
		sentKeys,
		/** Create a session with one window holding a rail block, returning its IDs. */
		createRailSession(label = 'work'): {
			sessionId: string;
			windowId: string;
			railBlockId: string;
		} {
			const session = createSession(label);
			const rail = makeBlock(session, {label: 'shell'});
			const win: FakeWindow = {
				window_id: nextId('window'),
				label: 'Window 1',
				focused_block_id: rail.block_id,
				zoomed_block_id: null,
				layout: {kind: 'leaf', blockId: rail.block_id},
				floatingLayers: [],
			};
			rail.placement = 'placed';
			rail.window_id = win.window_id;
			session.windows.push(win);
			session.active_window_id = win.window_id;
			syncWindowBlockSizes(session, win);
			return {
				sessionId: session.session_id,
				windowId: win.window_id,
				railBlockId: rail.block_id,
			};
		},
		/** Report OSC 7501 status on a block and emit `program_status_changed`. */
		reportStatus(
			sessionId: string,
			blockId: string,
			records: RexProgramStatusRecord[],
		) {
			const blk = sessions.get(sessionId)?.blocks.get(blockId);
			if (!blk) throw new Error(`block ${blockId} not found`);
			blk.records = records;
			emitSessionEvent(sessionId, 'block_event', {
				block_id: blockId,
				creator_name: 'com.superlogical.terminal',
				name: 'program_status_changed',
				payload: {id: '', reason: 'report'},
			});
		},
		/** Report OSC 7577 records on a block and emit `program_resume_changed`. */
		reportResume(
			sessionId: string,
			blockId: string,
			records: FakeRexResumeRecord[],
		) {
			const blk = sessions.get(sessionId)?.blocks.get(blockId);
			if (!blk) throw new Error(`block ${blockId} not found`);
			blk.resumeRecords = records;
			emitSessionEvent(sessionId, 'block_event', {
				block_id: blockId,
				creator_name: 'com.superlogical.terminal',
				name: 'program_resume_changed',
				payload: {records, reason: 'report'},
			});
		},
		/**
		 * Stop and start the server as Rex does: every session, block and label
		 * comes back, each block running the user's shell with no records.
		 * `restoredPrograms` names blocks a trust rule brought back running.
		 */
		restartServer(restoredPrograms: readonly string[] = []) {
			const streams = [...subscribers];
			subscribers.splice(0);
			for (const sub of streams) sub.onEnd('server stopped');
			serverStartedAtMs = tick();
			for (const s of sessions.values())
				for (const blk of s.blocks.values()) {
					blk.resumeRecords = [];
					blk.restoredShell = !restoredPrograms.includes(blk.block_id);
				}
		},
		/** A block's program ended, and Rex closed the block. */
		exitBlock(sessionId: string, blockId: string) {
			const s = sessions.get(sessionId);
			if (!s?.blocks.has(blockId))
				throw new Error(`block ${blockId} not found`);
			detachFromWindows(s, blockId);
			s.blocks.delete(blockId);
			emitSessionEvent(sessionId, 'block_closed', {block_id: blockId});
		},
		/** Simulate a user resizing the window. */
		resizeWindow(cols: number, rows: number) {
			windowCols = cols;
			windowRows = rows;
			for (const s of sessions.values()) {
				for (const w of s.windows) syncWindowBlockSizes(s, w);
			}
		},
		/** Simulate a user dragging the border between two placed blocks externally. */
		dragBorder(
			sessionId: string,
			direction: 'horizontal' | 'vertical',
			beforeId: string,
			afterId: string,
			ratio: number,
		) {
			const s = sessions.get(sessionId);
			if (!s) throw new Error(`session ${sessionId} not found`);
			const win = s.windows.find(
				w =>
					containsLeaf(w.layout, beforeId) && containsLeaf(w.layout, afterId),
			);
			if (
				!win ||
				!resizeInnermostSplit(win.layout, direction, beforeId, afterId, ratio)
			) {
				throw new Error('no split to drag');
			}

			s.revision++;
			syncWindowBlockSizes(s, win);
			emitSessionEvent(sessionId, 'session_view_changed', {
				revision: s.revision,
			});
		},
		/** Replace the connected clients list and emit a top-level client event. */
		setClients(
			next: FakeRexClientInfo[],
			eventType:
				| 'client_joined'
				| 'client_left'
				| 'client_changed' = 'client_changed',
		) {
			clients.splice(0, clients.length, ...next);
			emitTopLevelEvent(eventType, {clients: next.length});
		},
		/** Emit a top-level Rex event to server-wide subscribers. */
		emitTopLevelEvent,
		/** Emit an event on one session, as the server wraps it in `session_event`. */
		emitSessionEvent,
		/** Drop all active event streams to test reconnect behavior. */
		dropStreams() {
			const snapshot = [...subscribers];
			for (const sub of snapshot) {
				const idx = subscribers.indexOf(sub);
				if (idx !== -1) subscribers.splice(idx, 1);
				sub.onEnd('dropped');
			}
		},
	};
}
