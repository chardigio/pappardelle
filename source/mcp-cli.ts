#!/usr/bin/env bun
// Entry point for `pappardelle mcp`, apart from cli.tsx so that a server idling
// in every agent session doesn't hold the TUI's modules in memory.

import {configPathsOf} from './config.ts';
import {fileConfigSource, openConfig} from './config-repository.ts';
import {loadRepoEnvrc} from './envrc.ts';
import {runMcpServer} from './mcp-server.ts';
import {dropOthersEnv, readCheckout} from './space-target.ts';
import {stateDaosByRepo} from './state-daos.ts';
import {readStateSettings} from './state-env.ts';
import {prepareStateDb} from './state-prepare.ts';

// PAPPARDELLE_MAIN_REPO_ROOT may be another repo's until dropOthersEnv has run,
// so git alone says where this is. The stores still take main from it: main's
// identity must not be seeded in a child repo cloned into a space. The .envrc
// may name the state database, and is loaded for good only after the drop: it
// never replaces a set variable.
const here = readCheckout({});
const envWithEnvrc = {...process.env};
await loadRepoEnvrc(here, envWithEnvrc);
const settings = readStateSettings(envWithEnvrc);
await prepareStateDb({settings});
const daos = stateDaosByRepo({settings});
await dropOthersEnv({
	env: process.env,
	cwd: process.cwd(),
	checkout: here,
	identities: repo => daos(repo).spaceIdentities,
});

const checkout = readCheckout(process.env);
await loadRepoEnvrc(checkout);
await runMcpServer(
	await openConfig(fileConfigSource({paths: configPathsOf(checkout)})),
	checkout,
	settings,
);
