export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A word as the shell reads it for a name: r''m and \\rm are rm. */
export function bare(word: string): string {
	return word.replaceAll(/["'\\]/g, '');
}

/** A word as written, with the characters $'\x70' and $'\160' stand for. */
export const unescaped = (source: string): string =>
	source.replaceAll(/\$'((?:[^'\\]|\\.)*)'/gs, (_, quoted: string) =>
		quoted.replaceAll(
			/\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3}))/g,
			(escape, ...codes: Array<string | undefined>) => {
				const [x, u, long, octal] = codes;
				const code = Number.parseInt(x ?? u ?? long ?? octal!, octal ? 8 : 16);
				return code <= 0x10_ff_ff ? String.fromCodePoint(code) : escape;
			},
		),
	);

/** A command with nothing left in it that can split a name: I\FS, IF""S. */
export const unquoted = (command: string): string =>
	bare(unescaped(command).replaceAll('\\\n', ''));
