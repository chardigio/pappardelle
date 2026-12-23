// `pappardelle mcp install`: registers `pappardelle mcp` with the agents that
// can't load the Claude Code plugin, through each one's own `mcp add` so their
// config files keep their comments and symlinks. A server Codex already has is
// changed in place instead. Claude Code gets the server and its auto-approval
// from the plugin instead.

import {mkdir, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {
	codexHome,
	MCP_SERVER,
	registeredServer,
	withServerCommand,
} from './codex-config.ts';
import {pathExists} from './path-exists.ts';
import {AUTO_APPROVED_TOOLS} from './mcp-tools.ts';
import {runProcessSync, succeeded, type ProcessOutcome} from './subprocess.ts';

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

type Registration = 'registered' | 'not-installed' | 'failed';

function registrationOf(outcome: ProcessOutcome): Registration {
	if (outcome.kind === 'not-found') return 'not-installed';
	return succeeded(outcome) ? 'registered' : 'failed';
}

function codexConfigFile(deps: McpInstallDeps): string {
	return path.join(deps.codexHome, 'config.toml');
}

/**
 * Whether `codex mcp add` could drop something from `config`: Codex 0.179.0
 * keeps only the command and args of a server it already has.
 */
function mcpAddLosesSettings(config: string): boolean {
	try {
		const {command, args, ...settings} = registeredServer(config) ?? {};
		return Object.keys(settings).length > 0;
	} catch {
		// Codex reads some TOML that Bun doesn't, such as a 64-bit integer.
		return config.includes(MCP_SERVER);
	}
}

async function registerInCodex(
	deps: McpInstallDeps,
	add: () => Registration,
): Promise<Registration> {
	const file = codexConfigFile(deps);
	const config = (await deps.readFile(file)) ?? '';
	const args = ['mcp'];
	const updated = withServerCommand(config, deps.serverCommand, args);
	if (updated === undefined && !mcpAddLosesSettings(config)) return add();

	const codex = registrationOf(deps.run('codex', ['--version']));
	if (codex !== 'registered') return codex;

	try {
		if (updated === undefined)
			throw new Error('its entry is written in a way Pappardelle cannot edit');
		if (updated !== config) await deps.writeFile(file, updated);
		return 'registered';
	} catch (error) {
		deps.print(
			`Could not change how Codex starts ${MCP_SERVER} without losing your settings for it (${error instanceof Error ? error.message : String(error)}); in ${file}, set its command to ${JSON.stringify(deps.serverCommand)} and its args to ${JSON.stringify(args)} by hand.`,
		);
		return 'failed';
	}
}

async function approveInCodex(deps: McpInstallDeps): Promise<void> {
	const file = codexConfigFile(deps);
	let config = (await deps.readFile(file)) ?? '';
	try {
		const server = registeredServer(config);
		// The user chose what happens to a tool they didn't name.
		if (server?.default_tools_approval_mode !== undefined) {
			deps.print(
				`Left ${MCP_SERVER}'s tool approvals in ${file} alone, since you set its default_tools_approval_mode.`,
			);
			return;
		}

		const approved = new Set(Object.keys(server?.tools ?? {}));
		// A second header for the same table makes Codex reject the file.
		for (const tool of AUTO_APPROVED_TOOLS) {
			if (!approved.has(tool))
				config += `\n[mcp_servers.${MCP_SERVER}.tools.${tool}]\napproval_mode = "approve"\n`;
		}

		// So does a header that extends an inline table or a value.
		registeredServer(config);
	} catch {
		deps.print(
			`Could not add approvals to ${file}; approve ${MCP_SERVER}'s companion and supervision tools there by hand.`,
		);
		return;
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
			`Could not parse ${file}; allow mcp(${MCP_SERVER}/companion_run) and the other companion tools by hand.`,
		);
		return;
	}

	const allow = settings.permissions?.allow ?? [];
	const rules = AUTO_APPROVED_TOOLS.map(tool => `mcp(${MCP_SERVER}/${tool})`);
	settings.permissions = {
		...settings.permissions,
		allow: [...allow, ...rules.filter(rule => !allow.includes(rule))],
	};
	await deps.writeFile(file, JSON.stringify(settings, null, 2) + '\n');
}

type Agent = {
	binary: string;
	addArgs: (serverCommand: string) => string[];
	/** Replaces a plain `mcp add`, which `add` runs. */
	register?: (
		deps: McpInstallDeps,
		add: () => Registration,
	) => Promise<Registration>;
	approve?: (deps: McpInstallDeps) => Promise<void>;
};

// Neither OpenCode nor Pi asks before an MCP tool call by default, so they have
// nothing to approve.
const AGENTS: Agent[] = [
	{
		binary: 'codex',
		addArgs: command => ['mcp', 'add', MCP_SERVER, '--', command, 'mcp'],
		register: registerInCodex,
		approve: approveInCodex,
	},
	{
		binary: 'opencode',
		addArgs: command => [
			'mcp',
			'add',
			'--global',
			MCP_SERVER,
			'--',
			command,
			'mcp',
		],
	},
	{
		binary: 'agy',
		addArgs: command => ['mcp', 'add', MCP_SERVER, command, 'mcp'],
		approve: approveInAgy,
	},
	{
		binary: 'pi',
		// Pi's default, codemode, hides tools from the model until a script looks
		// them up, and an agent can't be proactive with tools it hasn't seen.
		addArgs: command => [
			'mcp',
			'add',
			MCP_SERVER,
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
		const add = () =>
			registrationOf(deps.run(agent.binary, agent.addArgs(deps.serverCommand)));
		const registration = (await agent.register?.(deps, add)) ?? add();
		if (registration === 'not-installed') continue;
		if (registration === 'failed') {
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
		codexHome: codexHome(process.env),
		serverCommand: (await pathExists(shim)) ? shim : 'pappardelle',
		run(command, args) {
			return runProcessSync(command, args, {output: 'ignore'});
		},
		async readFile(file) {
			try {
				return await Bun.file(file).text();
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
