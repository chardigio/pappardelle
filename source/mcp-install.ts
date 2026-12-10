// `pappardelle mcp install`: registers `pappardelle mcp` with the agents that
// can't load the Claude Code plugin, through each one's own `mcp add` so their
// config files keep their comments and symlinks. Claude Code gets the server
// and its auto-approval from the plugin instead.

import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {pathExists} from './path-exists.ts';
import {AUTO_APPROVED_TOOLS} from './mcp-tools.ts';
import {runProcessSync, succeeded, type ProcessOutcome} from './subprocess.ts';

const SERVER = 'pappardelle';

export type McpInstallDeps = {
	run: (command: string, args: string[]) => ProcessOutcome;
	home: string;
	/** Codex's config directory, which CODEX_HOME can move. */
	codexHome: string;
	/** How the agents start the server: the shim, by path when it's installed. */
	serverCommand: string;
	readFile: (file: string) => Promise<string | undefined>;
	writeFile: (file: string, content: string) => Promise<void>;
	print: (line: string) => void;
};

async function approveInCodex(deps: McpInstallDeps): Promise<void> {
	const file = path.join(deps.codexHome, 'config.toml');
	let config = (await deps.readFile(file)) ?? '';
	let parsed: {mcp_servers?: Record<string, {tools?: Record<string, unknown>}>};
	try {
		parsed = Bun.TOML.parse(config) as typeof parsed;
	} catch {
		deps.print(
			`Could not parse ${file}; approve ${SERVER}'s companion and supervision tools there by hand.`,
		);
		return;
	}

	// Read through a parser, since TOML spells one table many ways and a
	// second header for it makes Codex reject the file.
	const approved = parsed.mcp_servers?.[SERVER]?.tools ?? {};
	for (const tool of AUTO_APPROVED_TOOLS) {
		if (!(tool in approved))
			config += `\n[mcp_servers.${SERVER}.tools.${tool}]\napproval_mode = "approve"\n`;
	}

	await deps.writeFile(file, config);
}

async function approveInAgy(deps: McpInstallDeps): Promise<void> {
	const file = path.join(
		deps.home,
		'.gemini',
		'antigravity-cli',
		'settings.json',
	);
	const current = await deps.readFile(file);
	let settings: {permissions?: {allow?: string[]}};
	try {
		settings = current === undefined ? {} : JSON.parse(current);
	} catch {
		deps.print(
			`Could not parse ${file}; allow mcp(${SERVER}/companion_run) and the other companion tools by hand.`,
		);
		return;
	}

	const allow = settings.permissions?.allow ?? [];
	const rules = AUTO_APPROVED_TOOLS.map(tool => `mcp(${SERVER}/${tool})`);
	settings.permissions = {
		...settings.permissions,
		allow: [...allow, ...rules.filter(rule => !allow.includes(rule))],
	};
	await deps.writeFile(file, JSON.stringify(settings, null, 2) + '\n');
}

type Agent = {
	binary: string;
	addArgs: (serverCommand: string) => string[];
	approve?: (deps: McpInstallDeps) => Promise<void>;
};

// Neither OpenCode nor Pi asks before an MCP tool call by default, so they have
// nothing to approve.
const AGENTS: Agent[] = [
	{
		binary: 'codex',
		addArgs: command => ['mcp', 'add', SERVER, '--', command, 'mcp'],
		approve: approveInCodex,
	},
	{
		binary: 'opencode',
		addArgs: command => [
			'mcp',
			'add',
			'--global',
			SERVER,
			'--',
			command,
			'mcp',
		],
	},
	{
		binary: 'agy',
		addArgs: command => ['mcp', 'add', SERVER, command, 'mcp'],
		approve: approveInAgy,
	},
	{
		binary: 'pi',
		// Pi's default, codemode, hides tools from the model until a script looks
		// them up, and an agent can't be proactive with tools it hasn't seen.
		addArgs: command => [
			'mcp',
			'add',
			SERVER,
			'--exposure',
			'direct',
			'--',
			command,
			'mcp',
		],
	},
];

/** Returns a nonzero status when an installed agent couldn't be registered. */
export async function installMcpServer(deps: McpInstallDeps): Promise<number> {
	let status = 0;
	for (const agent of AGENTS) {
		const result = deps.run(agent.binary, agent.addArgs(deps.serverCommand));
		if (result.kind === 'not-found') continue;
		if (!succeeded(result)) {
			deps.print(
				`Could not add the Pappardelle MCP server to ${agent.binary}.`,
			);
			status = 1;
			continue;
		}

		try {
			await agent.approve?.(deps);
			deps.print(`Added the Pappardelle MCP server to ${agent.binary}.`);
		} catch (error) {
			deps.print(
				`Added the Pappardelle MCP server to ${agent.binary}, but could not auto-approve its companion tools: ${error instanceof Error ? error.message : String(error)}`,
			);
			status = 1;
		}
	}

	return status;
}

export async function defaultMcpInstallDeps(): Promise<McpInstallDeps> {
	const home = homedir();
	const shim = path.join(home, '.local', 'bin', 'pappardelle');
	return {
		home,
		codexHome: process.env['CODEX_HOME'] ?? path.join(home, '.codex'),
		serverCommand: (await pathExists(shim)) ? shim : 'pappardelle',
		run(command, args) {
			return runProcessSync(command, args, {output: 'ignore'});
		},
		async readFile(file) {
			try {
				return await readFile(file, 'utf8');
			} catch {
				return undefined;
			}
		},
		async writeFile(file, content) {
			await mkdir(path.dirname(file), {recursive: true});
			await writeFile(file, content);
		},
		print(line) {
			console.log(line);
		},
	};
}
