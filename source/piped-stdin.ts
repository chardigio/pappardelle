import {readFileSync} from 'node:fs';

/**
 * What was piped or redirected to stdin, less its final newline; undefined at
 * a terminal. Callers type it into an agent's composer or a companion pane,
 * so it is decoded as it came, a leading byte order mark included.
 */
export function readPipedStdin(): string | undefined {
	if (process.stdin.isTTY) return undefined;
	return readFileSync(0, 'utf8').replace(/\n$/, '');
}
