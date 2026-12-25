// Where Codex keeps its config, and what `pappardelle mcp install` put there.

import {homedir} from 'node:os';
import path from 'node:path';

/** The name the Pappardelle MCP server is registered under. */
export const MCP_SERVER = 'pappardelle';

export function codexHome(env: NodeJS.ProcessEnv): string {
	return env['CODEX_HOME'] || path.join(env['HOME'] || homedir(), '.codex');
}

type RegisteredServer = {
	tools?: Record<string, unknown>;
	env_vars?: unknown[];
};

/** The Pappardelle MCP server of a `config.toml`. Throws when it isn't TOML. */
export function registeredServer(config: string): RegisteredServer | undefined {
	// Read through a parser, since TOML spells one table many ways.
	const parsed = Bun.TOML.parse(config) as {
		mcp_servers?: Record<string, RegisteredServer>;
	};
	return parsed.mcp_servers?.[MCP_SERVER];
}
