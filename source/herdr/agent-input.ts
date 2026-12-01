// Typing into and reading a space's agent terminal under herdr-core: the hc
// half of the send rule in agent-send.ts.

import type {AgentKey, NamedKey} from '../agent-keys.ts';
import type {
	Capture,
	PressOutcome,
	SubmitOutcome,
	Unavailable,
} from '../backend-port.ts';
import {describeFailure, isAbsent, outcomeOf} from './failure.ts';
import {
	lookupTerminal,
	pressKeys,
	readScreen,
	sendText,
	type Core,
	type TerminalLookup,
} from './terminals.ts';

/** hc's names for the named keys, as an isolated core accepted them. */
const HC_NAMED_KEYS: Record<NamedKey, string> = {
	Enter: 'enter',
	Escape: 'esc',
	Tab: 'tab',
	'S-Tab': 'shift+tab',
	BTab: 'shift+tab',
	Up: 'up',
	Down: 'down',
	Left: 'left',
	Right: 'right',
	Home: 'home',
	End: 'end',
	PageUp: 'pageup',
	PageDown: 'pagedown',
	Delete: 'delete',
	Insert: 'insert',
	BSpace: 'backspace',
	Space: 'space',
};

const CTRL_ALIASES: Record<string, string> = {i: 'tab', m: 'enter'};

// hc types a key by its unshifted name, and a capital letter as shift and the
// letter. It has no name for a shifted symbol, `~` or a non-ASCII character.
const UNSHIFTED = /^[a-z\d',\-./;=[\\\]`]$/;

/** The hc key name that types `key`, or null when hc cannot type it. */
export function hcKeyName(key: AgentKey): string | null {
	switch (key.kind) {
		case 'named': {
			return HC_NAMED_KEYS[key.name];
		}

		// hc has no name for the two that are Tab's and Enter's bytes.
		case 'ctrl': {
			return CTRL_ALIASES[key.letter] ?? `ctrl+${key.letter}`;
		}

		case 'alt': {
			if (key.char === ' ') return 'alt+space';
			return UNSHIFTED.test(key.char) ? `alt+${key.char}` : null;
		}

		case 'fn': {
			return `f${key.n}`;
		}

		case 'char': {
			if (key.char === ' ') return 'space';
			if (/^[A-Z]$/.test(key.char)) return `shift+${key.char.toLowerCase()}`;
			return UNSHIFTED.test(key.char) ? key.char : null;
		}
	}
}

/** The live agent terminal, or the outcome that says why there is none. */
async function liveAgent(
	sessionName: string,
	core: Core,
): Promise<
	Extract<TerminalLookup, {kind: 'found'}> | {kind: 'no-session'} | Unavailable
> {
	const lookup = await lookupTerminal(sessionName, core);
	switch (lookup.kind) {
		case 'found':
		case 'unavailable': {
			return lookup;
		}

		case 'finished':
		case 'absent': {
			return {kind: 'no-session'};
		}
	}
}

/**
 * Submit text to a space's agent. hc refuses to type into a program that is
 * waiting on an approval or a question (`blocked`): the keys would answer the
 * dialog instead of reaching the agent, which is what `prompt` means.
 */
export async function submitToHerdrAgent(
	sessionName: string,
	text: string,
	core: Core,
): Promise<SubmitOutcome> {
	const agent = await liveAgent(sessionName, core);
	if (agent.kind !== 'found') return agent;
	const sent = await sendText(agent.terminal.address, text, core);
	if (sent.ok) return {kind: 'sent'};
	if (sent.failure.kind === 'blocked') return {kind: 'prompt'};
	if (isAbsent(sent.failure)) return {kind: 'no-session'};
	return outcomeOf(sent.failure);
}

/** Press keys in a space's agent; nothing is typed if hc cannot type one of them. */
export async function pressInHerdrAgent(
	sessionName: string,
	keys: readonly AgentKey[],
	core: Core,
): Promise<PressOutcome> {
	const names: string[] = [];
	for (const key of keys) {
		const name = hcKeyName(key);
		if (name === null) return {kind: 'unsupported', key};
		names.push(name);
	}

	const agent = await liveAgent(sessionName, core);
	if (agent.kind !== 'found') return agent;
	const pressed = await pressKeys(agent.terminal.address, names, core);
	if (pressed.ok) return {kind: 'sent'};
	if (isAbsent(pressed.failure)) return {kind: 'no-session'};
	return outcomeOf(pressed.failure);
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
