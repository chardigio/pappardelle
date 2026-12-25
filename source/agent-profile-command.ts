// `pappardelle agent-profile list`: the agent profiles a space can be opened
// on, so callers pick a valid --agent-profile without reading the config.
//
// `pappardelle agent-profile flags <partner>`: the launch flags of a partner
// agent's profile. Pappardelle never starts an attach partner, so the program
// that does start it asks here for the model and effort the config gives it.

import {parseArgs} from 'node:util';
import {AGENT_PROFILE_HELP, AGENT_PROFILE_USAGE} from './cli-args.ts';
import {
	agentProfileNames,
	getNamedAgentProfile,
	type PappardelleConfig,
} from './config.ts';
import {
	agentProfileSources,
	requireConfig,
	type ConfigRepository,
	currentConfig,
} from './config-repository.ts';
import {renderAgentLaunchFlags} from './config-launch-flags.ts';
import {findPartnerAgent} from './partner-agents.ts';

export type AgentProfileCommandDeps = {
	/** Throws when the config can't be read. */
	loadConfig: () => Promise<PappardelleConfig>;
	/** The config files that define each agent profile. */
	loadSources: () => Promise<Record<string, string[]>>;
	out: (text: string) => void;
	err: (text: string) => void;
};

function usage(deps: AgentProfileCommandDeps, message?: string): number {
	if (message) deps.err(message);
	deps.err(AGENT_PROFILE_USAGE);
	return 2;
}

/**
 * The flags of the partner's own `agent_profile`: its `args`, then its model,
 * effort and mode. Empty when the partner names no profile, so the program
 * that starts the partner keeps its own defaults. Undefined for no partner.
 */
export function partnerProfileFlags(
	config: PappardelleConfig,
	partner: string,
): string | undefined {
	const agent = findPartnerAgent(config, partner);
	if (!agent) return undefined;
	if (!agent.agent_profile) return '';
	const profile = getNamedAgentProfile(config, agent.agent_profile);
	return [profile.args, renderAgentLaunchFlags(profile).trim()]
		.filter(Boolean)
		.join(' ');
}

async function runFlags(
	args: string[],
	deps: AgentProfileCommandDeps,
): Promise<number> {
	const [partner, ...rest] = args;
	if (!partner || partner.startsWith('-') || rest.length > 0)
		return usage(deps);
	let flags: string | undefined;
	try {
		flags = partnerProfileFlags(await deps.loadConfig(), partner);
	} catch (error) {
		deps.err(
			`Could not read the config: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 3;
	}

	if (flags === undefined) {
		deps.err(`${partner} is not a partner agent in agents: in the config`);
		return 1;
	}

	deps.out(flags);
	return 0;
}

/**
 * Exit codes: 0 printed, 1 no such partner, 2 usage, 3 when the config can't
 * be read.
 */
export async function runAgentProfileCommand(
	argv: string[],
	deps: AgentProfileCommandDeps,
): Promise<number> {
	if (argv.some(arg => arg === '--help' || arg === '-h')) {
		deps.out(AGENT_PROFILE_HELP);
		return 0;
	}

	const [verb, ...args] = argv;
	if (verb === 'flags') return runFlags(args, deps);
	if (verb !== 'list') return usage(deps);
	let json: boolean;
	try {
		json =
			parseArgs({args, options: {json: {type: 'boolean'}}}).values.json ??
			false;
	} catch (error) {
		return usage(deps, error instanceof Error ? error.message : String(error));
	}

	let names: string[];
	let sources: Record<string, string[]>;
	try {
		names = agentProfileNames(await deps.loadConfig());
		sources = json ? await deps.loadSources() : {};
	} catch (error) {
		deps.err(
			`Could not read the config: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 3;
	}

	deps.out(
		json
			? JSON.stringify(
					names.map(name => ({name, sources: sources[name] ?? []})),
					null,
					2,
				)
			: names.join('\n'),
	);
	return 0;
}

export function defaultAgentProfileCommandDeps(
	openConfig: () => Promise<ConfigRepository>,
): AgentProfileCommandDeps {
	return {
		loadConfig: async () => requireConfig(await currentConfig(openConfig)),
		loadSources: async () =>
			agentProfileSources(await currentConfig(openConfig)),
		out: text => console.log(text),
		err: text => console.error(text),
	};
}
