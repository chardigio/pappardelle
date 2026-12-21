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

import {
	lstat,
	mkdir,
	realpath,
	rename,
	unlink,
	writeFile,
} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {parseAgentKeys} from '../agent-keys.ts';
import type {BindOutcome, GlobalKeyBinding} from '../backend-port.ts';
import {describeLockNotTaken, withFileLock} from '../file-lock.ts';
import {createLogger} from '../logger.ts';
import {sha256} from '../program-resume.ts';
import {railResumeArgv} from '../tui-sessions.ts';
import {REX_LOCK_TIMEOUT_MS, rexArray, type RexClient} from './client.ts';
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

export type RexSessionMeta = {
	repo: string;
	cwd: string;
	dbPath: string;
	railBlockId?: string;
	/** Present only in sous-chef mode: the emoji the picker shows before main, '' for none. */
	sousChefEmoji?: string;
};

type StoredSessionState = {
	bindings: RexSessionBindings;
	meta?: RexSessionMeta;
};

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

/** Generate the self-contained Lua helper that registers per-session handlers and Cmd+K actions. */
export function renderHelperLua(
	entries: Readonly<Record<string, Readonly<RexSessionBindings>>>,
	railArgv: readonly string[],
	sessionMeta: Readonly<Record<string, Readonly<RexSessionMeta>>> = {},
): string {
	const trust = `rex.set("resume.trust.pappardelle", {command = {${railArgv
		.map(arg => luaString(arg))
		.join(', ')}}})`;
	const byKey = new Map<string, Array<[string, string]>>();
	const byAction = new Map<string, Array<[string, string]>>();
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

			const actionList = byAction.get(id) ?? [];
			actionList.push([sessionId, entry.command]);
			byAction.set(id, actionList);
		}
	}

	const metaSessionIds = Object.keys(sessionMeta).sort();
	if (byKey.size === 0 && metaSessionIds.length === 0) {
		return `-- Managed by Pappardelle. No active sous-chef key bindings.\n${trust}\n`;
	}

	const lines: string[] = [
		'-- Managed by Pappardelle. Updated automatically while Pappardelle runs.',
		trust,
		'',
		`local cli_argv = {${railArgv.map(arg => luaString(arg)).join(', ')}}`,
		'',
		'local function run_shell(cmd)',
		'  -- Rex terminates unwaited child processes when the handler returns.',
		'  pcall(function()',
		'    local proc = rex.exec.start({"/bin/sh", "-c", cmd})',
		'    if proc then proc:wait() end',
		'  end)',
		'end',
		'',
		'local function exec_cli(extra_args, cwd, db_path)',
		'  local argv = {}',
		'  for _, a in ipairs(cli_argv) do table.insert(argv, a) end',
		'  for _, a in ipairs(extra_args) do table.insert(argv, a) end',
		'  local opts = {}',
		'  if cwd and cwd ~= "" then opts.cwd = cwd end',
		'  if db_path and db_path ~= "" then opts.env = {PAPPARDELLE_STATE_DB = db_path} end',
		'  local ok, res = pcall(function()',
		'    local proc = rex.exec.start(argv, opts)',
		'    if not proc then return nil end',
		'    return proc:wait()',
		'  end)',
		'  if ok then return res end',
		'  return nil',
		'end',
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
		'    run_shell(cmd)',
		'    return true',
		'  end)',
		'end',
		'',
		'local action_commands = {',
	);
	for (const id of [...byAction.keys()].sort()) {
		lines.push(`  [${luaString(id)}] = {`);
		for (const [sessionId, command] of byAction.get(id)!) {
			lines.push(`    [${luaString(sessionId)}] = ${luaString(command)},`);
		}

		lines.push('  },');
	}

	lines.push('}', '', 'local session_meta = {');
	for (const sessionId of metaSessionIds) {
		const meta = sessionMeta[sessionId];
		if (!meta) continue;
		const fields = [
			`repo = ${luaString(meta.repo)}`,
			`cwd = ${luaString(meta.cwd)}`,
			`db_path = ${luaString(meta.dbPath)}`,
			...(meta.railBlockId
				? [`rail_block_id = ${luaString(meta.railBlockId)}`]
				: []),
			...(meta.sousChefEmoji === undefined
				? []
				: [`sous_chef_emoji = ${luaString(meta.sousChefEmoji)}`]),
		];
		lines.push(`  [${luaString(sessionId)}] = {${fields.join(', ')}},`);
	}

	lines.push(
		'}',
		'',
		'local function pick_session(table_by_session, ctx)',
		'  if ctx and ctx.session_id and table_by_session[ctx.session_id] then',
		'    return ctx.session_id, table_by_session[ctx.session_id]',
		'  end',
		'  local only_id, only_val = nil, nil',
		'  for sid, val in pairs(table_by_session) do',
		'    if only_id ~= nil then return nil, nil end',
		'    only_id, only_val = sid, val',
		'  end',
		'  return only_id, only_val',
		'end',
		'',
		'local function register_command_action(name, title, keywords, binding_id)',
		'  local by_session = action_commands[binding_id]',
		'  if not by_session then return end',
		'  rex.action({',
		'    name = name,',
		'    title = title,',
		'    category = "Pappardelle",',
		'    keywords = keywords,',
		'    run = function(ctx)',
		'      local _, cmd = pick_session(by_session, ctx)',
		'      if cmd then run_shell(cmd) end',
		'    end,',
		'  })',
		'end',
		'',
		'register_command_action("pappardelle_toggle_sous_chef", "Toggle Sous-Chef Overlay", "pappardelle sous chef float overlay popup", "float_sous_chef")',
		'register_command_action("pappardelle_jump_sous_chef", "Jump to Sous-Chef (main)", "pappardelle sous chef main home", "sous_chef")',
		'register_command_action("pappardelle_next_fire", "Jump to Next Space Needing Attention", "pappardelle fire blocked attention alert", "next_fire")',
		'register_command_action("pappardelle_focus_rail", "Focus Rail", "pappardelle rail sidebar list", "focus_rail")',
		'register_command_action("pappardelle_next_space", "Next Space", "pappardelle next space cycle", "next_space")',
		'register_command_action("pappardelle_prev_space", "Previous Space", "pappardelle previous space cycle", "prev_space")',
		'',
		'local function focus_tiled_pane(ctx, role)',
		'  local sid, meta = pick_session(session_meta, ctx)',
		'  if not sid or not meta then return end',
		'  local view = rex.call("session.view", {session_id = sid})',
		'  if type(view) ~= "table" or type(view.windows) ~= "table" then return end',
		'  for _, win in ipairs(view.windows) do',
		'    if win.window_id == view.active_window_id then',
		'      for _, layer in ipairs(win.layers or {}) do',
		'        if layer.kind == "tiled" then',
		'          for _, blk in ipairs(layer.blocks or {}) do',
		'            local is_rail = (meta.rail_block_id and blk.block_id == meta.rail_block_id) or (type(blk.label) == "string" and blk.label:sub(1, 4) == "\\240\\159\\141\\157")',
		'            local is_companion = blk.label == "companion"',
		'            if (role == "companion" and is_companion) or (role == "agent" and not is_rail and not is_companion) then',
		'              pcall(rex.call, "session.focus_block", {session_id = sid, block_id = blk.block_id})',
		'              return',
		'            end',
		'          end',
		'        end',
		'      end',
		'    end',
		'  end',
		'end',
		'',
		'if next(session_meta) ~= nil then',
		'  rex.action({',
		'    name = "pappardelle_switch_space",',
		'    title = "Switch Space",',
		'    category = "Pappardelle",',
		'    keywords = "pappardelle space switch jump worktree",',
		'    run = function(ctx)',
		'      local _, meta = pick_session(session_meta, ctx)',
		'      if not meta then return end',
		'      local res = exec_cli({"spaces", "--json"}, meta.cwd, meta.db_path)',
		'      local main_item = {id = "main", title = "main"}',
		'      if meta.sous_chef_emoji then',
		'        main_item.subtitle = "sous-chef"',
		'        if meta.sous_chef_emoji ~= "" then main_item.title = meta.sous_chef_emoji .. " main" end',
		'      end',
		'      local items = {main_item}',
		'      if res and res.ok and type(res.stdout) == "string" and res.stdout ~= "" then',
		'        local ok, data = pcall(rex.json.decode, res.stdout)',
		'        if ok and type(data) == "table" and type(data.spaces) == "table" then',
		'          for _, s in ipairs(data.spaces) do',
		'            if type(s) == "table" and type(s.name) == "string" and s.name ~= "" and s.name ~= "main" then',
		'              local sub = (type(s.title) == "string" and s.title ~= "") and s.title or (type(s.status) == "string" and s.status or "")',
		'              local det = type(s.status) == "string" and s.status or ""',
		'              table.insert(items, {id = s.name, title = s.name, subtitle = sub, detail = det})',
		'            end',
		'          end',
		'        end',
		'      end',
		'      local ok_pick, picked = pcall(rex.ui.pick, {title = "Switch Pappardelle Space", placeholder = "Filter spaces...", items = items})',
		'      if not ok_pick or not picked then return end',
		'      local target = type(picked) == "table" and picked.id or picked',
		'      if type(target) ~= "string" or target == "" then return end',
		'      exec_cli({"--internal-state", "highlight", "--repo", meta.repo, target, "--focus"}, meta.cwd, meta.db_path)',
		'    end,',
		'  })',
		'',
		'  rex.action({',
		'    name = "pappardelle_open_space",',
		'    title = "Open Space",',
		'    category = "Pappardelle",',
		'    keywords = "pappardelle open new create issue branch worktree",',
		'    run = function(ctx)',
		'      local _, meta = pick_session(session_meta, ctx)',
		'      if not meta then return end',
		'      local ok_in, value = pcall(rex.ui.input, {title = "Open Pappardelle Space", placeholder = "Issue key or branch name (e.g. STE-123)"})',
		'      if not ok_in or type(value) ~= "string" then return end',
		'      local trimmed = value:match("^%s*(.-)%s*$")',
		'      if not trimmed or trimmed == "" then return end',
		'      exec_cli({"--yes", trimmed}, meta.cwd, meta.db_path)',
		'    end,',
		'  })',
		'',
		'  rex.action({',
		'    name = "pappardelle_focus_agent",',
		'    title = "Focus Agent Pane",',
		'    category = "Pappardelle",',
		'    keywords = "pappardelle agent claude codex agy pane",',
		'    run = function(ctx) focus_tiled_pane(ctx, "agent") end,',
		'  })',
		'',
		'  rex.action({',
		'    name = "pappardelle_focus_companion",',
		'    title = "Focus Companion Pane",',
		'    category = "Pappardelle",',
		'    keywords = "pappardelle companion terminal shell pane",',
		'    run = function(ctx) focus_tiled_pane(ctx, "companion") end,',
		'  })',
		'',
		'  rex.action({',
		'    name = "pappardelle_restart_rail",',
		'    title = "Restart Rail",',
		'    category = "Pappardelle",',
		'    keywords = "pappardelle restart reload tui",',
		'    run = function(ctx)',
		'      local _, meta = pick_session(session_meta, ctx)',
		'      if not meta then return end',
		'      exec_cli({"restart"}, meta.cwd, meta.db_path)',
		'    end,',
		'  })',
		'end',
		'',
	);
	return lines.join('\n');
}

function shortHash(content: string): string {
	return sha256(content).slice(0, 12);
}

const FENCED_BLOCK_RE =
	/-- pappardelle-sous-chef-keys:start[^\n]*\n[\s\S]*?-- pappardelle-sous-chef-keys:end/;

/**
 * Insert or update Pappardelle's fenced loader block in `init.lua` while
 * preserving every other byte untouched.
 */
export function updateInitLuaContent(
	existing: string | null,
	helperPath: string,
	helperHash: string,
): string {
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

async function readOptionalFile(path: string): Promise<string | null> {
	try {
		return await Bun.file(path).text();
	} catch {
		return null;
	}
}

function parseMeta(raw: unknown): RexSessionMeta | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (
		typeof rec['repo'] !== 'string' ||
		typeof rec['cwd'] !== 'string' ||
		typeof rec['dbPath'] !== 'string'
	) {
		return undefined;
	}

	return {
		repo: rec['repo'],
		cwd: rec['cwd'],
		dbPath: rec['dbPath'],
		...(typeof rec['railBlockId'] === 'string'
			? {railBlockId: rec['railBlockId']}
			: {}),
		...(typeof rec['sousChefEmoji'] === 'string'
			? {sousChefEmoji: rec['sousChefEmoji']}
			: {}),
	};
}

function parseBindingsRecord(raw: unknown): RexSessionBindings {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const bindings: RexSessionBindings = {};
	for (const [id, entryValue] of Object.entries(
		raw as Record<string, unknown>,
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

	return bindings;
}

async function readState(
	statePath: string,
): Promise<Record<string, StoredSessionState>> {
	const raw = await readOptionalFile(statePath);
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return {};
		}

		const out: Record<string, StoredSessionState> = {};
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

			const rec = sessionValue as Record<string, unknown>;
			const isWrapped = 'bindings' in rec;
			const bindings = parseBindingsRecord(isWrapped ? rec['bindings'] : rec);
			const meta = isWrapped ? parseMeta(rec['meta']) : undefined;
			if (Object.keys(bindings).length > 0 || meta) {
				out[sessionId] = meta ? {bindings, meta} : {bindings};
			}
		}

		return out;
	} catch {
		return {};
	}
}

/** Write atomically, resolving an existing symlink so dotfiles stay linked. */
async function writeAtomic(targetPath: string, content: string): Promise<void> {
	let destPath = targetPath;
	try {
		const stats = await lstat(targetPath);
		if (stats.isSymbolicLink()) {
			destPath = await realpath(targetPath);
		}
	} catch {
		// File does not exist yet; create it at targetPath.
	}

	const dir = dirname(destPath);
	await mkdir(dir, {recursive: true});
	const tmp = join(
		dir,
		`.pappardelle-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
	);
	try {
		await writeFile(tmp, content, 'utf8');
		await rename(tmp, destPath);
	} catch (error) {
		try {
			await unlink(tmp);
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
	railArgv?: readonly string[],
	meta?: RexSessionMeta,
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

	const update = async (): Promise<BindOutcome> => {
		const entries = new Map(Object.entries(await readState(statePath)));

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
			const existingInit = await readOptionalFile(configPath);
			const hasManagedBlock =
				existingInit !== null && FENCED_BLOCK_RE.test(existingInit);
			if (!hadEntry && !hasManagedBlock) {
				return hadUnsupportedKey ? {kind: 'unsupported'} : {kind: 'cleared'};
			}
		} else {
			entries.set(
				sessionId,
				meta ? {bindings: resolved, meta} : {bindings: resolved},
			);
		}

		const entriesObj = Object.fromEntries(entries);
		const bindingsBySession: Record<string, RexSessionBindings> = {};
		const metaBySession: Record<string, RexSessionMeta> = {};
		for (const [sid, state] of entries) {
			if (Object.keys(state.bindings).length > 0) {
				bindingsBySession[sid] = state.bindings;
			}

			if (state.meta) {
				metaBySession[sid] = state.meta;
			}
		}

		const activeCount = entries.size;
		const nextHelper = renderHelperLua(
			bindingsBySession,
			railArgv ?? (await railResumeArgv()),
			metaBySession,
		);
		const [existingHelper, existingInit] = await Promise.all([
			readOptionalFile(helperPath),
			readOptionalFile(configPath),
		]);
		// The loader stays once the last session's keys are cleared: a TUI that
		// quits as the machine shuts down must not take the rail's trust rule
		// with it, or Rex brings the rail back as a shell.
		const nextInit = updateInitLuaContent(
			existingInit,
			helperPath,
			shortHash(nextHelper),
		);

		const helperChanged = existingHelper !== nextHelper;
		const initChanged = nextInit !== existingInit;
		const missingFromKeymap = [...claimedKeys].some(
			rexKey => !keymapHasBinding(keymapRes.value, rexKey),
		);
		const needsReload = helperChanged || initChanged || missingFromKeymap;

		try {
			if (activeCount > 0 || (await readOptionalFile(statePath)) !== null) {
				await writeAtomic(
					statePath,
					`${JSON.stringify(entriesObj, null, 2)}\n`,
				);
			}

			if (helperChanged) {
				await writeAtomic(helperPath, nextHelper);
			}

			if (initChanged) {
				await writeAtomic(configPath, nextInit);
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
	};

	const locked = await withFileLock(statePath, update, {
		timeoutMs: REX_LOCK_TIMEOUT_MS,
	});
	if (locked.kind === 'acquired') return locked.value;
	// Written without the lock, another session's bindings could be lost.
	const reason = describeLockNotTaken(locked);
	log.warn(`Could not update Rex sous-chef key config: ${reason}`);
	return {kind: 'failed', reason};
}

/**
 * Bind or clear the sous-chef jump key for one Rex session.
 */
export async function bindRexSousChefKey(
	sessionId: string,
	key: string | null,
	command: string,
	client: RexClient,
	meta?: RexSessionMeta,
): Promise<BindOutcome> {
	return bindRexSessionKeys(
		sessionId,
		key === null ? [] : [{id: 'sous_chef', key, command}],
		client,
		undefined,
		meta,
	);
}
