/**
 * What was piped or redirected to stdin, less its final newline; undefined at
 * a terminal. Callers type it into an agent's composer or a companion pane,
 * so it is decoded as it came, a leading byte order mark included.
 */
export async function readPipedStdin(): Promise<string | undefined> {
	if (process.stdin.isTTY) return undefined;
	const bytes = await Bun.stdin.bytes();
	return new TextDecoder('utf-8', {ignoreBOM: true})
		.decode(bytes)
		.replace(/\n$/, '');
}
