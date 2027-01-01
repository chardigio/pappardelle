// Rex sessions, blocks, labels, and terminal operations.
//
// Each space's agent, companion main, and companion splits run as Rex terminal
// blocks (`com.superlogical.terminal.shell`) inside one Rex session for the
// repo. Blocks start detached (`session.new_block`) and keep running whether
// placed in the rail's window or detached.
//
// Because Rex blocks carry a single `label` string (up to 128 chars), Pappardelle
// encodes each block's ownership and split metadata in its label with a
// `pappa:` prefix, so state lives on the Rex server itself with no sidecar file.

import {Buffer} from 'node:buffer';
import {homedir} from 'node:os';
import path from 'node:path';
import type {AgentKey} from '../agent-keys.ts';
import {launchArgv} from '../agent-launch.ts';
import type {PaneLaunchFiles} from '../resume-launch.ts';
import type {KillOutcome, PreparedLaunch} from '../backend-port.ts';
import {isSplitDirection, type SplitDirection} from '../companion-splits.ts';
import {describeLockNotTaken, withFileLock} from '../file-lock.ts';
import {parsePaneWidth, type PaneWidth} from '../layout-sizing.ts';
import {
	statusPriority,
	type BlockingKind,
	type ProgramState,
	type ProgramStatusInfo,
} from '../program-status.ts';
import {createLogger} from '../logger.ts';
import {
	isRealRexClient,
	REX_LOCK_TIMEOUT_MS,
	rexArray,
	type RexClient,
} from './client.ts';
import {
	describeFailure,
	isAbsent,
	outcomeOf,
	succeeded,
	type RexResult,
} from './failure.ts';
import {batchRexKeys} from './keys.ts';
import {recallRepoSession, rememberRepoSession} from './repo-sessions.ts';

const log = createLogger('rex-blocks');

export const REX_TERMINAL_FLAVOR = 'com.superlogical.terminal.shell';

/** Where this process sits in Rex, read once in `readBackendEnv`. */
export type RexPlace = {
	/** `REX_SERVER`: explicit Rex server endpoint or host label, if set. */
	server: string | null;
	/** `REX_SESSION`: the Rex session this process runs in, if any. */
	sessionId: string | null;
	/** `REX_BLOCK`: the Rex block this process runs in, if any. */
	blockId: string | null;
};

export type RexSessionSummary = {
	session_id: string;
	label: string;
};

export type RexSessionClient = {
	client_id: string;
	connection_state?: string;
	info?: {name?: string};
};

export type RexBlockSummary = {
	block_id: string;
	label: string;
	creator_name?: string;
	flavor?: string;
	host_id?: string;
	placement: string;
	window_id?: string | null;
	owner?: string | null;
};

export type RexProcessInfo = {
	pid: number;
	user_id: number;
	user?: string;
	name: string;
	path?: string;
	invoked_path?: string;
	argv0?: string;
	cwd?: string;
	script?: string;
};

export type RexProcessResult = {
	last_exit: {exit_code?: number; error?: string} | null;
	child?: RexProcessInfo | null;
	foreground?: RexProcessInfo | null;
	ancestors?: RexProcessInfo[] | null;
	home?: string;
};

export type RexProgramStatusRecord = {
	id?: string;
	state: string;
	app?: string;
	effective_app?: string;
	kind?: string;
	progress?: number | null;
	title?: string;
	msg?: string;
	updated_at: string;
	owner?: {pid: number; name: string} | null;
};

export type RexTerminalSize = {
	columns: number;
	rows: number;
	cell_width_px: number;
	cell_height_px: number;
	owner: string | null;
};

// ---- Block labels ----

const LABEL_PREFIX = 'pappa:';

function encodePart(value: string): string {
	return value.replaceAll(
		/[%:|]|\p{Cc}/gu,
		char =>
			`%${char.codePointAt(0)!.toString(16).toUpperCase().padStart(2, '0')}`,
	);
}

function decodePart(value: string): string | null {
	try {
		return value.replaceAll(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
			String.fromCodePoint(Number.parseInt(hex, 16)),
		);
	} catch {
		return null;
	}
}

export type ParsedBlockLabel =
	| {kind: 'agent'; repo: string; key: string}
	| {kind: 'companion'; repo: string; key: string; seeded: boolean}
	| {
			kind: 'split';
			repo: string;
			key: string;
			name: string;
			split: SplitDirection;
			order: number;
			size: PaneWidth | null;
	  }
	| {
			kind: 'message';
			railBlockId: string;
			role: 'agent' | 'companion';
			seq: number;
	  };

export function agentBlockLabel(repo: string, key: string): string {
	return `${LABEL_PREFIX}a:${encodePart(repo)}:${encodePart(key)}`;
}

export function companionBlockLabel(
	repo: string,
	key: string,
	seeded = false,
): string {
	const base = `${LABEL_PREFIX}c:${encodePart(repo)}:${encodePart(key)}`;
	return seeded ? `${base}|s=1` : base;
}

export function splitBlockLabel(input: {
	repo: string;
	key: string;
	name: string;
	split: SplitDirection;
	order: number;
	size: PaneWidth | null;
}): string {
	const dir = input.split === 'right' ? 'r' : 'd';
	const order = Math.max(0, Math.floor(input.order)).toString(36);
	const base = `${LABEL_PREFIX}p:${encodePart(input.repo)}:${encodePart(input.key)}:${encodePart(input.name)}|d=${dir}|o=${order}`;
	return input.size === null
		? base
		: `${base}|w=${encodePart(String(input.size))}`;
}

export function messageBlockLabel(
	railBlockId: string,
	role: 'agent' | 'companion',
	seq: number,
): string {
	return `${LABEL_PREFIX}m:${encodePart(railBlockId)}:${role}:${seq}`;
}

export function parseBlockLabel(label: string): ParsedBlockLabel | null {
	if (!label.startsWith(LABEL_PREFIX)) return null;
	const [head, ...metaParts] = label.slice(LABEL_PREFIX.length).split('|');
	if (!head) return null;
	const parts = head.split(':');
	const meta = new Map<string, string>();
	for (const entry of metaParts) {
		const eq = entry.indexOf('=');
		if (eq > 0) meta.set(entry.slice(0, eq), entry.slice(eq + 1));
	}

	const kind = parts[0] ?? '';
	switch (kind) {
		case 'a': {
			if (parts.length !== 3) return null;
			const repo = decodePart(parts[1]!);
			const key = decodePart(parts[2]!);
			if (!repo || !key) return null;
			return {kind: 'agent', repo, key};
		}

		case 'c': {
			if (parts.length !== 3) return null;
			const repo = decodePart(parts[1]!);
			const key = decodePart(parts[2]!);
			if (!repo || !key) return null;
			return {kind: 'companion', repo, key, seeded: meta.get('s') === '1'};
		}

		case 'p': {
			if (parts.length !== 4) return null;
			const repo = decodePart(parts[1]!);
			const key = decodePart(parts[2]!);
			const name = decodePart(parts[3]!);
			if (!repo || !key || !name) return null;
			const rawDir = meta.get('d');
			const split = rawDir === 'r' ? 'right' : rawDir === 'd' ? 'down' : null;
			if (!isSplitDirection(split)) return null;
			const rawOrder = meta.get('o');
			const order = rawOrder ? Number.parseInt(rawOrder, 36) : 0;
			const rawSize = meta.get('w');
			const decodedSize = rawSize ? decodePart(rawSize) : null;
			const size = decodedSize ? parsePaneWidth(decodedSize) : null;
			return {
				kind: 'split',
				repo,
				key,
				name,
				split,
				order: Number.isFinite(order) ? order : 0,
				size,
			};
		}

		case 'm': {
			if (parts.length !== 4) return null;
			const railBlockId = decodePart(parts[1]!);
			const role = parts[2];
			const seq = Number(parts[3]);
			if (
				!railBlockId ||
				(role !== 'agent' && role !== 'companion') ||
				!Number.isFinite(seq)
			)
				return null;
			return {kind: 'message', railBlockId, role, seq};
		}

		default: {
			return null;
		}
	}
}

export function blockOwnsRepo(
	parsed: ParsedBlockLabel | null,
	repo: string,
): parsed is Extract<
	ParsedBlockLabel,
	{kind: 'agent' | 'companion' | 'split'}
> {
	return parsed !== null && parsed.kind !== 'message' && parsed.repo === repo;
}

/** Extract creation timestamp (ms since epoch) from a UUIDv7 `block:<uuid>` ID. */
export function blockCreatedAtMs(blockId: string): number | null {
	const match =
		/^block:([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
			blockId,
		);
	if (!match) return null;
	const ms = Number.parseInt(`${match[1]}${match[2]}`, 16);
	return Number.isFinite(ms) ? ms : null;
}

// ---- Session resolution ----

export function dedicatedSessionLabel(repo: string): string {
	return `pappardelle-${repo}`;
}

export async function listSessions(
	client: RexClient,
): Promise<RexResult<RexSessionSummary[]>> {
	const res = await client.call<{sessions?: RexSessionSummary[] | null}>(
		'session.list',
	);
	if (!res.ok) return res;
	return succeeded(rexArray<RexSessionSummary>(res.value.sessions));
}

export async function listBlocks(
	sessionId: string,
	client: RexClient,
): Promise<RexResult<RexBlockSummary[]>> {
	const res = await client.call<{blocks?: RexBlockSummary[] | null}>(
		'session.list_blocks',
		undefined,
		{sessionId},
	);
	if (!res.ok) return res;
	return succeeded(rexArray<RexBlockSummary>(res.value.blocks));
}

/** The clients attached to a session, without those Rex lost the connection to. */
export async function listSessionClients(
	sessionId: string,
	client: RexClient,
): Promise<RexResult<RexSessionClient[]>> {
	const res = await client.call<{clients?: RexSessionClient[] | null}>(
		'session.list_clients',
		undefined,
		{sessionId},
	);
	if (!res.ok) return res;
	return succeeded(
		rexArray<RexSessionClient>(res.value.clients).filter(
			c => c.connection_state !== 'lost',
		),
	);
}

/**
 * The Rex session this process runs in. Rex sets `REX_BLOCK` in every
 * terminal but `REX_SESSION` only in some releases, so when the session isn't
 * given it is the one that holds `place.blockId`.
 */
export async function placeSessionId(
	place: RexPlace,
	client: RexClient,
): Promise<RexResult<string | null>> {
	if (place.sessionId) return succeeded(place.sessionId);
	if (!place.blockId) return succeeded(null);
	const res = await client.call<{
		results?: Array<{status?: string; target?: {session_id?: string} | null}>;
	}>('target.resolve', {kinds: ['session'], queries: [place.blockId]});
	if (!res.ok) return res;
	const [result] = rexArray<{
		status?: string;
		target?: {session_id?: string} | null;
	}>(res.value.results);
	return succeeded(
		result?.status === 'resolved' ? (result.target?.session_id ?? null) : null,
	);
}

/**
 * `locked-out`: another process held the lock on creating the repo's session,
 * and creating one beside it could split the repo's blocks across two.
 */
export type ResolvedSession =
	| {kind: 'session'; sessionId: string; label: string}
	| {kind: 'none'}
	| {kind: 'locked-out'; reason: string};

const repoSessionCache = new WeakMap<RexClient, Map<string, string>>();

function sessionCacheFor(client: RexClient): Map<string, string> {
	let map = repoSessionCache.get(client);
	if (!map) {
		map = new Map();
		repoSessionCache.set(client, map);
	}

	return map;
}

/** Drop the cached session ID for `repo`, e.g. after `session_not_found`. */
export function invalidateRepoSession(repo: string, client: RexClient): void {
	repoSessionCache.get(client)?.delete(repo);
}

/** Where the cross-process locks of a Rex server's Pappardelle blocks live. */
export function rexLockDir(place: RexPlace): string {
	return place.server?.startsWith('unix://')
		? path.dirname(place.server.slice('unix://'.length))
		: path.join(homedir(), '.pappardelle');
}

/**
 * Find (or optionally create) the dedicated `pappardelle-<repo>` Rex session
 * holding `repo`'s rail and space blocks: the one remembered for the repo
 * whatever its label, else the one with that label. A session whose label was
 * changed gets it back.
 */
export async function resolveRepoSession(
	repo: string,
	place: RexPlace,
	client: RexClient,
	options: {create: boolean},
): Promise<RexResult<ResolvedSession>> {
	const dedicatedLabel = dedicatedSessionLabel(repo);
	const cache = sessionCacheFor(client);
	const cached = cache.get(repo);
	if (cached) {
		return succeeded({
			kind: 'session',
			sessionId: cached,
			label: dedicatedLabel,
		});
	}

	const remembered = recallRepoSession(repo, place, client);
	const find = (sessions: RexSessionSummary[]) =>
		sessions.find(s => s.session_id === remembered) ??
		sessions.find(s => s.label === dedicatedLabel);
	const adopt = async (
		sessionId: string,
		label: string,
	): Promise<RexResult<ResolvedSession>> => {
		if (label !== dedicatedLabel) {
			const relabeled = await client.call(
				'session.set_label',
				{label: dedicatedLabel},
				{sessionId},
			);
			if (!relabeled.ok)
				log.warn(
					`Could not label Rex session ${sessionId} ${dedicatedLabel}: ${describeFailure(relabeled.failure)}`,
				);
		}

		if (sessionId !== remembered)
			await rememberRepoSession(repo, place, client, sessionId);
		cache.set(repo, sessionId);
		return succeeded({kind: 'session', sessionId, label: dedicatedLabel});
	};

	const sessions = await listSessions(client);
	if (!sessions.ok) return sessions;

	const found = find(sessions.value);
	if (found) return adopt(found.session_id, found.label);

	if (!options.create) return succeeded({kind: 'none'});

	const createSession = async (): Promise<RexResult<ResolvedSession>> => {
		const recheck = await listSessions(client);
		if (!recheck.ok) return recheck;
		const existing = find(recheck.value);
		if (existing) return adopt(existing.session_id, existing.label);

		const created = await client.call<{session_id: string}>('session.create', {
			label: dedicatedLabel,
		});
		if (!created.ok) return created;
		return adopt(created.value.session_id, dedicatedLabel);
	};

	if (!isRealRexClient(client)) {
		return createSession();
	}

	const lockBase = rexLockDir(place);
	const safeRepo = repo.replaceAll(/[^a-zA-Z0-9._-]/g, '_');
	const locked = await withFileLock(
		path.join(lockBase, `rex-session-${safeRepo}`),
		createSession,
		{timeoutMs: REX_LOCK_TIMEOUT_MS},
	);
	return locked.kind === 'acquired'
		? locked.value
		: succeeded({kind: 'locked-out', reason: describeLockNotTaken(locked)});
}

// ---- Running and managing terminal blocks ----

/**
 * Turn a `PreparedLaunch` into the `command` argv passed to Rex with
 * `shell: "none"` and `login: false`.
 *
 * `login: false` avoids macOS `/usr/bin/login` running as uid 0 (which hides
 * `foreground.cwd` and prints `Last login:`), while `launchArgv` already
 * hands control back to the user's login shell when the command exits.
 */
export function buildRexCommand(
	launch: PreparedLaunch,
	wrapperPrefix?: readonly string[],
	files: PaneLaunchFiles = {},
): string[] {
	const argv = launchArgv(launch, files);
	const base =
		argv.length > 0 ? argv : [process.env['SHELL'] || '/bin/sh', '-l'];
	const wrapped =
		wrapperPrefix && wrapperPrefix.length > 0
			? [...wrapperPrefix, ...base]
			: base;
	const envPairs = Object.entries(launch.env).map(
		([key, value]) => `${key}=${value}`,
	);
	return envPairs.length > 0
		? ['/usr/bin/env', ...envPairs, ...wrapped]
		: wrapped;
}

export function terminalBlockOptions(
	launch: PreparedLaunch,
	wrapperPrefix?: readonly string[],
	files: PaneLaunchFiles = {},
): {
	shell: 'none';
	login: false;
	cwd: string;
	command: string[];
} {
	return {
		shell: 'none',
		login: false,
		cwd: launch.cwd,
		command: buildRexCommand(launch, wrapperPrefix, files),
	};
}

export async function createDetachedBlock(
	sessionId: string,
	input: {
		label: string;
		launch: PreparedLaunch;
		wrapperPrefix?: readonly string[];
		files?: PaneLaunchFiles;
	},
	client: RexClient,
): Promise<RexResult<string>> {
	const created = await client.call<{block_id?: string | null}>(
		'session.new_block',
		{
			flavor: REX_TERMINAL_FLAVOR,
			label: input.label,
			options: terminalBlockOptions(
				input.launch,
				input.wrapperPrefix,
				input.files,
			),
		},
		{sessionId},
	);
	if (!created.ok) return created;
	const blockId = created.value.block_id;
	if (!blockId) {
		return {
			ok: false,
			failure: {
				kind: 'other',
				transport: null,
				call: 'session.new_block',
				message: 'session.new_block returned no block_id',
				hint: null,
			},
		};
	}

	return succeeded(blockId);
}

export async function closeBlock(
	sessionId: string,
	blockId: string,
	client: RexClient,
): Promise<KillOutcome> {
	const res = await client.call(
		'block.close',
		{block_id: blockId},
		{sessionId},
	);
	if (res.ok || isAbsent(res.failure)) return {kind: 'killed'};
	return outcomeOf(res.failure);
}

export async function setBlockLabel(
	sessionId: string,
	blockId: string,
	label: string,
	client: RexClient,
): Promise<RexResult<void>> {
	const res = await client.call(
		'session.set_block_label',
		{block_id: blockId, label},
		{sessionId},
	);
	return res.ok ? succeeded(undefined) : res;
}

export async function readBlockProcess(
	sessionId: string,
	blockId: string,
	client: RexClient,
): Promise<RexResult<RexProcessResult>> {
	const res = await client.call<RexProcessResult>(
		'com.superlogical.terminal.process',
		{block_id: blockId, args: {}},
		{sessionId},
	);
	if (!res.ok) return res;
	// Lua omits nil fields when encoding JSON, so normalize missing `last_exit` to null.
	return succeeded({...res.value, last_exit: res.value.last_exit ?? null});
}

export async function readBlockProgramStatus(
	sessionId: string,
	blockId: string,
	client: RexClient,
): Promise<RexResult<RexProgramStatusRecord[]>> {
	const res = await client.call<{records?: RexProgramStatusRecord[]}>(
		'com.superlogical.terminal.program_status',
		{block_id: blockId, args: {}},
		{sessionId},
	);
	if (!res.ok) return res;
	return succeeded(rexArray<RexProgramStatusRecord>(res.value.records));
}

export async function readBlockSize(
	sessionId: string,
	blockId: string,
	client: RexClient,
): Promise<RexResult<RexTerminalSize>> {
	const res = await client.call<RexTerminalSize>(
		'com.superlogical.terminal.size',
		{block_id: blockId, args: {}},
		{sessionId},
	);
	if (!res.ok) return res;
	// Lua omits nil fields when encoding JSON, so normalize missing `owner` to null.
	return succeeded({...res.value, owner: res.value.owner ?? null});
}

const MAX_FORMAT_BYTES = 983_040;
const TAIL_BLOB_BYTES = 262_144;
const DEFAULT_ROWS = 24;

/**
 * Expand CSI CUF (`ESC[nC` / `ESC[C`) and ECH (`ESC[nX` / `ESC[X`) blank-cell
 * sequences into spaces so `stripVTControlCharacters` preserves column gaps
 * emitted by Rex's `vt` formatter (matching `tmux capture-pane -e`).
 */
export function withBlankCells(vt: string): string {
	let out = '';
	let index = 0;
	while (index < vt.length) {
		const start = vt.indexOf('\u001B[', index);
		if (start === -1) {
			out += vt.slice(index);
			break;
		}

		let cursor = start + 2;
		while (cursor < vt.length) {
			const code = vt.codePointAt(cursor) ?? 0;
			if (code < 0x30 || code > 0x39) break;
			cursor++;
		}

		if (cursor < vt.length && (vt[cursor] === 'C' || vt[cursor] === 'X')) {
			out += vt.slice(index, start);
			const digits = vt.slice(start + 2, cursor);
			const parsed = digits === '' ? 1 : Number(digits);
			const count = Math.min(parsed === 0 ? 1 : parsed, 1024);
			out += ' '.repeat(count);
			index = cursor + 1;
		} else {
			out += vt.slice(index, start + 2);
			index = start + 2;
		}
	}

	return out;
}

/**
 * Read a terminal block's visible screen plus `lines` of scrollback above it.
 * Uses `max_bytes` + `blob_read` from the tail so huge scrollbacks never fail
 * with `too_large`.
 */
export async function readBlockScreen(
	sessionId: string,
	blockId: string,
	options: {format: 'text' | 'vt'; lines: number},
	client: RexClient,
): Promise<RexResult<string>> {
	const [formatted, sized] = await Promise.all([
		client.call<{
			content?: string;
			id?: number;
			total?: number;
			eof?: boolean;
		}>(
			'com.superlogical.terminal.format',
			{
				block_id: blockId,
				args: {
					format: options.format,
					trim: true,
					unwrap: true,
					max_bytes: MAX_FORMAT_BYTES,
				},
			},
			{sessionId},
		),
		readBlockSize(sessionId, blockId, client),
	]);
	if (!formatted.ok) return formatted;

	let raw = formatted.value.content ?? '';
	if (formatted.value.id !== undefined && !formatted.value.eof) {
		const blobId = formatted.value.id;
		const total = formatted.value.total ?? Buffer.byteLength(raw);
		let offset = Math.max(0, total - TAIL_BLOB_BYTES);
		const chunks: string[] = [];
		for (;;) {
			const chunk = await client.call<{
				data?: string;
				eof?: boolean;
			}>(
				'com.superlogical.terminal.blob_read',
				{
					block_id: blockId,
					args: {id: blobId, offset, max_bytes: TAIL_BLOB_BYTES},
				},
				{sessionId},
			);
			if (!chunk.ok) return chunk;
			const data = chunk.value.data ?? '';
			chunks.push(data);
			if (chunk.value.eof || data.length === 0) break;
			offset += Buffer.byteLength(data);
		}

		raw = chunks.join('');
	}

	const expanded = options.format === 'vt' ? withBlankCells(raw) : raw;
	const normalized = expanded.replaceAll('\r\n', '\n');
	const rows =
		sized.ok && sized.value.rows > 0 ? sized.value.rows : DEFAULT_ROWS;
	const keep = Math.max(1, rows + Math.max(0, options.lines));
	const allLines = normalized.split('\n');
	return succeeded(allLines.slice(-keep).join('\n'));
}

// Rex rejects control messages over 64 KiB; chunk large pastes well below that
// limit (accounting for JSON escaping overhead) without splitting surrogate pairs.
const MAX_PASTE_CHUNK_BYTES = 24_000;

function splitPasteChunks(text: string): string[] {
	if (Buffer.byteLength(text, 'utf8') <= MAX_PASTE_CHUNK_BYTES) return [text];
	const chunks: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(text.length, start + MAX_PASTE_CHUNK_BYTES);
		while (
			end > start &&
			Buffer.byteLength(text.slice(start, end), 'utf8') > MAX_PASTE_CHUNK_BYTES
		) {
			end = start + Math.max(1, Math.floor((end - start) / 2));
		}

		// Do not split a UTF-16 surrogate pair across chunks: `codePointAt(end - 1)`
		// is > 0xffff iff index `end - 1` is the high surrogate of a pair whose low
		// surrogate sits at `end`.
		if (end < text.length) {
			const cp = text.codePointAt(end - 1) ?? 0;
			if (cp > 0xffff && end > start + 1) {
				end--;
			}
		}

		chunks.push(text.slice(start, end));
		start = end;
	}

	return chunks;
}

export async function pasteIntoBlock(
	sessionId: string,
	blockId: string,
	text: string,
	client: RexClient,
): Promise<RexResult<void>> {
	for (const chunk of splitPasteChunks(text)) {
		const res = await client.call(
			'block.event',
			{
				block_id: blockId,
				event: {type: 'paste', payload: {text: chunk}},
			},
			{sessionId},
		);
		if (!res.ok) return res;
	}

	return succeeded(undefined);
}

export async function writeToBlock(
	sessionId: string,
	blockId: string,
	data: string,
	client: RexClient,
): Promise<RexResult<void>> {
	const res = await client.call(
		'com.superlogical.terminal.write',
		{block_id: blockId, args: {data}},
		{sessionId},
	);
	return res.ok ? succeeded(undefined) : res;
}

export async function pressKeysInBlock(
	sessionId: string,
	blockId: string,
	keys: readonly AgentKey[],
	client: RexClient,
): Promise<
	| {kind: 'sent'}
	| {kind: 'unsupported'; key: AgentKey}
	| {kind: 'error'; result: Extract<RexResult<void>, {ok: false}>}
> {
	const batched = batchRexKeys(keys);
	if (!batched.ok) return {kind: 'unsupported', key: batched.unsupported};
	for (const batch of batched.batches) {
		const res =
			batch.kind === 'keys'
				? await client.sendKeys(sessionId, blockId, batch.specs)
				: await writeToBlock(sessionId, blockId, batch.data, client);
		if (!res.ok) return {kind: 'error', result: res};
	}

	return {kind: 'sent'};
}

// ---- OSC 7501 program status ----

const PROGRAM_STATES: readonly ProgramState[] = [
	'idle',
	'working',
	'done',
	'blocked',
	'error',
];
const BLOCKING_KINDS: readonly BlockingKind[] = [
	'permission',
	'question',
	'auth',
];

function parseState(raw: string): ProgramState | null {
	return PROGRAM_STATES.find(state => state === raw) ?? null;
}

/**
 * Pick the highest-priority OSC 7501 record from Rex's `program_status` list,
 * matching `ProgramStatusStore.status()` priority rules.
 */
export function pickProgramStatus(
	records: readonly RexProgramStatusRecord[],
): {info: ProgramStatusInfo; updatedAt: number} | null {
	const valid = records
		.map(record => ({
			record,
			state: parseState(record.state),
			updatedAt: Date.parse(record.updated_at) || 0,
			id: record.id ?? '',
		}))
		.filter(
			(entry): entry is typeof entry & {state: ProgramState} =>
				entry.state !== null,
		);
	if (valid.length === 0) return null;

	valid.sort(
		(a, b) =>
			statusPriority[b.state] - statusPriority[a.state] ||
			Number(b.id === '') - Number(a.id === '') ||
			b.updatedAt - a.updatedAt ||
			a.id.localeCompare(b.id),
	);

	const best = valid[0]!;
	const info: ProgramStatusInfo = {status: best.state};
	if (best.id) info.id = best.id;
	const app = best.record.effective_app || best.record.app;
	if (app) info.app = app;
	const kind = BLOCKING_KINDS.find(k => k === best.record.kind);
	if (kind) info.kind = kind;
	if (typeof best.record.progress === 'number')
		info.progress = best.record.progress;
	if (best.record.title) info.title = best.record.title;
	if (best.record.msg) info.message = best.record.msg;
	return {info, updatedAt: best.updatedAt};
}
