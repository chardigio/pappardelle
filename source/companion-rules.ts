// The rules that keep the companion showing an agent's work, in one file for
// every route to the model: the MCP server's instructions, the launch flags
// below, agy's rule file and Codex's project config. resolve-agent-config.sh
// renders the same flags for sessions idow starts. The messaging rule for
// agents other than Claude Code is kept the same way, for the MCP server and
// agy's rule file, and so are the sentences that tell a space whom it reports
// to and a station chef what it is.

import path from 'node:path';
import companionRulesText from '../scripts/companion-rules.txt';
import stationChefRulesText from '../scripts/station-chef-rules.txt';
import stationChefFileRulesText from '../scripts/station-chef-file-rules.txt';
import messagingRulesText from '../scripts/messaging-rules.txt';
import reportToRulesText from '../scripts/report-to-rules.txt';
import {
	isAgyCommand,
	isCodexCommand,
	quoteLaunchValue,
} from './config-launch-flags.ts';
import {SOUS_CHEF_NAME} from './config.ts';
import {scriptsDir} from './runtime.ts';
import {readProcess} from './subprocess.ts';
import type {SpaceRole} from './space-role.ts';

const SCRIPTS_DIR = scriptsDir;
const RULES_PLACEHOLDER = '{rules}';
const TARGET_PLACEHOLDER = '{target}';
const CHANNEL_PLACEHOLDER = '{channel}';
const FILE_PLACEHOLDER = '{file}';

export function companionRules(): string {
	return companionRulesText.trim();
}

export function messagingRules(): string {
	return messagingRulesText.trim();
}

/**
 * Whom a space keeps up to date, and when: `target`, the name its messages
 * go to, over `channel`, or over whichever the messaging rules give for it.
 */
export function reportToRules(target: string, channel: string | null): string {
	return reportToRulesText
		.trim()
		.replaceAll(TARGET_PLACEHOLDER, () => target)
		.replaceAll(CHANNEL_PLACEHOLDER, () =>
			channel === null ? '' : ` with ${channel}`,
		);
}

const SEND_MESSAGE = 'SendMessage';
const SPACE_MESSAGE = '`space_message`';

/**
 * How a space reaches the sous-chef: a Claude agent with SendMessage under
 * main's session name, when main runs Claude Code, else with space_message.
 */
export function sousChefContact(
	claude: boolean,
	mainSession: string | undefined,
): {target: string; channel: string} {
	return claude && mainSession !== undefined
		? {target: mainSession, channel: SEND_MESSAGE}
		: {target: SOUS_CHEF_NAME, channel: SPACE_MESSAGE};
}

/** What a station chef is, and its STATION-CHEF.md when there is one. */
export function stationChefRules(houseRulesFile?: string): string {
	const rules = stationChefRulesText.trim();
	if (houseRulesFile === undefined) return rules;
	const fileRules = stationChefFileRulesText
		.trim()
		.replaceAll(FILE_PLACEHOLDER, () => houseRulesFile);
	return `${rules} ${fileRules}`;
}

/**
 * The rules flags from an agent's `rules_args`, with a leading space, or ''
 * for an agent that doesn't take the rules at launch. The rules go on one line
 * so a launch command stays one line in any shell.
 */
export function agentRulesFlags(rulesArgs: readonly string[]): string {
	if (rulesArgs.length === 0) return '';
	const rules = companionRules().replaceAll(/\s*\n\s*/g, ' ');
	return rulesArgs
		.map(
			word =>
				` ${quoteLaunchValue(word.replaceAll(RULES_PLACEHOLDER, () => rules))}`,
		)
		.join('');
}

export async function installAgentRules(
	command: string,
	worktreePath: string,
	options: {
		space?: string;
		repo?: string;
		role?: SpaceRole;
		/** The space a child reports to. */
		parent?: string;
	} = {},
): Promise<void> {
	if (!isAgyCommand(command) && !isCodexCommand(command)) return;
	await readProcess(path.join(SCRIPTS_DIR, 'install-agent-rules.sh'), [
		command,
		worktreePath,
		...(options.space ? ['--space', options.space] : []),
		...(options.repo ? ['--repo', options.repo] : []),
		...(options.role ? ['--role', options.role] : []),
		...(options.parent ? ['--parent', options.parent] : []),
	]);
}
