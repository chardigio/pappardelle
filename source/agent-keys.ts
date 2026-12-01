// Keys a person or an agent asks Pappardelle to press in a space's agent,
// parsed once where they were typed, so each runtime types only what it can.

export type NamedKey =
	| 'Enter'
	| 'Escape'
	| 'Tab'
	| 'S-Tab'
	| 'BTab'
	| 'Up'
	| 'Down'
	| 'Left'
	| 'Right'
	| 'Home'
	| 'End'
	| 'PageUp'
	| 'PageDown'
	| 'Delete'
	| 'Insert'
	| 'BSpace'
	| 'Space';

export type AgentKey =
	| {kind: 'named'; name: NamedKey}
	/** a-z */
	| {kind: 'ctrl'; letter: string}
	/** One printable character. */
	| {kind: 'alt'; char: string}
	| {kind: 'fn'; n: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12}
	/** One printable character. */
	| {kind: 'char'; char: string};

export type ParsedKeys =
	| {kind: 'keys'; keys: AgentKey[]}
	| {kind: 'invalid'; name: string; hint: string};
