// Typing into and reading a space's agent terminal under herdr-core: the hc
// half of the send rule in agent-send.ts.

import type {AgentKey, Modifiers, NamedKey} from '../agent-keys.ts';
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

/** hc's names for the named keys, as an isolated core accepted them; hc has no keypad. */
const HC_NAMED_KEYS: Record<NamedKey, string | null> = {
	Enter: 'enter',
	Escape: 'esc',
	Tab: 'tab',
	BTab: 'tab',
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
	'KP/': null,
	'KP*': null,
	'KP-': null,
	'KP+': null,
	'KP.': null,
	KPEnter: null,
	KP0: null,
	KP1: null,
	KP2: null,
	KP3: null,
	KP4: null,
	KP5: null,
	KP6: null,
	KP7: null,
	KP8: null,
	KP9: null,
};

// The control characters hc types by another name (Tab's, Enter's and
// Escape's bytes) or under ctrl. It refuses ctrl on any other symbol, and types
// ctrl on a digit as the digit.
const HC_CTRL_CHARS: Record<string, {name: string; ctrl: boolean}> = {
	i: {name: 'tab', ctrl: false},
	m: {name: 'enter', ctrl: false},
	'[': {name: 'esc', ctrl: false},
	'@': {name: 'space', ctrl: true},
	']': {name: ']', ctrl: true},
	'\\': {name: '\\', ctrl: true},
	'/': {name: '/', ctrl: true},
};

// hc types a key by its unshifted name, and a capital letter as shift and the
// letter. It has no name for a shifted symbol, `~` or a non-ASCII character.
const UNSHIFTED = /^[a-z\d',\-./;=[\\\]`]$/;

type HcKey = {name: string; mods: Modifiers};

function hcKey(key: AgentKey): HcKey | null {
	const {mods} = key;
	switch (key.kind) {
		case 'named': {
			const name = HC_NAMED_KEYS[key.name];
			if (name === null) return null;
			if (key.name === 'BTab') return {name, mods: {...mods, shift: true}};
			// hc drops shift on these two, so S-Space would arrive as Space.
			if (mods.shift && (key.name === 'Space' || key.name === 'BSpace'))
				return null;
			return {name, mods};
		}

		case 'fn': {
			return {name: `f${key.n}`, mods};
		}

		case 'char': {
			// hc drops the shift of a letter under alt and refuses it under ctrl.
			if (/^[A-Z]$/.test(key.char) || (mods.shift && /^[a-z]$/.test(key.char)))
				return mods.ctrl || mods.alt
					? null
					: {name: key.char.toLowerCase(), mods: {...mods, shift: true}};
			if (mods.shift) return null;
			if (mods.ctrl) {
				const alias = HC_CTRL_CHARS[key.char];
				if (alias) return {name: alias.name, mods: {...mods, ctrl: alias.ctrl}};
				return /^[a-z]$/.test(key.char) ? {name: key.char, mods} : null;
			}

			return UNSHIFTED.test(key.char) ? {name: key.char, mods} : null;
		}
	}
}

/** The hc key name that types `key`, or null when hc cannot type it. */
export function hcKeyName(key: AgentKey): string | null {
	const typed = hcKey(key);
	if (!typed) return null;
	const {ctrl, alt, shift} = typed.mods;
	return [ctrl && 'ctrl', alt && 'alt', shift && 'shift', typed.name]
		.filter(Boolean)
		.join('+');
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
