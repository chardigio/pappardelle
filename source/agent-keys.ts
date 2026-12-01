// Keys a person or an agent asks Pappardelle to press in a space's agent,
// parsed once where they were typed, so each runtime types only what it can.
// The names are tmux's, as `send-keys` took them before there were other
// runtimes.

export const NAMED_KEYS = [
	'Enter',
	'Escape',
	'Tab',
	'BTab',
	'Up',
	'Down',
	'Left',
	'Right',
	'Home',
	'End',
	'PageUp',
	'PageDown',
	'Delete',
	'Insert',
	'BSpace',
	'Space',
	'KP/',
	'KP*',
	'KP-',
	'KP+',
	'KP.',
	'KPEnter',
	'KP0',
	'KP1',
	'KP2',
	'KP3',
	'KP4',
	'KP5',
	'KP6',
	'KP7',
	'KP8',
	'KP9',
] as const;

export type NamedKey = (typeof NAMED_KEYS)[number];

/** tmux's other names for the same keys. */
const NAMED_KEY_ALIASES: Record<string, NamedKey> = {
	NPage: 'PageDown',
	PgDn: 'PageDown',
	PPage: 'PageUp',
	PgUp: 'PageUp',
	DC: 'Delete',
	IC: 'Insert',
};

export type FunctionKeyNumber =
	| 1
	| 2
	| 3
	| 4
	| 5
	| 6
	| 7
	| 8
	| 9
	| 10
	| 11
	| 12;

export type Modifiers = {
	readonly ctrl: boolean;
	readonly alt: boolean;
	readonly shift: boolean;
};

export const NO_MODIFIERS: Modifiers = {ctrl: false, alt: false, shift: false};

export type AgentKey =
	| {kind: 'named'; name: NamedKey; mods: Modifiers}
	| {kind: 'fn'; n: FunctionKeyNumber; mods: Modifiers}
	/** One printable character other than a space; a letter under ctrl is lower-case. */
	| {kind: 'char'; char: string; mods: Modifiers};

export type ParsedKeys =
	| {kind: 'keys'; keys: AgentKey[]}
	| {kind: 'invalid'; name: string; hint: string};

/** What `send --keys`, `answer --keys` and the MCP key tools accept. */
export const KEY_NAMES_HINT =
	'key names such as Escape, C-c, M-x, S-Up, M-Enter, F5, PageUp, or one character';

const VALID_KEYS = `${NAMED_KEYS.join(', ')}, ${Object.keys(NAMED_KEY_ALIASES).join(', ')}, F1 to F12, or one character, each after any of the modifiers C- (or ^), M- and S-`;

const printable = (text: string) =>
	[...text].length === 1 && !/\p{Cc}/u.test(text);

const lowerCased = (text: string) => text.toLowerCase();

function namedKey(name: string): NamedKey | undefined {
	// tmux reads key names without regard to case.
	const wanted = lowerCased(name);
	return (
		NAMED_KEYS.find(each => lowerCased(each) === wanted) ??
		Object.entries(NAMED_KEY_ALIASES).find(
			([alias]) => lowerCased(alias) === wanted,
		)?.[1]
	);
}

function baseKey(name: string, mods: Modifiers): AgentKey | null {
	if (name === ' ') return {kind: 'named', name: 'Space', mods};
	if (printable(name)) {
		const char = mods.ctrl && /^[A-Z]$/.test(name) ? lowerCased(name) : name;
		return {kind: 'char', char, mods};
	}

	const named = namedKey(name);
	if (named) return {kind: 'named', name: named, mods};
	const n = Number(/^F(\d{1,2})$/i.exec(name)?.[1]);
	if (n >= 1 && n <= 12) return {kind: 'fn', n: n as FunctionKeyNumber, mods};
	return null;
}

/** tmux's grammar: `^` or any of `C-`, `M-`, `S-` (in any order), then a key. */
function parseKey(name: string): AgentKey | null {
	const plain = baseKey(name, NO_MODIFIERS);
	if (plain) return plain;
	let rest = name;
	let mods = NO_MODIFIERS;
	if (rest.startsWith('^') && rest.length > 1) {
		mods = {...mods, ctrl: true};
		rest = rest.slice(1);
	}

	for (;;) {
		const prefix = /^([cms])-(.+)$/isu.exec(rest);
		if (!prefix) break;
		const modifier = lowerCased(prefix[1]!);
		mods = {
			ctrl: mods.ctrl || modifier === 'c',
			alt: mods.alt || modifier === 'm',
			shift: mods.shift || modifier === 's',
		};
		rest = prefix[2]!;
		const key = baseKey(rest, mods);
		if (key) return key;
	}

	return rest === name ? null : baseKey(rest, mods);
}

/** tmux names as typed today: Escape, C-c, M-x, S-Up, F5, PageUp, q, G, :, ? */
export function parseAgentKeys(names: readonly string[]): ParsedKeys {
	const keys: AgentKey[] = [];
	for (const name of names) {
		const key = parseKey(name);
		if (!key) return {kind: 'invalid', name, hint: `valid keys: ${VALID_KEYS}`};
		keys.push(key);
	}

	return {kind: 'keys', keys};
}

/** The key without its modifiers, as tmux names it. */
export function baseKeyName(key: AgentKey): string {
	switch (key.kind) {
		case 'named': {
			return key.name;
		}

		case 'fn': {
			return `F${key.n}`;
		}

		case 'char': {
			return key.char;
		}
	}
}

/** The key as a person types it, for messages: `C-M-S-` and the key. */
export function keyName(key: AgentKey): string {
	const {ctrl, alt, shift} = key.mods;
	return `${ctrl ? 'C-' : ''}${alt ? 'M-' : ''}${shift ? 'S-' : ''}${baseKeyName(key)}`;
}

export const named = (name: NamedKey, mods = NO_MODIFIERS): AgentKey => ({
	kind: 'named',
	name,
	mods,
});
export const char = (text: string, mods = NO_MODIFIERS): AgentKey => ({
	kind: 'char',
	char: text,
	mods,
});
export const ctrl = (letter: string): AgentKey =>
	char(letter, {...NO_MODIFIERS, ctrl: true});

const hasNoModifiers = ({mods}: AgentKey) =>
	!mods.ctrl && !mods.alt && !mods.shift;

/** `key` is `name` with no modifier held. */
export function isNamed(key: AgentKey, name: NamedKey): boolean {
	return key.kind === 'named' && key.name === name && hasNoModifiers(key);
}

/** S-Tab, which tmux types as Tab with shift held. */
export function isShiftTab(key: AgentKey): boolean {
	return (
		key.kind === 'named' &&
		key.name === 'Tab' &&
		key.mods.shift &&
		!key.mods.ctrl &&
		!key.mods.alt
	);
}
