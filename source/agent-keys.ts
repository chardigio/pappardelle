// Keys a person or an agent asks Pappardelle to press in a space's agent,
// parsed once where they were typed, so each runtime types only what it can.

export const NAMED_KEYS = [
	'Enter',
	'Escape',
	'Tab',
	'S-Tab',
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
] as const;

export type NamedKey = (typeof NAMED_KEYS)[number];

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

export type AgentKey =
	| {kind: 'named'; name: NamedKey}
	/** a-z */
	| {kind: 'ctrl'; letter: string}
	/** One printable character. */
	| {kind: 'alt'; char: string}
	| {kind: 'fn'; n: FunctionKeyNumber}
	/** One printable character. */
	| {kind: 'char'; char: string};

export type ParsedKeys =
	| {kind: 'keys'; keys: AgentKey[]}
	| {kind: 'invalid'; name: string; hint: string};

/** What `send --keys`, `answer --keys` and the MCP key tools accept. */
export const KEY_NAMES_HINT =
	'key names such as Escape, C-c, M-x, F5, PageUp, or one character';

const VALID_KEYS = `${NAMED_KEYS.join(', ')}, C-<letter>, M-<character>, F1 to F12, or one character`;

const printable = (text: string) =>
	[...text].length === 1 && !/\p{Cc}/u.test(text);

function parseKey(name: string): AgentKey | null {
	if (name === ' ') return {kind: 'named', name: 'Space'};
	if (printable(name)) return {kind: 'char', char: name};
	// tmux reads key names without regard to case.
	const named = NAMED_KEYS.find(
		each => each.toLowerCase() === name.toLowerCase(),
	);
	if (named) return {kind: 'named', name: named};
	const ctrl = /^C-([a-z])$/i.exec(name);
	if (ctrl) return {kind: 'ctrl', letter: ctrl[1]!.toLowerCase()};
	const alt = /^M-(.+)$/su.exec(name);
	if (alt && printable(alt[1]!)) return {kind: 'alt', char: alt[1]!};
	const fn = /^F(\d{1,2})$/i.exec(name);
	const n = Number(fn?.[1]);
	if (n >= 1 && n <= 12) return {kind: 'fn', n: n as FunctionKeyNumber};
	return null;
}

/** tmux names as typed today: Escape, C-c, M-x, F5, PageUp, q, G, :, ? */
export function parseAgentKeys(names: readonly string[]): ParsedKeys {
	const keys: AgentKey[] = [];
	for (const name of names) {
		const key = parseKey(name);
		if (!key) return {kind: 'invalid', name, hint: `valid keys: ${VALID_KEYS}`};
		keys.push(key);
	}

	return {kind: 'keys', keys};
}

/** The key as a person types it, for messages. */
export function keyName(key: AgentKey): string {
	switch (key.kind) {
		case 'named': {
			return key.name;
		}

		case 'ctrl': {
			return `C-${key.letter}`;
		}

		case 'alt': {
			return `M-${key.char}`;
		}

		case 'fn': {
			return `F${key.n}`;
		}

		case 'char': {
			return key.char;
		}
	}
}

export const named = (name: NamedKey): AgentKey => ({kind: 'named', name});
export const ctrl = (letter: string): AgentKey => ({kind: 'ctrl', letter});

export function isNamed(key: AgentKey, name: NamedKey): boolean {
	return key.kind === 'named' && key.name === name;
}
