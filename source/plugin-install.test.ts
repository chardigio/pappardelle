import {test, expect} from 'bun:test';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {
	defaultPluginInstallDeps,
	installPlugin,
	type PluginInstallDeps,
} from './plugin-install.ts';
import type {ProcessOutcome} from './subprocess.ts';

const REPO = '/home/me/.pappardelle/repo';
const SETTINGS = '/home/me/.claude/settings.json';
const CODEX_HOOKS = '/home/me/.codex/hooks.json';
const AGY = '/home/me/.gemini/config';
const AGY_LINK = `${AGY}/plugins/pappardelle`;
const PLUGIN_DIR = `${REPO}/plugins/pappardelle`;
const HOOK_PYTHON = '/home/me/.pappardelle/hook-python';
const exited = (code: number, output = {}): ProcessOutcome => ({
	kind: 'exited',
	code,
	stdout: '',
	stderr: '',
	...output,
});

const legacy = (script: string) => ({
	type: 'command',
	command: `python3 ~/.pappardelle/hooks/${script}`,
});
const mine = {type: 'command', command: 'bd prime'};

function fakeDeps(
	options: {
		settings?: string;
		codexHooks?: string;
		agy?: boolean;
		respond?: (command: string, args: string[]) => ProcessOutcome | undefined;
		worktree?: boolean;
		python?: ProcessOutcome;
	} = {},
) {
	const calls: string[] = [];
	const files = new Map<string, string>();
	const links = new Map<string, string>();
	const dirs = new Set<string>(options.agy ? [AGY] : []);
	if (options.settings !== undefined) files.set(SETTINGS, options.settings);
	if (options.codexHooks !== undefined) {
		files.set(CODEX_HOOKS, options.codexHooks);
	}

	const printed: string[] = [];
	const deps: PluginInstallDeps = {
		repoDir: REPO,
		settingsPath: SETTINGS,
		codexHooksPath: CODEX_HOOKS,
		agyConfigDir: AGY,
		hookPythonPath: HOOK_PYTHON,
		runPython: () =>
			options.python ?? exited(0, {stdout: '/opt/python/bin/python3\n'}),
		run(command, args, quiet) {
			calls.push([command, ...args, ...(quiet ? ['(quiet)'] : [])].join(' '));
			return options.respond?.(command, args) ?? exited(0);
		},
		readFile: async file => files.get(file),
		async writeFile(file, content) {
			files.set(file, content);
		},
		exists: async file => files.has(file) || links.has(file) || dirs.has(file),
		readLink: async file => links.get(file),
		async link(target, file) {
			links.set(file, target);
		},
		print(line) {
			printed.push(line);
		},
		isLinkedWorktree: () => options.worktree ?? false,
	};
	return {deps, calls, files, links, dirs, printed};
}

test('points the Claude Code and Codex marketplaces at the checkout, then installs the plugin', async () => {
	const {deps, calls} = fakeDeps();
	expect(await installPlugin(deps)).toBe(0);
	expect(calls).toStrictEqual([
		`claude plugin marketplace add ${REPO}`,
		'claude plugin install pappardelle@pappardelle-marketplace --scope user',
		'codex plugin marketplace remove pappardelle-marketplace (quiet)',
		`codex plugin marketplace add ${REPO}`,
		'codex plugin add pappardelle@pappardelle-marketplace',
	]);
});

test('skips an agent whose CLI is missing, leaving its old hooks running', async () => {
	const settings = JSON.stringify({hooks: {Stop: [{hooks: [legacy('x.py')]}]}});
	const {deps, calls, files, printed} = fakeDeps({
		settings,
		respond: command =>
			command === 'claude' ? {kind: 'not-found'} : undefined,
	});
	expect(await installPlugin(deps)).toBe(0);
	expect(printed).toContain(
		'Claude Code (claude) is not on PATH; skipped its plugin.',
	);
	expect(files.get(SETTINGS)).toBe(settings);
	expect(
		calls.includes('codex plugin add pappardelle@pappardelle-marketplace'),
	).toBe(true);
});

test("a failed marketplace add skips that agent's install and hook cleanup but not the others", async () => {
	const {deps, calls, files} = fakeDeps({
		settings: JSON.stringify({hooks: {Stop: [{hooks: [legacy('x.py')]}]}}),
		respond: (command, args) =>
			command === 'claude' && args[1] === 'marketplace' ? exited(1) : undefined,
	});
	expect(await installPlugin(deps)).toBe(1);
	expect(calls.some(call => call.startsWith('claude plugin install'))).toBe(
		false,
	);
	expect(files.has(`${SETTINGS}.pappardelle.bak`)).toBe(false);
	expect(
		calls.includes('codex plugin add pappardelle@pappardelle-marketplace'),
	).toBe(true);
});

test('a Codex marketplace that is not there to remove does not stop the install', async () => {
	const {deps, calls} = fakeDeps({
		respond: (command, args) =>
			command === 'codex' && args[2] === 'remove' ? exited(1) : undefined,
	});
	expect(await installPlugin(deps)).toBe(0);
	expect(
		calls.includes('codex plugin add pappardelle@pappardelle-marketplace'),
	).toBe(true);
});

const sessionHook = (script: string) => ({
	type: 'command',
	command: `python3 ${script}`,
});
const CODEX_COMMAND = `"${PLUGIN_DIR}/hooks/run-python.sh" "${PLUGIN_DIR}/hooks/record-agent-session.py"`;
const codexSessionHooks = {
	SessionStart: [
		{
			matcher: 'startup|resume|clear',
			hooks: [{type: 'command', command: CODEX_COMMAND}],
		},
	],
	UserPromptSubmit: [{hooks: [{type: 'command', command: CODEX_COMMAND}]}],
};

test('adds the Codex session hook to hooks.json, pointing at the checkout', async () => {
	const {deps, files, printed} = fakeDeps();
	expect(await installPlugin(deps)).toBe(0);
	expect(JSON.parse(files.get(CODEX_HOOKS)!)).toStrictEqual({
		hooks: codexSessionHooks,
	});
	expect(files.has(`${CODEX_HOOKS}.pappardelle.bak`)).toBe(false);
	expect(printed.some(line => line.includes('trust the session hook'))).toBe(
		true,
	);
});

test("replaces session hooks from older installs, keeping the user's hooks and a backup", async () => {
	const original = JSON.stringify({
		hooks: {
			SessionStart: [
				{
					matcher: 'startup|resume|clear',
					hooks: [sessionHook('~/.pappardelle/hooks/record-agent-session.py')],
				},
				{hooks: [mine]},
			],
			UserPromptSubmit: [
				{
					hooks: [sessionHook('"/old/checkout/hooks/record-agent-session.py"')],
				},
			],
		},
	});
	const {deps, files, printed} = fakeDeps({codexHooks: original});
	expect(await installPlugin(deps)).toBe(0);
	expect(JSON.parse(files.get(CODEX_HOOKS)!)).toStrictEqual({
		hooks: {
			SessionStart: [{hooks: [mine]}, ...codexSessionHooks.SessionStart],
			UserPromptSubmit: codexSessionHooks.UserPromptSubmit,
		},
	});
	expect(files.get(`${CODEX_HOOKS}.pappardelle.bak`)).toBe(original);
	expect(printed.some(line => line.includes('review your other hooks'))).toBe(
		true,
	);
});

test('an upgrade replaces the Codex session hook this install ran with python3', async () => {
	const old = {
		type: 'command',
		command: `python3 "${PLUGIN_DIR}/hooks/record-agent-session.py"`,
	};
	const {deps, files} = fakeDeps({
		codexHooks: JSON.stringify({
			hooks: {
				SessionStart: [{matcher: 'startup|resume|clear', hooks: [old]}],
				UserPromptSubmit: [{hooks: [old]}],
			},
		}),
	});
	expect(await installPlugin(deps)).toBe(0);
	expect(JSON.parse(files.get(CODEX_HOOKS)!)).toStrictEqual({
		hooks: codexSessionHooks,
	});
});

test('leaves a Codex hooks.json that already has the session hook untouched, so its trust holds', async () => {
	const original = JSON.stringify({
		hooks: {...codexSessionHooks, Stop: [{hooks: [mine]}]},
	});
	const {deps, files, printed} = fakeDeps({codexHooks: original});
	expect(await installPlugin(deps)).toBe(0);
	expect(files.get(CODEX_HOOKS)).toBe(original);
	expect(printed.some(line => line.includes('trust'))).toBe(false);
});

test('leaves an unparseable Codex hooks.json alone and says what to add', async () => {
	const {deps, files, printed} = fakeDeps({codexHooks: '{'});
	expect(await installPlugin(deps)).toBe(0);
	expect(files.get(CODEX_HOOKS)).toBe('{');
	expect(printed.some(line => line.includes(CODEX_COMMAND))).toBe(true);
});

test('links the plugin into agy in place', async () => {
	const {deps, links} = fakeDeps({agy: true});
	expect(await installPlugin(deps)).toBe(0);
	expect(links.get(AGY_LINK)).toBe(PLUGIN_DIR);
});

test('repoints an agy link left by another checkout', async () => {
	const {deps, links} = fakeDeps({agy: true});
	links.set(AGY_LINK, '/old/checkout/plugins/pappardelle');
	expect(await installPlugin(deps)).toBe(0);
	expect(links.get(AGY_LINK)).toBe(PLUGIN_DIR);
});

test('removes the session hook install-agy-hooks.sh merged into agy hooks.json, keeping a backup', async () => {
	const lint = {PostToolUse: [{type: 'command', command: 'lint.sh'}]};
	const original = JSON.stringify({
		'pappardelle-session': {
			SessionStart: [
				{
					type: 'command',
					command: 'python3 ~/.pappardelle/hooks/record-agent-session.py',
				},
			],
		},
		lint,
	});
	const {deps, files} = fakeDeps({agy: true});
	files.set(`${AGY}/hooks.json`, original);
	expect(await installPlugin(deps)).toBe(0);
	expect(JSON.parse(files.get(`${AGY}/hooks.json`)!)).toStrictEqual({lint});
	expect(files.get(`${AGY}/hooks.json.pappardelle.bak`)).toBe(original);
});

test('warns when agy has the plugin disabled', async () => {
	const {deps, files, printed} = fakeDeps({agy: true});
	files.set(
		`${AGY}/config.json`,
		JSON.stringify({plugins: {pappardelle: {enabled: false}}}),
	);
	expect(await installPlugin(deps)).toBe(0);
	expect(
		printed.some(line => line.includes('agy plugin enable pappardelle')),
	).toBe(true);
});

test('skips agy until it has been set up', async () => {
	const {deps, links, printed} = fakeDeps();
	expect(await installPlugin(deps)).toBe(0);
	expect(links.size).toBe(0);
	expect(printed.some(line => line.includes('agy is not set up'))).toBe(true);
});

test('leaves a copy agy installed itself and fails with how to replace it', async () => {
	const {deps, links, dirs, printed} = fakeDeps({agy: true});
	dirs.add(AGY_LINK);
	expect(await installPlugin(deps)).toBe(1);
	expect(links.has(AGY_LINK)).toBe(false);
	expect(printed.some(line => line.includes('agy plugin uninstall'))).toBe(
		true,
	);
});

test('removes only the old Pappardelle hooks from settings, keeping a backup', async () => {
	const original = JSON.stringify({
		model: 'opus',
		hooks: {
			PreCompact: [
				{matcher: 'auto', hooks: [legacy('update-status.py')]},
				{matcher: 'manual', hooks: [legacy('update-status.py'), mine]},
			],
			Stop: [{hooks: [legacy('update-status.py')]}],
			SessionStart: [{hooks: [mine]}],
		},
	});
	const {deps, files} = fakeDeps({settings: original});
	expect(await installPlugin(deps)).toBe(0);
	expect(JSON.parse(files.get(SETTINGS)!)).toStrictEqual({
		model: 'opus',
		hooks: {
			PreCompact: [{matcher: 'manual', hooks: [mine]}],
			SessionStart: [{hooks: [mine]}],
		},
	});
	expect(files.get(`${SETTINGS}.pappardelle.bak`)).toBe(original);
});

test('backs up settings as they were before claude rewrote them', async () => {
	const original = JSON.stringify({hooks: {Stop: [{hooks: [legacy('x.py')]}]}});
	const {deps, files} = fakeDeps({settings: original});
	const {run} = deps;
	deps.run = (command, args) => {
		if (args[1] === 'marketplace') {
			const settings = JSON.parse(files.get(SETTINGS)!) as object;
			files.set(
				SETTINGS,
				JSON.stringify({...settings, extraKnownMarketplaces: {}}),
			);
		}

		return run(command, args);
	};

	expect(await installPlugin(deps)).toBe(0);
	expect(files.get(`${SETTINGS}.pappardelle.bak`)).toBe(original);
	expect(JSON.parse(files.get(SETTINGS)!)).toStrictEqual({
		extraKnownMarketplaces: {},
	});
});

test('drops the hooks key when only Pappardelle hooks were configured', async () => {
	const {deps, files} = fakeDeps({
		settings: JSON.stringify({
			model: 'opus',
			hooks: {Stop: [{hooks: [legacy('update-status.py')]}]},
		}),
	});
	await installPlugin(deps);
	expect(JSON.parse(files.get(SETTINGS)!)).toStrictEqual({model: 'opus'});
});

test('leaves settings without old hooks untouched', async () => {
	const settings = JSON.stringify({hooks: {SessionStart: [{hooks: [mine]}]}});
	const {deps, files} = fakeDeps({settings});
	expect(await installPlugin(deps)).toBe(0);
	expect(files.get(SETTINGS)).toBe(settings);
	expect(files.has(`${SETTINGS}.pappardelle.bak`)).toBe(false);
});

test('keeps hook groups it does not recognise', async () => {
	const {deps, files} = fakeDeps({
		settings: JSON.stringify({
			hooks: {Stop: [null, {hooks: [legacy('update-status.py')]}]},
		}),
	});
	expect(await installPlugin(deps)).toBe(0);
	expect(JSON.parse(files.get(SETTINGS)!)).toStrictEqual({
		hooks: {Stop: [null]},
	});
});

test('leaves unparseable settings alone and still succeeds', async () => {
	const {deps, files, printed} = fakeDeps({settings: '{not json'});
	expect(await installPlugin(deps)).toBe(0);
	expect(files.get(SETTINGS)).toBe('{not json');
	expect(printed.some(line => line.includes('by hand'))).toBe(true);
});

test('warns that removing the worktree it installed from drops the plugin', async () => {
	const fromWorktree = fakeDeps({worktree: true});
	await installPlugin(fromWorktree.deps);
	expect(fromWorktree.printed.some(line => line.includes('git worktree'))).toBe(
		true,
	);

	const fromMain = fakeDeps();
	await installPlugin(fromMain.deps);
	expect(fromMain.printed.some(line => line.includes('git worktree'))).toBe(
		false,
	);
});

test('a settings file with a byte order mark has its old hooks removed and is backed up with the mark', async () => {
	const original =
		'\uFEFF' + JSON.stringify({hooks: {Stop: [{hooks: [legacy('x.py')]}]}});
	const {deps, files} = fakeDeps({settings: original});
	expect(await installPlugin(deps)).toBe(0);
	expect(files.get(`${SETTINGS}.pappardelle.bak`)).toBe(original);
	expect(JSON.parse(files.get(SETTINGS)!)).toStrictEqual({});
});

test('a file is written where its directory does not exist yet', async () => {
	const dir = tempDir('plugin-install-');
	const file = path.join(dir, '.codex', 'hooks.json');
	await defaultPluginInstallDeps(dir).writeFile(file, '{}\n');
	expect(await Bun.file(file).text()).toBe('{}\n');
});

test('files are read with their byte order mark', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'plugin-install-'));
	try {
		const file = path.join(dir, 'settings.json');
		await writeFile(file, '\uFEFF{}');
		expect(await defaultPluginInstallDeps(dir).readFile(file)).toBe('\uFEFF{}');
	} finally {
		await rm(dir, {recursive: true, force: true});
	}
});

test.each([
	[
		exited(1, {
			stderr: 'it is Python 3.8, and the hooks need 3.9 or newer\n',
		}),
		'it is Python 3.8, and the hooks need 3.9 or newer',
	],
	[{kind: 'not-found'} as const, 'it is not on PATH'],
	[exited(0), 'it did not say'],
])(
	'a python3 the hooks cannot use is not recorded, and the install says why and goes on',
	async (python, reason) => {
		const {deps, files, printed} = fakeDeps({python});
		files.set(HOOK_PYTHON, '/still/there/python3\n');
		expect(await installPlugin(deps)).toBe(0);
		expect(files.get(HOOK_PYTHON)).toBe('/still/there/python3\n');
		expect(printed[0]).toBe(
			`Did not record python3 for the Pappardelle hooks: ${reason}. They run on the Python recorded before, or on python3 from PATH where there is none.`,
		);
	},
);
