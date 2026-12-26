// A partner agent's entry under `agents:` in the config: its shape and the
// checks on it. Kept apart from partner-agents.ts, which imports config.ts, so
// that config-validation.ts can check an entry without an import cycle.

import {
	mayBeElsewhere,
	type ConfigChecks,
	type References,
} from './config-checks.ts';
import {configError, type ConfigError} from './config-errors.ts';
import {isRecord} from './is-record.ts';
import {
	validateAutomations,
	type AutomationConfig,
} from './partner-automations.ts';

/**
 * A session that runs outside Pappardelle, on its own tmux server. The
 * iMessage bots are the reason this exists: launchd starts each one through a
 * tmux copy that holds Full Disk Access (to read chat.db), so the inner tmux
 * server can't run them, and a second copy of a bot would answer every text
 * twice. Pappardelle only shows such a session; it never starts or kills it.
 */
export interface PartnerAgentAttach {
	/** `-L` socket name, or a socket path (starts with `/`) for `-S`. */
	socket: string;
	session: string;
	/**
	 * The tmux binary that runs that server, when it is not the `tmux` on
	 * PATH. A client and a server from different tmux builds can fail to talk,
	 * so the attach and the space tools use the server's own binary. A leading
	 * `~/` is the home folder. A missing file falls back to `tmux`.
	 */
	tmux?: string;
	/**
	 * Make the viewer an ordinary tmux client, which sets the size of the
	 * session's window when it is used. Off by default: the viewer attaches
	 * with ignore-size, so a client that a person attached keeps the size. tmux
	 * still sizes the window to the viewer when it is the only client.
	 */
	resize?: boolean;
}

/**
 * A permanent agent that sits in the top section of the rail beside the main
 * agent (the sous-chef). It has no issue and no worktree: it runs in the main
 * repo root, because it coordinates rather than codes.
 */
export interface PartnerAgentConfig {
	/** Shown left of the status icon. Falls back to the top-level `default_emoji`. */
	emoji?: string;
	/**
	 * What the partner is for, in a line. The sous-chef reads it on the board
	 * to know what to route to the partner, and the partner reads it as its
	 * role.
	 */
	description?: string;
	/**
	 * Agent profile to launch. Falls back to the top-level `agent_profile`.
	 * Pappardelle never launches an attach partner: there it only records the
	 * model and effort for the program that does, which reads them with
	 * `pappardelle agent-profile flags <name>`, and nothing falls back.
	 */
	agent_profile?: string;
	/** Prompt for the first launch only; a resume does not run it again. */
	initialization_command?: string;
	/**
	 * A file of standing instructions the partner is told to read at every
	 * launch: a path in the main checkout, `~/…` or absolute.
	 */
	instructions_file?: string;
	/** Show this external session in place of launching an agent. */
	attach?: PartnerAgentAttach;
	/** Scripts whose output Pappardelle sends to this partner. */
	automations?: AutomationConfig[];
}

/**
 * Lowercase only, so a name can never read as an issue key (`STA-1`), and
 * never `main`, which is the sous-chef's row and session key.
 */
const NAME_PATTERN = /^[a-z][a-z\d_-]*$/;

export const MAX_DESCRIPTION_LENGTH = 120;

export function isPartnerAgentName(name: string): boolean {
	return NAME_PATTERN.test(name) && name !== 'main';
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

export function validatePartnerAgents(
	value: unknown,
	references: References,
	checks: ConfigChecks,
): ConfigError[] {
	if (value === undefined) return [];
	if (!isRecord(value)) return [configError(['agents'], 'must be an object')];
	const errors: ConfigError[] = [];
	for (const [name, raw] of Object.entries(value)) {
		const prefix = ['agents', name];
		if (!isPartnerAgentName(name))
			errors.push(
				configError(
					prefix,
					'name must be lowercase letters, digits, - or _, start with a letter, and not be "main"',
				),
			);
		if (!isRecord(raw)) {
			errors.push(configError(prefix, 'must be an object'));
			continue;
		}

		for (const field of [
			'emoji',
			'description',
			'agent_profile',
			'initialization_command',
			'instructions_file',
		] as const) {
			if (raw[field] !== undefined && typeof raw[field] !== 'string')
				errors.push(configError([...prefix, field], 'must be a string'));
		}

		// It goes into the partner's MCP instructions, which Claude Code cuts
		// off past about 3 KB.
		const {description} = raw;
		if (typeof description === 'string' && /[\r\n]/.test(description.trim()))
			errors.push(
				configError([...prefix, 'description'], 'must be a single line'),
			);
		else if (
			typeof description === 'string' &&
			description.trim().length > MAX_DESCRIPTION_LENGTH
		)
			errors.push(
				configError(
					[...prefix, 'description'],
					`must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
				),
			);

		const profile = raw['agent_profile'];
		if (
			typeof profile === 'string' &&
			profile !== '' &&
			!references.agentProfiles.has(profile)
		)
			errors.push(
				configError(
					[...prefix, 'agent_profile'],
					`agent profile "${profile}" not found in agent_profiles`,
				),
			);

		const init = raw['initialization_command'];
		if (typeof init === 'string' && /[\r\n]/.test(init.trimEnd()))
			errors.push(
				configError(
					[...prefix, 'initialization_command'],
					'must be a single line',
				),
			);

		const instructions = raw['instructions_file'];
		if (
			typeof instructions === 'string' &&
			(!instructions.trim() || /[\r\n]/.test(instructions.trim()))
		)
			errors.push(
				configError(
					[...prefix, 'instructions_file'],
					'must be a path on one line',
				),
			);

		errors.push(...validateAutomations(raw['automations'], prefix));

		const {attach} = raw;
		if (attach === undefined) continue;
		if (!isRecord(attach)) {
			errors.push(configError([...prefix, 'attach'], 'must be an object'));
			continue;
		}

		for (const field of ['socket', 'session'] as const) {
			if (
				!isNonEmptyString(attach[field]) &&
				!mayBeElsewhere(attach[field], checks)
			)
				errors.push(
					configError(
						[...prefix, 'attach', field],
						'required non-empty string',
					),
				);
		}

		if (attach['tmux'] !== undefined && !isNonEmptyString(attach['tmux']))
			errors.push(
				configError(
					[...prefix, 'attach', 'tmux'],
					'must be a non-empty string',
				),
			);
		if (attach['resize'] !== undefined && typeof attach['resize'] !== 'boolean')
			errors.push(
				configError([...prefix, 'attach', 'resize'], 'must be a boolean'),
			);

		// Pappardelle launches nothing for an attach agent, so a launch prompt
		// would silently do nothing. An agent_profile stays: the program that
		// starts the agent reads its flags (`agent-profile flags`).
		for (const field of [
			'initialization_command',
			'instructions_file',
		] as const) {
			if (raw[field] !== undefined)
				errors.push(
					configError([...prefix, field], 'does not apply to an attach agent'),
				);
		}
	}

	return errors;
}
