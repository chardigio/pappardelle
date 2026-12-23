import path from 'node:path';
import {test, expect} from 'bun:test';
import {registeredServer} from './codex-config.ts';
import {installMcpServer, type McpInstallDeps} from './mcp-install.ts';
import {AUTO_APPROVED_TOOLS} from './mcp-tools.ts';

const HOME = '/home/u';
const CODEX = path.join(HOME, '.codex', 'config.toml');
const AGY = path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json');

const REGISTERED =
	'[mcp_servers.pappardelle]\ncommand = "/shim/pappardelle"\nargs = ["mcp"]\n';

function fixture(
	options: {
		missing?: string[];
		failing?: string[];
		files?: Record<string, string>;
	} = {},
) {
	const files = new Map(Object.entries(options.files ?? {}));
	const calls: Array<[string, string[]]> = [];
	const printed: string[] = [];
	const deps: McpInstallDeps = {
		home: HOME,
		codexHome: path.join(HOME, '.codex'),
		serverCommand: '/shim/pappardelle',
		run(command, args) {
			calls.push([command, args]);
			if (options.missing?.includes(command)) return {kind: 'not-found'};
			return {
				kind: 'exited',
				code: options.failing?.includes(command) ? 1 : 0,
				stdout: '',
				stderr: '',
			};
		},
		readFile: async file => files.get(file),
		async writeFile(file, content) {
			files.set(file, content);
		},
		print(line) {
			printed.push(line);
		},
	};
	return {deps, calls, files, printed};
}

test('each agent gets the server through its own mcp add', async () => {
	const f = fixture();
	expect(await installMcpServer(f.deps)).toBe(0);
	const server = ['/shim/pappardelle', 'mcp'];
	expect(f.calls).toStrictEqual([
		['codex', ['mcp', 'add', 'pappardelle', '--', ...server]],
		['opencode', ['mcp', 'add', '--global', 'pappardelle', '--', ...server]],
		['agy', ['mcp', 'add', 'pappardelle', ...server]],
		[
			'pi',
			['mcp', 'add', 'pappardelle', '--exposure', 'direct', '--', ...server],
		],
	]);
});

test('an agent that is not installed is skipped and touches nothing', async () => {
	const f = fixture({missing: ['codex', 'agy']});
	expect(await installMcpServer(f.deps)).toBe(0);
	expect(f.files.has(CODEX)).toBe(false);
	expect(f.files.has(AGY)).toBe(false);
	expect(f.printed.some(line => /codex|agy/.test(line))).toBe(false);
});

test('a failed mcp add is reported, nothing is approved, and the rest still run', async () => {
	const f = fixture({failing: ['codex']});
	expect(await installMcpServer(f.deps)).toBe(1);
	expect(f.files.has(CODEX)).toBe(false);
	expect(
		f.printed.some(
			line => line.startsWith('Could not add') && line.includes('codex'),
		),
	).toBe(true);
	expect(f.calls.length).toBe(4);
});

test('Codex approves each auto-approved tool and keeps the rest of its config', async () => {
	const f = fixture({files: {[CODEX]: '# mine\nmodel = "x"\n'}});
	await installMcpServer(f.deps);
	const config = f.files.get(CODEX)!;
	expect(config.startsWith('# mine\nmodel = "x"\n')).toBe(true);
	for (const tool of AUTO_APPROVED_TOOLS) {
		expect(
			config.includes(
				`[mcp_servers.pappardelle.tools.${tool}]\napproval_mode = "approve"\n`,
			),
		).toBe(true);
	}

	expect(config.includes('tools.space_hold_resolve')).toBe(false);
});

test('running it again adds no duplicate Codex tables or agy rules', async () => {
	const f = fixture();
	await installMcpServer(f.deps);
	const codex = f.files.get(CODEX);
	const agy = f.files.get(AGY);
	await installMcpServer(f.deps);
	expect(f.files.get(CODEX)).toBe(codex);
	expect(f.files.get(AGY)).toBe(agy);
});

test('a Codex table the user spelled another way is not added again', async () => {
	const mine =
		REGISTERED +
		'[ mcp_servers.pappardelle.tools.companion_run ]\napproval_mode = "prompt"\n' +
		'[mcp_servers."pappardelle".tools."space_send"]\napproval_mode = "prompt"\n';
	const f = fixture({files: {[CODEX]: mine}});
	await installMcpServer(f.deps);
	const config = f.files.get(CODEX)!;
	expect(config.includes('[mcp_servers.pappardelle.tools.companion_run]')).toBe(
		false,
	);
	expect(config.includes('[mcp_servers.pappardelle.tools.space_send]')).toBe(
		false,
	);
	expect(config.includes('[mcp_servers.pappardelle.tools.space_screen]')).toBe(
		true,
	);
});

test('Codex config that does not parse is left alone', async () => {
	const f = fixture({files: {[CODEX]: '[nope'}});
	await installMcpServer(f.deps);
	expect(f.files.get(CODEX)).toBe('[nope');
	expect(
		f.printed.some(line => line.includes('by hand') && line.includes(CODEX)),
	).toBe(true);
});

test.each([
	['an inline server', '[mcp_servers]\npappardelle = {command = "x"}\n'],
	['inline tools', `${REGISTERED}tools = {}\n`],
	['tools that are not a table', `${REGISTERED}tools = true\n`],
])(
	'Codex config with %s is left as it was, with a word on what to do',
	async (_, config) => {
		const f = fixture({files: {[CODEX]: config}});
		expect(await installMcpServer(f.deps)).toBe(0);
		expect(f.files.get(CODEX)).toBe(config);
		expect(
			f.printed.some(line => line.includes('by hand') && line.includes(CODEX)),
		).toBe(true);
	},
);

const codexAdds = (calls: Array<[string, string[]]>) =>
	calls.filter(([binary, args]) => binary === 'codex' && args[0] === 'mcp');

test('a tool the user set to prompt and their other settings survive an install', async () => {
	const mine = `${REGISTERED}env_vars = ["TOKEN"] # mine\n\n[mcp_servers.pappardelle.tools.space_send]\napproval_mode = "prompt"\n`;
	const f = fixture({files: {[CODEX]: mine}});
	expect(await installMcpServer(f.deps)).toBe(0);
	expect(codexAdds(f.calls)).toStrictEqual([]);
	const config = f.files.get(CODEX)!;
	expect(config.startsWith(mine)).toBe(true);
	expect(registeredServer(config)!.tools).toStrictEqual({
		...Object.fromEntries(
			AUTO_APPROVED_TOOLS.map(tool => [tool, {approval_mode: 'approve'}]),
		),
		space_send: {approval_mode: 'prompt'},
	});
});

test.each([
	[
		'tables',
		(command: string, args: string) =>
			`# command = "/old"\n[mcp_servers.other]\ncommand = "/old"\nargs = ["serve"]\n\n[mcp_servers.pappardelle]\ncommand = ${command} # the shim\nargs = ${args}\nenv_vars = ["TOKEN"]\n\n[mcp_servers.pappardelle.tools.space_send]\napproval_mode = "prompt"\n`,
	],
	[
		'an inline table',
		(command: string, args: string) =>
			`[mcp_servers]\nother = {command = "/old", args = ["serve"]}\npappardelle = {command = ${command}, args = ${args}, env_vars = ["TOKEN"]}\n`,
	],
])(
	'a changed server command is registered in %s and nothing else changes',
	async (_, config) => {
		const f = fixture({files: {[CODEX]: config("'/old'", '[\n"serve",\n]')}});
		expect(await installMcpServer(f.deps)).toBe(0);
		expect(codexAdds(f.calls)).toStrictEqual([]);
		expect(
			f.files.get(CODEX)!.startsWith(config('"/shim/pappardelle"', '["mcp"]')),
		).toBe(true);
	},
);

const PROMPTED =
	'[mcp_servers.pappardelle.tools.space_send]\napproval_mode = "prompt"\n';

test.each([
	[
		'a url',
		`[mcp_servers.pappardelle]\nurl = "http://localhost:1"\n${PROMPTED}`,
	],
	[
		'a comment in its args',
		`[mcp_servers.pappardelle]\ncommand = "/old"\nargs = [\n"serve", # mine\n]\n${PROMPTED}`,
	],
	[
		'a number only Codex can read',
		`n = 9223372036854775807\n${REGISTERED}${PROMPTED}`,
	],
])(
	'a Codex server with %s is left with a word on what to do',
	async (_, mine) => {
		const f = fixture({files: {[CODEX]: mine}});
		expect(await installMcpServer(f.deps)).toBe(1);
		expect(codexAdds(f.calls)).toStrictEqual([]);
		expect(f.files.get(CODEX)).toBe(mine);
		expect(
			f.printed.some(
				line =>
					line.includes('by hand') &&
					line.includes(CODEX) &&
					line.includes('"/shim/pappardelle"'),
			),
		).toBe(true);
	},
);

test('a default approval mode the user set is not overridden tool by tool', async () => {
	const mine = `${REGISTERED}default_tools_approval_mode = "prompt"\n`;
	const f = fixture({files: {[CODEX]: mine}});
	expect(await installMcpServer(f.deps)).toBe(0);
	expect(f.files.get(CODEX)).toBe(mine);
	expect(
		f.printed.some(
			line =>
				line.includes('default_tools_approval_mode') && line.includes(CODEX),
		),
	).toBe(true);
});

test('a Codex config that cannot be written is reported, and the rest still run', async () => {
	const f = fixture({
		files: {[CODEX]: `${REGISTERED}${PROMPTED}`.replace('/shim', '/old')},
	});
	const {writeFile} = f.deps;
	f.deps.writeFile = async (file, content) => {
		if (file === CODEX) throw new Error('EACCES');
		await writeFile(file, content);
	};

	expect(await installMcpServer(f.deps)).toBe(1);
	expect(f.printed.some(line => line.includes('EACCES'))).toBe(true);
	expect(f.calls.map(([binary]) => binary)).toContain('pi');
});

test('a Codex that does not run is reported', async () => {
	const f = fixture({
		failing: ['codex'],
		files: {[CODEX]: `${REGISTERED}${PROMPTED}`},
	});
	expect(await installMcpServer(f.deps)).toBe(1);
	expect(f.files.get(CODEX)).toBe(`${REGISTERED}${PROMPTED}`);
});

test('settings left by a Codex that is gone are not touched', async () => {
	const mine = `${REGISTERED}env_vars = ["TOKEN"]\n`;
	const f = fixture({missing: ['codex'], files: {[CODEX]: mine}});
	expect(await installMcpServer(f.deps)).toBe(0);
	expect(f.files.get(CODEX)).toBe(mine);
	expect(f.printed.some(line => line.includes('codex'))).toBe(false);
});

test('agy allows each auto-approved tool and keeps existing settings and rules', async () => {
	const f = fixture({
		files: {
			[AGY]: JSON.stringify({
				toolPermission: 'ask',
				permissions: {allow: ['shell(ls)'], deny: ['mcp(x/*)']},
			}),
		},
	});
	await installMcpServer(f.deps);
	const settings = JSON.parse(f.files.get(AGY)!) as {
		toolPermission: string;
		permissions: {allow: string[]; deny: string[]};
	};
	expect(settings.toolPermission).toBe('ask');
	expect(settings.permissions.deny).toStrictEqual(['mcp(x/*)']);
	expect(settings.permissions.allow).toStrictEqual([
		'shell(ls)',
		...AUTO_APPROVED_TOOLS.map(tool => `mcp(pappardelle/${tool})`),
	]);
});

test('agy settings that do not parse are left alone', async () => {
	const f = fixture({files: {[AGY]: '{ nope'}});
	await installMcpServer(f.deps);
	expect(f.files.get(AGY)).toBe('{ nope');
	expect(f.printed.some(line => line.includes('Could not parse'))).toBe(true);
});
