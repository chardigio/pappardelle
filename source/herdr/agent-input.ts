// Typing into and reading a space's agent terminal under herdr-core.

import {createLogger} from '../logger.ts';
import {coreClient} from './client.ts';
import type {Capture} from '../backend-port.ts';
import {describeFailure, isAbsent} from './failure.ts';
import {sessionNames} from './sessions.ts';
import {
	lookupTerminal,
	readScreen,
	sendKeysSync,
	sendText,
	type Core,
} from './terminals.ts';

const log = createLogger('herdr-agent-input');

/**
 * `pappardelle send`: submit text to a space's agent.
 *
 * hc refuses to type into a program that is waiting on an approval or a
 * question (`blocked`), which is exactly the case Pappardelle's own `prompt`
 * result covers: the keys would answer the dialog instead of reaching the
 * agent. Both report the same thing to the caller.
 */
export async function sendToHerdrAgent(
	issueKey: string,
	text: string,
	options: {repoName?: string; force?: boolean; core?: Core} = {},
): Promise<'sent' | 'no-session' | 'prompt' | 'failed'> {
	const sessionName = sessionNames(issueKey, options.repoName).agent;
	const core = options.core ?? coreClient();
	const lookup = await lookupTerminal(sessionName, core);
	if (lookup.kind === 'unavailable') {
		log.warn(`Could not send to ${sessionName}: ${lookup.reason}`);
		return 'failed';
	}

	if (lookup.kind !== 'found') return 'no-session';
	const sent = await sendText(
		lookup.terminal.address,
		text,
		{force: options.force ?? false},
		core,
	);
	if (sent.ok) return 'sent';
	if (sent.failure.kind === 'blocked') return 'prompt';
	log.warn(
		`Could not send to ${sessionName}: ${describeFailure(sent.failure)}`,
	);
	return 'failed';
}

/**
 * Press keys in a space's agent, synchronously: for the supervision path,
 * which presses keys without awaiting and reports a plain outcome.
 */
export function sendKeysToHerdrAgentSync(
	issueKey: string,
	keys: readonly string[],
	options: {repoName?: string} = {},
): 'sent' | 'no-session' | 'prompt' | 'failed' {
	const sessionName = sessionNames(issueKey, options.repoName).agent;
	try {
		sendKeysSync(sessionName, keys);
		return 'sent';
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/not_found|no terminal/i.test(message)) return 'no-session';
		return /blocked/i.test(message) ? 'prompt' : 'failed';
	}
}

/**
 * A space's agent screen, for the parsers that read what it is showing. hc
 * keeps its own scrollback and reads plain text, so there is no window to
 * grow first and no style to keep.
 */
export async function captureHerdrAgent(
	sessionName: string,
	lines: number,
	core: Core,
): Promise<Capture> {
	const lookup = await lookupTerminal(sessionName, core);
	if (lookup.kind === 'unavailable') return lookup;
	if (lookup.kind !== 'found') return {kind: 'no-session'};
	const screen = await readScreen(lookup.terminal.address, lines, core);
	if (screen.ok) return {kind: 'screen', text: screen.value, styled: false};
	if (isAbsent(screen.failure)) return {kind: 'no-session'};
	return {kind: 'unavailable', reason: describeFailure(screen.failure)};
}
