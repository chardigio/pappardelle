import {lstat, mkdir, readlink, rm, symlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {codexHome} from './codex-config.ts';
import {runProcessSync, succeeded, type ProcessOutcome} from './subprocess.ts';

// Claude Code and agy load the plugin in place from the install this runs
// from, so a new install is live after /reload-plugins (Claude Code) or in new
// agy sessions. install.sh runs it from the release clone, or for a local
// clone from the snapshot it copies, so edits in that clone stay out of
// running sessions until the next install. Claude Code serves a GitHub marketplace from a cache that only
// refreshes on a version bump; `marketplace add` under the same name repoints
// it. Codex copies even a local plugin into its cache, and `plugin add`
// refreshes that copy.
//
// Codex trusts a plugin's hooks by a hash of the whole plugin, so any skill
// edit would silently stop the session hook until the user re-trusted it, and
// codex spaces would launch fresh instead of resuming. Its manifest therefore
// declares no hooks (left out, Codex would load Claude Code's), and the
// session hook goes in ~/.codex/hooks.json, which Codex trusts per command.

const MARKETPLACE = 'pappardelle-marketplace';
const PLUGIN_ID = `pappardelle@${MARKETPLACE}`;

// Before the hooks shipped in the plugin, install.sh copied them to
// ~/.pappardelle/hooks and users merged commands running them into
// ~/.claude/settings.json. Left in place, every hook would fire twice. The
// scripts themselves stay: sessions open during an update keep running the old
// commands until they reload.
const LEGACY_HOOK_DIR = '.pappardelle/hooks/';

// Older installs pointed Codex's session hook at ~/.pappardelle/hooks or at
// another install; any copy left beside this install's records every
// session twice.
const CODEX_SESSION_HOOK = 'record-agent-session.py';
const CODEX_SESSION_EVENTS: Array<[event: string, matcher?: string]> = [
	['SessionStart', 'startup|resume|clear'],
	['UserPromptSubmit'],
];

// Prints the interpreter behind python3, past any version manager's shim. The
// hooks subscript the built-in collection types, which 3.8 can't.
const HOOK_PYTHON_PROBE = `
import sys
if sys.version_info < (3, 9):
    sys.exit("it is Python %d.%d, and the hooks need 3.9 or newer" % sys.version_info[:2])
print(sys.executable)
`;

export type PluginInstallDeps = {
	/** `quiet` hides the command's output from the user. */
	run: (command: string, args: string[], quiet?: boolean) => ProcessOutcome;
	repoDir: string;
	settingsPath: string;
	codexHooksPath: string;
	agyConfigDir: string;
	/** Where hooks/run-python.sh reads which interpreter to run. */
	hookPythonPath: string;
	/** Runs `code` with the python3 on PATH. */
	runPython: (code: string) => ProcessOutcome;
	readFile: (file: string) => Promise<string | undefined>;
	writeFile: (file: string, content: string) => Promise<void>;
	/** Whether anything, a dangling symlink included, is at the path. */
	exists: (file: string) => Promise<boolean>;
	/** The symlink's target, or undefined when the path is not a symlink. */
	readLink: (file: string) => Promise<string | undefined>;
	/** Points `file` at `target`, replacing a symlink already there. */
	link: (target: string, file: string) => Promise<void>;
	print: (line: string) => void;
	isLinkedWorktree: () => boolean;
};

type Outcome = 'installed' | 'skipped' | 'failed';

export async function installPlugin(deps: PluginInstallDeps): Promise<number> {
	await recordHookPython(deps);
	const outcomes = new Set([
		await installForClaude(deps),
		await installForCodex(deps),
		await installForAgy(deps),
	]);
	// Closing a workspace removes its worktree, and with it the plugin Claude
	// Code and agy load in place and the script Codex's session hook runs.
	if (deps.isLinkedWorktree() && outcomes.has('installed')) {
		deps.print(
			'This is a git worktree: run install.sh before removing it, or Claude Code and agy lose the plugin and Codex its session hook.',
		);
	}

	return outcomes.has('failed') ? 1 : 0;
}

/** The hooks run without a new record, so failing here is no failed install. */
async function recordHookPython(deps: PluginInstallDeps): Promise<void> {
	const result = deps.runPython(HOOK_PYTHON_PROBE);
	const python = succeeded(result) ? result.stdout.trim() : '';
	if (path.isAbsolute(python)) {
		await deps.writeFile(deps.hookPythonPath, `${python}\n`);
		deps.print(`The Pappardelle hooks run on ${python}.`);
		return;
	}

	const reason =
		result.kind === 'not-found'
			? 'it is not on PATH'
			: result.kind === 'exited' && result.stderr.trim()
				? result.stderr.trim()
				: 'it did not say';
	deps.print(
		`Did not record python3 for the Pappardelle hooks: ${reason}. They run on the Python recorded before, or on python3 from PATH where there is none.`,
	);
}

function skipMissing(
	deps: PluginInstallDeps,
	agent: string,
	command: string,
): Outcome {
	deps.print(`${agent} (${command}) is not on PATH; skipped its plugin.`);
	return 'skipped';
}

function runSteps(
	deps: PluginInstallDeps,
	command: string,
	agent: string,
	steps: string[][],
): Outcome {
	for (const args of steps) {
		const result = deps.run(command, args);
		if (succeeded(result)) continue;
		if (result.kind === 'not-found') return skipMissing(deps, agent, command);

		deps.print(
			`${command} ${args.join(' ')} failed${result.kind === 'spawn-failed' ? `: ${result.error.message}` : ''}`,
		);
		return 'failed';
	}

	return 'installed';
}

async function installForClaude(deps: PluginInstallDeps): Promise<Outcome> {
	// `marketplace add` rewrites settings.json too, so the backup is taken
	// before it runs to keep the file exactly as the user left it.
	const original = await deps.readFile(deps.settingsPath);
	const outcome = runSteps(deps, 'claude', 'Claude Code', [
		['plugin', 'marketplace', 'add', deps.repoDir],
		['plugin', 'install', PLUGIN_ID, '--scope', 'user'],
	]);
	if (outcome !== 'installed') return outcome;
	if (original !== undefined) {
		await removeHooks(deps, deps.settingsPath, original, hook =>
			hook.includes(LEGACY_HOOK_DIR),
		);
	}

	deps.print(
		`Installed the Pappardelle plugin for Claude Code from ${deps.repoDir}. Run /reload-plugins in open sessions to load it.`,
	);
	return 'installed';
}

async function installForCodex(deps: PluginInstallDeps): Promise<Outcome> {
	// Codex refuses to add a marketplace under a name it already has from
	// another source, such as the GitHub one or another checkout. Removing it
	// keeps the plugin enabled and its hooks trusted. It fails when there is
	// nothing to remove, which is fine, so its error would only alarm the user.
	const removed = deps.run(
		'codex',
		['plugin', 'marketplace', 'remove', MARKETPLACE],
		true,
	);
	if (removed.kind === 'not-found') return skipMissing(deps, 'Codex', 'codex');
	const outcome = runSteps(deps, 'codex', 'Codex', [
		['plugin', 'marketplace', 'add', deps.repoDir],
		['plugin', 'add', PLUGIN_ID],
	]);
	if (outcome !== 'installed') return outcome;
	deps.print('Installed the Pappardelle plugin for Codex.');
	await installCodexSessionHook(deps);
	return 'installed';
}

async function installCodexSessionHook(deps: PluginInstallDeps): Promise<void> {
	const file = deps.codexHooksPath;
	const hooksDir = path.join(deps.repoDir, 'plugins', 'pappardelle', 'hooks');
	const script = path.join(hooksDir, CODEX_SESSION_HOOK);
	const command = `"${path.join(hooksDir, 'run-python.sh')}" "${script}"`;
	const original = await deps.readFile(file);
	let settings: HookSettings;
	try {
		settings = parseJson(original ?? '{}') as HookSettings;
	} catch {
		deps.print(
			`Could not parse ${file}; add ${command} to its SessionStart and UserPromptSubmit hooks by hand.`,
		);
		return;
	}

	const removed = stripHooks(
		settings,
		hook => hook.includes(CODEX_SESSION_HOOK) && hook !== command,
	);
	const hooks = settings.hooks ?? {};
	let added = false;
	for (const [event, matcher] of CODEX_SESSION_EVENTS) {
		const groups = hooks[event] ?? [];
		if (groups.some(group => group.hooks?.some(h => h.command === command))) {
			continue;
		}

		hooks[event] = [
			...groups,
			{...(matcher ? {matcher} : {}), hooks: [{type: 'command', command}]},
		];
		added = true;
	}

	if (!removed && !added) return;
	settings.hooks = hooks;
	if (original !== undefined) {
		await deps.writeFile(`${file}.pappardelle.bak`, original);
	}

	await deps.writeFile(file, JSON.stringify(settings, null, 2) + '\n');
	deps.print(
		`Pointed the Codex session hook in ${file} at this install${original === undefined ? '' : ` (backup: ${file}.pappardelle.bak)`}.`,
	);
	if (added) {
		deps.print(
			'Codex asks to trust the session hook on its next launch; until you do, codex spaces launch fresh instead of resuming.',
		);
	}

	// Codex keys hook trust by each hook's position in the file, so removing
	// an old entry makes it treat the hooks after it as changed.
	const others = Object.values(hooks)
		.flat()
		.some(group =>
			group.hooks?.some(
				h => typeof h.command === 'string' && !h.command.includes(script),
			),
		);
	if (removed && others) {
		deps.print(
			`Codex will also ask you to review your other hooks in ${file} again, since removing the old entries moved them.`,
		);
	}
}

async function installForAgy(deps: PluginInstallDeps): Promise<Outcome> {
	if (!(await deps.exists(deps.agyConfigDir))) {
		deps.print(
			`agy is not set up (no ${deps.agyConfigDir}); skipped its plugin. Run pappardelle plugin install again after first using agy.`,
		);
		return 'skipped';
	}

	const target = path.join(deps.repoDir, 'plugins', 'pappardelle');
	const link = path.join(deps.agyConfigDir, 'plugins', 'pappardelle');
	const linked = await deps.readLink(link);
	if (linked === undefined && (await deps.exists(link))) {
		deps.print(
			`${link} is a copy installed by agy; run agy plugin uninstall pappardelle, then pappardelle plugin install again.`,
		);
		return 'failed';
	}

	if (linked !== target) await deps.link(target, link);
	await removeAgyLegacyHook(deps);
	if (await agyDisabledPlugin(deps)) {
		deps.print(
			`Linked the Pappardelle plugin into agy at ${link}, but agy has it disabled; run agy plugin enable pappardelle to load it.`,
		);
	} else {
		deps.print(
			`Linked the Pappardelle plugin into agy at ${link}. New agy sessions load it.`,
		);
	}

	return 'installed';
}

// install-agy-hooks.sh merged this named hook, running the copy in
// ~/.pappardelle/hooks, into agy's global hooks.json. Left there it records
// every agy session a second time.
const AGY_LEGACY_HOOK = 'pappardelle-session';

async function removeAgyLegacyHook(deps: PluginInstallDeps): Promise<void> {
	const file = path.join(deps.agyConfigDir, 'hooks.json');
	const original = await deps.readFile(file);
	if (original === undefined) return;
	let hooks: unknown;
	try {
		hooks = parseJson(original);
	} catch {
		hooks = undefined;
	}

	if (typeof hooks !== 'object' || hooks === null) {
		deps.print(
			`Could not parse ${file}; remove its ${AGY_LEGACY_HOOK} hook by hand.`,
		);
		return;
	}

	if (!(AGY_LEGACY_HOOK in hooks)) return;
	const kept = Object.fromEntries(
		Object.entries(hooks).filter(([name]) => name !== AGY_LEGACY_HOOK),
	);
	await deps.writeFile(`${file}.pappardelle.bak`, original);
	await deps.writeFile(file, JSON.stringify(kept, null, 2) + '\n');
	deps.print(
		`Removed the old ${AGY_LEGACY_HOOK} hook from ${file} (backup: ${file}.pappardelle.bak).`,
	);
}

async function agyDisabledPlugin(deps: PluginInstallDeps): Promise<boolean> {
	const config = await deps.readFile(
		path.join(deps.agyConfigDir, 'config.json'),
	);
	if (config === undefined) return false;
	try {
		const parsed = parseJson(config) as {
			plugins?: Record<string, {enabled?: boolean}>;
		};
		return parsed.plugins?.['pappardelle']?.enabled === false;
	} catch {
		return false;
	}
}

type HookGroup = {
	matcher?: string;
	hooks?: Array<{type?: string; command?: unknown}>;
};
type HookSettings = {hooks?: Record<string, HookGroup[]>};

type HookFilter = (command: string) => boolean;

/**
 * Files are read with their byte order mark so a backup is the file as the
 * user left it; JSON.parse refuses one.
 */
function parseJson(text: string): unknown {
	return JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
}

async function removeHooks(
	deps: PluginInstallDeps,
	file: string,
	original: string,
	isOld: HookFilter,
): Promise<void> {
	const current = (await deps.readFile(file)) ?? original;
	let settings: HookSettings;
	try {
		settings = parseJson(current) as HookSettings;
	} catch {
		deps.print(
			`Could not parse ${file}; remove any old Pappardelle hooks from it by hand.`,
		);
		return;
	}

	if (!stripHooks(settings, isOld)) return;
	await deps.writeFile(`${file}.pappardelle.bak`, original);
	await deps.writeFile(file, JSON.stringify(settings, null, 2) + '\n');
	deps.print(
		`Removed the old Pappardelle hooks from ${file} (backup: ${file}.pappardelle.bak).`,
	);
}

function stripHooks(settings: HookSettings, isOld: HookFilter): boolean {
	let changed = false;
	const hooks: Record<string, HookGroup[]> = {};
	for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
		if (!Array.isArray(groups)) {
			hooks[event] = groups;
			continue;
		}

		const kept: HookGroup[] = [];
		for (const group of groups) {
			const groupHooks = group?.hooks;
			if (!Array.isArray(groupHooks)) {
				kept.push(group);
				continue;
			}

			const remaining = groupHooks.filter(
				hook => !(typeof hook.command === 'string' && isOld(hook.command)),
			);
			if (remaining.length === groupHooks.length) {
				kept.push(group);
				continue;
			}

			changed = true;
			if (remaining.length > 0) kept.push({...group, hooks: remaining});
		}

		if (kept.length > 0) hooks[event] = kept;
	}

	if (!changed) return false;
	if (Object.keys(hooks).length > 0) settings.hooks = hooks;
	else delete settings.hooks;
	return true;
}

export function defaultPluginInstallDeps(
	pappardelleDir: string,
): PluginInstallDeps {
	const claudeDir =
		process.env['CLAUDE_CONFIG_DIR'] ?? path.join(homedir(), '.claude');
	return {
		repoDir: pappardelleDir,
		settingsPath: path.join(claudeDir, 'settings.json'),
		codexHooksPath: path.join(codexHome(process.env), 'hooks.json'),
		agyConfigDir: path.join(homedir(), '.gemini', 'config'),
		hookPythonPath: path.join(homedir(), '.pappardelle', 'hook-python'),
		// From home, since a shim picks the version the directory it runs in pins.
		runPython: code =>
			runProcessSync('python3', ['-c', code], {
				cwd: homedir(),
				timeoutMs: 10_000,
			}),
		run(command, args, quiet) {
			return runProcessSync(command, args, {
				stdin: quiet ? 'ignore' : 'inherit',
				output: quiet ? 'ignore' : 'inherit',
			});
		},
		async readFile(file) {
			try {
				return new TextDecoder('utf-8', {ignoreBOM: true}).decode(
					await Bun.file(file).bytes(),
				);
			} catch {
				return undefined;
			}
		},
		async writeFile(file, content) {
			await mkdir(path.dirname(file), {recursive: true});
			await writeFile(file, content);
		},
		async exists(file) {
			try {
				await lstat(file);
				return true;
			} catch {
				return false;
			}
		},
		async readLink(file) {
			try {
				return await readlink(file);
			} catch {
				return undefined;
			}
		},
		async link(target, file) {
			await mkdir(path.dirname(file), {recursive: true});
			await rm(file, {force: true});
			await symlink(target, file);
		},
		print(line) {
			console.log(line);
		},
		isLinkedWorktree() {
			const result = runProcessSync('git', [
				'-C',
				pappardelleDir,
				'rev-parse',
				'--git-dir',
				'--git-common-dir',
			]);
			if (!succeeded(result)) return false;
			const [gitDir, commonDir] = result.stdout
				.trim()
				.split('\n')
				.map(dir => path.resolve(pappardelleDir, dir));
			return gitDir !== commonDir;
		},
	};
}
