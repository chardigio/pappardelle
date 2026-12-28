// Where Codex keeps its config, and what `pappardelle mcp install` put there.

import {homedir} from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from './deep-equal.ts';

/** The name the Pappardelle MCP server is registered under. */
export const MCP_SERVER = 'pappardelle';

export function codexHome(env: NodeJS.ProcessEnv): string {
	return env['CODEX_HOME'] || path.join(env['HOME'] || homedir(), '.codex');
}

type RegisteredServer = {
	command?: unknown;
	args?: unknown;
	tools?: Record<string, unknown>;
	env_vars?: unknown[];
	/** What Codex does with a tool that has no `tools` table of its own. */
	default_tools_approval_mode?: unknown;
};

type CodexConfig = {mcp_servers?: Record<string, RegisteredServer>};

/** The Pappardelle MCP server of a `config.toml`. Throws when it isn't TOML. */
export function registeredServer(config: string): RegisteredServer | undefined {
	// Read through a parser, since TOML spells one table many ways.
	const parsed = Bun.TOML.parse(config) as CodexConfig;
	return parsed.mcp_servers?.[MCP_SERVER];
}

// A string on one line, or an array with no comment, and no `]` or `#` in its
// strings.
const TOML_VALUE = String.raw`"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|\[[^\]#]*\]`;

/**
 * `config` with one value of the registered server changed and the rest of the
 * text as it was, or undefined when there is no such server or the value isn't
 * written in a way this can change.
 */
function withServerValue(
	config: string,
	key: 'command' | 'args',
	value: string | string[],
): string | undefined {
	let wanted: CodexConfig;
	try {
		wanted = Bun.TOML.parse(config) as CodexConfig;
	} catch {
		return undefined;
	}

	const server = wanted.mcp_servers?.[MCP_SERVER];
	if (!server) return undefined;
	if (isDeepStrictEqual(server[key], value)) return config;
	server[key] = value;

	// Other servers have the same keys, so the parser says which one is ours.
	const assignment = new RegExp(`(\\b${key}\\s*=\\s*)(?:${TOML_VALUE})`, 'g');
	for (const match of config.matchAll(assignment)) {
		const candidate =
			config.slice(0, match.index) +
			match[1] +
			JSON.stringify(value) +
			config.slice(match.index + match[0].length);
		try {
			if (isDeepStrictEqual(Bun.TOML.parse(candidate), wanted))
				return candidate;
		} catch {
			// The match wasn't an assignment.
		}
	}

	return undefined;
}

/** `config` with the registered server started by `command` and `args`; see `withServerValue`. */
export function withServerCommand(
	config: string,
	command: string,
	args: string[],
): string | undefined {
	const changed = withServerValue(config, 'command', command);
	return changed === undefined
		? undefined
		: withServerValue(changed, 'args', args);
}
