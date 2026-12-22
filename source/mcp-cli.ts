#!/usr/bin/env bun
// Entry point for `pappardelle mcp`, apart from cli.tsx so that a server idling
// in every agent session doesn't hold the TUI's modules in memory.

import {configPathsOf} from './config.ts';
import {fileConfigSource, openConfig} from './config-repository.ts';
import {loadRepoEnvrc} from './envrc.ts';
import {runMcpServer} from './mcp-server.ts';
import {readCheckout} from './space-target.ts';

const checkout = readCheckout(process.env);
await loadRepoEnvrc(checkout);
await runMcpServer(
	await openConfig(fileConfigSource({paths: configPathsOf(checkout)})),
	checkout,
);
