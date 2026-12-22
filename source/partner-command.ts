// `pappardelle partner add|remove|dry-run`: the sous-chef setting up a partner
// agent with the chef. A running TUI picks an edit up through its config
// reload.

import {parseArgs} from 'node:util';
import {errorMessage} from './error-message.ts';
import {PARTNER_HELP, PARTNER_USAGE} from './cli-args.ts';
import {formatConfigErrors} from './config-errors.ts';
import {loadOf, type ConfigRead} from './config-repository.ts';
import type {ConfigFileWrite} from './config-write.ts';
import {findPartnerAgent, type PartnerAgent} from './partner-agents.ts';
import type {AutomationConfig} from './partner-automations.ts';
import {parseDuration} from './schedule.ts';
import {
	planPartnerAdd,
	planPartnerRemove,
	type PartnerEntry,
	type PartnerLayer,
} from './partner-config.ts';

export type PartnerCommandDeps = {
	/** The layers as the files hold them now. */
	read: () => Promise<ConfigRead>;
	mainRoot: string;
	write: (writes: readonly ConfigFileWrite[]) => Promise<void>;
	/** Runs an automation once, sending nothing; resolves to the exit code. */
	dryRun: (
		partner: PartnerAgent,
		automation: AutomationConfig,
		/** How long a long-lived one runs. */
		forMs: number,
	) => Promise<number>;
	out: (text: string) => void;
	err: (text: string) => void;
};

function usage(deps: PartnerCommandDeps, message?: string): number {
	if (message) deps.err(message);
	deps.err(PARTNER_USAGE);
	return 2;
}

function isLayer(value: string | undefined): value is PartnerLayer {
	return value === 'local' || value === 'project';
}

async function written(
	deps: PartnerCommandDeps,
	writes: readonly ConfigFileWrite[],
): Promise<boolean> {
	try {
		await deps.write(writes);
		return true;
	} catch (error) {
		deps.err(`Could not write the config: ${errorMessage(error)}`);
		return false;
	}
}

async function runAdd(
	args: string[],
	deps: PartnerCommandDeps,
): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({
			args,
			allowPositionals: true,
			options: {
				layer: {type: 'string'},
				description: {type: 'string'},
				emoji: {type: 'string'},
				'agent-profile': {type: 'string'},
				'initialization-command': {type: 'string'},
				'attach-socket': {type: 'string'},
				'attach-session': {type: 'string'},
				'attach-tmux': {type: 'string'},
				'attach-resize': {type: 'boolean'},
			},
		});
	} catch (error) {
		return usage(deps, errorMessage(error));
	}

	const {positionals, values} = parsed;
	const [name] = positionals;
	if (positionals.length !== 1 || !name) return usage(deps);
	if (!isLayer(values.layer))
		return usage(deps, '--layer must be local or project');
	if (values.description === undefined)
		return usage(deps, "--description is required: the partner's role");
	const socket = values['attach-socket'];
	const session = values['attach-session'];
	const attachGiven =
		socket !== undefined ||
		session !== undefined ||
		values['attach-tmux'] !== undefined ||
		values['attach-resize'] !== undefined;
	if (attachGiven && (socket === undefined || session === undefined))
		return usage(
			deps,
			'An attach partner needs both --attach-socket and --attach-session',
		);
	const entry: PartnerEntry = {
		description: values.description,
		emoji: values.emoji,
		agent_profile: values['agent-profile'],
		initialization_command: values['initialization-command'],
		attach:
			socket !== undefined && session !== undefined
				? {
						socket,
						session,
						...(values['attach-tmux'] === undefined
							? {}
							: {tmux: values['attach-tmux']}),
						...(values['attach-resize'] === undefined
							? {}
							: {resize: values['attach-resize']}),
					}
				: undefined,
	};

	const plan = planPartnerAdd(await deps.read(), {
		name,
		layer: values.layer,
		entry,
		mainRoot: deps.mainRoot,
	});
	switch (plan.kind) {
		case 'invalid-name': {
			deps.err(
				`${name} can't be a partner's name: lowercase letters, digits, - or _, starting with a letter, and not main`,
			);
			return 1;
		}

		case 'other-layer': {
			deps.err(
				`${name} is defined in ${plan.label}; add it there, or remove it from there first`,
			);
			return 1;
		}

		case 'no-project-config': {
			deps.err(
				'There is no .pappardelle.yml in the main checkout: run /init-pappardelle first, or use --layer local',
			);
			return 1;
		}

		case 'invalid-config': {
			deps.err(
				`Nothing written: the config would not load.\n${formatConfigErrors(plan.errors)}`,
			);
			return 1;
		}

		case 'write': {
			if (!(await written(deps, [plan.write]))) return 3;
			deps.out(
				`${plan.replaced ? 'Replaced' : 'Added'} partner ${name} in ${plan.label} (${plan.write.path}). ${
					entry.attach
						? 'A running TUI shows its session once it is up'
						: plan.replaced
							? 'A running TUI restarts it if its launch or first prompt changed'
							: 'A running TUI starts it now'
				}`,
			);
			return 0;
		}
	}
}

async function runRemove(
	args: string[],
	deps: PartnerCommandDeps,
): Promise<number> {
	const names = args[0] === '--' ? args.slice(1) : args;
	const [name, ...rest] = names;
	if (!name || rest.length > 0 || (names === args && name.startsWith('-')))
		return usage(deps);
	const plan = planPartnerRemove(await deps.read(), name);
	switch (plan.kind) {
		case 'not-found': {
			deps.err(`${name} is not a partner agent in agents:`);
			return 1;
		}

		case 'home-only': {
			deps.err(
				`${name} is defined only in ${plan.label}, which every repo reads: remove it there by hand`,
			);
			return 1;
		}

		case 'write': {
			if (!(await written(deps, plan.writes))) return 3;
			deps.out(
				plan.stillIn
					? `Removed partner ${name} from ${plan.labels.join(' and ')}, but ${plan.stillIn} still defines it, so it stays: remove it there by hand`
					: `Removed partner ${name} from ${plan.labels.join(' and ')}. A running TUI closes it, or keeps it until its last child space closes`,
			);
			return 0;
		}
	}
}

/** How long a long-lived automation runs without `--for`: an agent can't press Ctrl-C. */
const DRY_RUN_SECONDS = 30;

async function runDryRun(
	args: string[],
	deps: PartnerCommandDeps,
): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({
			args,
			allowPositionals: true,
			options: {for: {type: 'string'}},
		});
	} catch (error) {
		return usage(deps, errorMessage(error));
	}

	const [name, automationName, ...rest] = parsed.positionals;
	if (!name || !automationName || rest.length > 0) return usage(deps);
	const given = parsed.values.for;
	const seconds = given === undefined ? DRY_RUN_SECONDS : parseDuration(given);
	if (!seconds) return usage(deps, '--for takes a duration such as 30s or 5m');
	const load = loadOf(await deps.read());
	if (load.kind === 'invalid') {
		deps.err(formatConfigErrors(load.errors));
		return 1;
	}

	const partner =
		load.kind === 'valid' ? findPartnerAgent(load.config, name) : undefined;
	if (!partner) {
		deps.err(`${name} is not a partner agent in agents:`);
		return 1;
	}

	const automations = partner.automations ?? [];
	const automation = automations.find(({name}) => name === automationName);
	if (!automation) {
		deps.err(
			automations.length > 0
				? `${name} has no automation ${automationName}; it has ${automations.map(({name}) => name).join(', ')}`
				: `${name} has no automations`,
		);
		return 1;
	}

	if (given !== undefined && automation.every !== undefined)
		return usage(deps, '--for is only for a long-lived automation');
	return deps.dryRun(partner, automation, seconds * 1000);
}

/** Exit codes: 0 done, 1 refused or a dry run that failed, 2 usage, 3 when the file can't be written. */
export async function runPartnerCommand(
	argv: string[],
	deps: PartnerCommandDeps,
): Promise<number> {
	// After --, a word is a name, so the MCP tools can pass any name the agent gave.
	const flags = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
	if (flags.some(arg => arg === '--help' || arg === '-h')) {
		deps.out(PARTNER_HELP);
		return 0;
	}

	const [verb, ...args] = argv;
	if (verb === 'add') return runAdd(args, deps);
	if (verb === 'remove') return runRemove(args, deps);
	if (verb === 'dry-run') return runDryRun(args, deps);
	return usage(deps);
}
