// Sous-chef global key binding for the `rex` backend.
//
// Rex binds keys server-wide through the server's `init.lua` config file and
// pushes updates to every connected client on `server.config_reload`. Because
// `server.config_reload` hashes `init.lua` itself to decide whether clients
// must re-fetch their keymap, Pappardelle writes the per-session dispatch
// table to a sibling `pappardelle-sous-chef-keys.lua` file and keeps a small
// fenced `pcall(dofile, ...)` block in `init.lua` carrying that file's short
// hash. Keys only fire inside Pappardelle's own sessions; in every other Rex
// session the handler returns `false` so the key reaches the focused block.
//
// The same file trusts the rail's own resume command, so a Rex server that
// restarts brings the rail back running Pappardelle instead of a shell.

import {createHash} from 'node:crypto';
import {
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import {dirname, join} from 'node:path';
import {parseAgentKeys} from '../agent-keys.ts';
import type {BindOutcome, GlobalKeyBinding} from '../backend-port.ts';
import {createLogger} from '../logger.ts';
import {railResumeArgv} from '../tui-sessions.ts';
import {rexArray, type RexClient} from './client.ts';
import {withFileLock} from './file-lock.ts';
import {rexKeyStep} from './keys.ts';

const log = createLogger('rex-sous-chef-key');

const HELPER_FILENAME = 'pappardelle-sous-chef-keys.lua';
const STATE_FILENAME = 'pappardelle-sous-chef-keys.json';
const BLOCK_START_PREFIX = '-- pappardelle-sous-chef-keys:start';
const BLOCK_END = '-- pappardelle-sous-chef-keys:end';
const REX_PLAIN_BIND_CHAR = /^[a-z\d',\-./;=[\\\]`]$/;

export type RexSousChefEntry = {
	key: string;
	command: string;
};

export type RexSessionBindings = Record<string, RexSousChefEntry>;

type KeymapBinding = {
	keys?: string[];
	action?: string;
};

type KeymapResponse = {
	config?: {
		path?: string;
	};
	bindings?: KeymapBinding[];
};

type SessionListEntry = {
	session_id: string;
};

type SessionListResponse = {
	sessions?: SessionListEntry[];
};

type ConfigDiagnostic = {
	severity?: string;
	source?: string;
	message?: string;
};

type ConfigReloadResponse = {
	generation?: number;
	diagnostics?: ConfigDiagnostic[];
};

/**
 * Translate a tmux key name (such as `M-s`, `C-g`, `C-M-s`, `F12`) into a
 * Rex `rex.bind` key spec (`alt+s`, `ctrl+g`, `ctrl+alt+s`, `f12`), or null
 * when the key cannot be represented as a Rex binding.
 */
export function tmuxKeyToRexBind(tmuxKey: string): string | null {
	const result = parseAgentKeys([tmuxKey]);
	if (result.kind !== 'keys') return null;
	const parsed = result.keys[0];
	if (!parsed) return null;

	if (parsed.kind === 'named' || parsed.kind === 'fn') {
		const step = rexKeyStep(parsed);
		if (step?.kind !== 'key') return null;
		// Rex canonicalizes `escape` to `esc` in `client.keymap`.
		return step.spec.replace(/(^|\+)escape$/, '$1esc');
	}

	const {char, mods} = parsed;
	if (mods.ctrl || mods.alt) {
		const step = rexKeyStep(parsed);
		return step?.kind === 'key' ? step.spec : null;
	}

	if (/^[A-Z]$/.test(char)) {
		return `shift+${char.toLowerCase()}`;
	}

	if (REX_PLAIN_BIND_CHAR.test(char)) {
		return mods.shift ? `shift+${char}` : char;
	}

	return null;
}

function luaString(value: string): string {
	let out = '"';
	for (const ch of value) {
		switch (ch) {
			case '\\': {
				out += '\\\\';
				break;
			}

			case '"': {
				out += '\\"';
				break;
			}

			case '\n': {
				out += '\\n';
				break;
			}

			case '\r': {
				out += '\\r';
				break;
			}

			case '\t': {
				out += '\\t';
				break;
			}

			default: {
				const code = ch.codePointAt(0) ?? 0;
				out +=
					code < 0x20 || code === 0x7f
						? `\\${String(code).padStart(3, '0')}`
						: ch;
			}
		}
	}

	return `${out}"`;
}

/** Generate the self-contained Lua helper that registers per-session handlers. */
export function renderHelperLua(
	entries: Readonly<Record<string, Readonly<RexSessionBindings>>>,
	railArgv: readonly string[],
): string {
	const trust = `rex.set("resume.trust.pappardelle", {command = {${railArgv
		.map(arg => luaString(arg))
		.join(', ')}}})`;
	const byKey = new Map<string, Array<[string, string]>>();
	for (const sessionId of Object.keys(entries).sort()) {
		const sessionBindings = entries[sessionId];
		if (!sessionBindings) continue;
		const ids = Object.keys(sessionBindings);
		const orderedIds = ids.includes('sous_chef')
			? ['sous_chef', ...ids.filter(id => id !== 'sous_chef')]
			: ids;
		const claimedKeys = new Set<string>();
		for (const id of orderedIds) {
			const entry = sessionBindings[id];
			if (!entry) continue;
			const key = canonicalRexKey(entry.key);
			if (claimedKeys.has(key)) continue;
			claimedKeys.add(key);
			const list = byKey.get(key) ?? [];
			list.push([sessionId, entry.command]);
			byKey.set(key, list);
		}
	}

	if (byKey.size === 0) {
		return `-- Managed by Pappardelle. No active sous-chef key bindings.\n${trust}\n`;
	}

	const lines: string[] = [
		'-- Managed by Pappardelle. Updated automatically while Pappardelle runs.',
		trust,
		'',
		'local bindings = {',
	];
	for (const key of [...byKey.keys()].sort()) {
		lines.push(`  [${luaString(key)}] = {`);
		for (const [sessionId, command] of byKey.get(key)!) {
			lines.push(`    [${luaString(sessionId)}] = ${luaString(command)},`);
		}

		lines.push('  },');
	}

	lines.push(
		'}',
		'',
		'for spec, by_session in pairs(bindings) do',
		'  rex.bind(spec, function(ctx)',
		'    local cmd = by_session[ctx.session_id]',
		'    if not cmd then return false end',
		'    -- Rex terminates unwaited child processes when the handler returns.',
		'    pcall(function()',
		'      local proc = rex.exec.start({"/bin/sh", "-c", cmd})',
		'      if proc then proc:wait() end',
		'    end)',
		'    return true',
		'  end)',
		'end',
		'',
	);
	return lines.join('\n');
}

function shortHash(content: string): string {
	return createHash('sha256').update(content).digest('hex').slice(0, 12);
}

const FENCED_BLOCK_RE =
	/-- pappardelle-sous-chef-keys:start[^\n]*\n[\s\S]*?-- pappardelle-sous-chef-keys:end/;

/**
 * Insert, update, or remove Pappardelle's fenced loader block in `init.lua`
 * while preserving every other byte untouched.
 */
export function updateInitLuaContent(
	existing: string | null,
	helperPath: string,
	helperHash: string | null,
): string | null {
	if (helperHash === null) {
		if (existing === null) return null;
		const match = FENCED_BLOCK_RE.exec(existing);
		if (!match) return existing;
		const before = existing.slice(0, match.index);
		const after = existing.slice(match.index + match[0].length);
		// Strip only the separator newlines Pappardelle itself inserted around the
		// block, without altering blank lines elsewhere in the user's config.
		if (before === '' && (after === '' || after === '\n')) {
			return '';
		}

		if (after === '' && before.endsWith('\n\n')) {
			return before.slice(0, -2);
		}

		if (after === '\n' && before.endsWith('\n\n')) {
			return before.slice(0, -1);
		}

		if (before === '' && after.startsWith('\n\n')) {
			return after.slice(2);
		}

		if (before.endsWith('\n\n') && after.startsWith('\n')) {
			return before.slice(0, -1) + after.slice(1);
		}

		return before + (after.startsWith('\n') ? after.slice(1) : after);
	}

	const block = [
		`${BLOCK_START_PREFIX} ${helperHash}`,
		`pcall(dofile, ${luaString(helperPath)})`,
		BLOCK_END,
	].join('\n');

	if (existing === null || existing.trim().length === 0) {
		return `${block}\n`;
	}

	const match = FENCED_BLOCK_RE.exec(existing);
	if (match) {
		return (
			existing.slice(0, match.index) +
			block +
			existing.slice(match.index + match[0].length)
		);
	}

	return existing.endsWith('\n')
		? `${existing}\n${block}\n`
		: `${existing}\n\n${block}`;
}

function readOptionalFile(path: string): string | null {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return null;
	}
}

function readState(statePath: string): Record<string, RexSessionBindings> {
	const raw = readOptionalFile(statePath);
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {};
		}

		const out: Record<string, RexSessionBindings> = {};
		for (const [sessionId, sessionValue] of Object.entries(
			parsed as Record<string, unknown>,
		)) {
			if (
				!sessionValue ||
				typeof sessionValue !== 'object' ||
				Array.isArray(sessionValue)
			) {
				continue;
			}

			const bindings: RexSessionBindings = {};
			for (const [id, entryValue] of Object.entries(
				sessionValue as Record<string, unknown>,
			)) {
				if (
					entryValue &&
					typeof entryValue === 'object' &&
					typeof (entryValue as {key?: unknown}).key === 'string' &&
					typeof (entryValue as {command?: unknown}).command === 'string'
				) {
					bindings[id] = {
						key: (entryValue as {key: string}).key,
						command: (entryValue as {command: string}).command,
					};
				}
			}

			if (Object.keys(bindings).length > 0) {
				out[sessionId] = bindings;
			}
		}

		return out;
	} catch {
		return {};
	}
}

/** Write atomically, resolving an existing symlink so dotfiles stay linked. */
function writeAtomic(targetPath: string, content: string): void {
	let destPath = targetPath;
	try {
		if (lstatSync(targetPath).isSymbolicLink()) {
			destPath = realpathSync(targetPath);
		}
	} catch {
		// File does not exist yet; create it at targetPath.
	}

	const dir = dirname(destPath);
	mkdirSync(dir, {recursive: true});
	const tmp = join(
		dir,
		`.pappardelle-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
	);
	try {
		writeFileSync(tmp, content, 'utf8');
		renameSync(tmp, destPath);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Best-effort cleanup of temp file.
		}

		throw error;
	}
}

function canonicalRexKey(spec: string): string {
	return spec.replace(/(^|\+)escape$/, '$1esc');
}

function keymapHasBinding(keymap: KeymapResponse, rexKey: string): boolean {
	const wanted = canonicalRexKey(rexKey);
	for (const binding of rexArray<KeymapBinding>(keymap.bindings)) {
		const keys = rexArray<string>(binding.keys);
		if (
			binding.action === 'client.key.forward' &&
			keys.length === 1 &&
			keys[0] !== undefined &&
			canonicalRexKey(keys[0]) === wanted
		) {
			return true;
		}
	}

	return false;
}

/**
 * Bind or clear a batch of session-scoped global keys for one Rex session.
 *
 * Reads the Rex server's active `init.lua` path from `client.keymap`, updates
 * the sibling helper module and fenced loader block atomically under a file
 * lock, and triggers a single `server.config_reload` so connected Rex clients
 * pick up the changes live. Passing an empty `bindings` list (or all null keys)
 * removes all bindings for `sessionId`.
 */
export async function bindRexSessionKeys(
	sessionId: string,
	bindings: readonly GlobalKeyBinding[],
	client: RexClient,
	railArgv: readonly string[] = railResumeArgv(),
): Promise<BindOutcome> {
	const orderedBindings = [
		...bindings.filter(b => b.id === 'sous_chef'),
		...bindings.filter(b => b.id !== 'sous_chef'),
	];
	const resolved: RexSessionBindings = {};
	const claimedKeys = new Set<string>();
	let hadUnsupportedKey = false;

	for (const binding of orderedBindings) {
		if (binding.key === null) continue;
		const translated = tmuxKeyToRexBind(binding.key);
		if (translated === null) {
			hadUnsupportedKey = true;
			log.warn(`Unsupported Rex key binding for ${binding.id}: ${binding.key}`);
			continue;
		}

		const rexKey = canonicalRexKey(translated);
		if (claimedKeys.has(rexKey)) continue;
		claimedKeys.add(rexKey);
		resolved[binding.id] = {key: rexKey, command: binding.command};
	}

	const clearing = claimedKeys.size === 0;

	const keymapRes = await client.call<KeymapResponse>('client.keymap', {});
	if (!keymapRes.ok) {
		return {kind: 'unsupported'};
	}

	const configPath = keymapRes.value.config?.path;
	if (!configPath) {
		return {kind: 'unsupported'};
	}

	const configDir = dirname(configPath);
	const helperPath = join(configDir, HELPER_FILENAME);
	const statePath = join(configDir, STATE_FILENAME);

	return withFileLock(statePath, async () => {
		const entries = new Map(Object.entries(readState(statePath)));

		// Drop bindings for sessions that no longer exist on the server.
		const sessionsRes = await client.call<SessionListResponse>(
			'session.list',
			{},
		);
		if (sessionsRes.ok) {
			const liveIds = new Set(
				rexArray<SessionListEntry>(sessionsRes.value.sessions).map(
					s => s.session_id,
				),
			);
			for (const id of entries.keys()) {
				if (id !== sessionId && !liveIds.has(id)) {
					entries.delete(id);
				}
			}
		}

		if (clearing) {
			const hadEntry = entries.delete(sessionId);
			const existingInit = readOptionalFile(configPath);
			const hasManagedBlock =
				existingInit !== null && FENCED_BLOCK_RE.test(existingInit);
			if (!hadEntry && !hasManagedBlock) {
				return hadUnsupportedKey ? {kind: 'unsupported'} : {kind: 'cleared'};
			}
		} else {
			entries.set(sessionId, resolved);
		}

		const entriesObj = Object.fromEntries(entries);
		const activeCount = entries.size;
		const nextHelper = renderHelperLua(entriesObj, railArgv);
		const existingHelper = readOptionalFile(helperPath);
		const existingInit = readOptionalFile(configPath);
		const nextInit = updateInitLuaContent(
			existingInit,
			helperPath,
			activeCount > 0 ? shortHash(nextHelper) : null,
		);

		const helperChanged = existingHelper !== nextHelper;
		const initChanged = nextInit !== existingInit;
		const missingFromKeymap = [...claimedKeys].some(
			rexKey => !keymapHasBinding(keymapRes.value, rexKey),
		);
		const needsReload = helperChanged || initChanged || missingFromKeymap;

		try {
			if (activeCount > 0 || readOptionalFile(statePath) !== null) {
				writeAtomic(statePath, `${JSON.stringify(entriesObj, null, 2)}\n`);
			}

			if (helperChanged) {
				writeAtomic(helperPath, nextHelper);
			}

			if (initChanged && nextInit !== null) {
				writeAtomic(configPath, nextInit);
			}
		} catch (error) {
			log.warn(
				'Could not update Rex sous-chef key config',
				error instanceof Error ? error : undefined,
			);
			return {
				kind: 'failed',
				reason:
					error instanceof Error
						? error.message
						: 'Could not write Rex config file',
			};
		}

		if (needsReload) {
			const reloadRes = await client.call<ConfigReloadResponse>(
				'server.config_reload',
				{},
			);
			if (!reloadRes.ok) {
				return {kind: 'unsupported'};
			}

			const helperError = rexArray<ConfigDiagnostic>(
				reloadRes.value.diagnostics,
			).find(
				d =>
					d.severity === 'error' &&
					(d.source?.startsWith(HELPER_FILENAME) ?? false),
			);
			if (helperError) {
				log.warn(
					`Rex rejected sous-chef key binding: ${helperError.message ?? 'config error'}`,
				);
				return {kind: 'unsupported'};
			}
		}

		if (clearing) {
			return hadUnsupportedKey ? {kind: 'unsupported'} : {kind: 'cleared'};
		}

		return {kind: 'bound'};
	});
}

/**
 * Bind or clear the sous-chef jump key for one Rex session.
 */
export async function bindRexSousChefKey(
	sessionId: string,
	key: string | null,
	command: string,
	client: RexClient,
): Promise<BindOutcome> {
	return bindRexSessionKeys(
		sessionId,
		key === null ? [] : [{id: 'sous_chef', key, command}],
		client,
	);
}
