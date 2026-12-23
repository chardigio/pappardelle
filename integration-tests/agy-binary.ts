import {execFileSync} from 'node:child_process';

/** The agy a check runs: `PAPPARDELLE_AGY_BIN`, or the installed one past mise's shim, which needs the user's HOME. Null when there is none. */
export function findAgy(): string | null {
	const chosen = process.env['PAPPARDELLE_AGY_BIN'];
	if (chosen) return chosen;
	try {
		return execFileSync(
			'sh',
			['-c', 'mise which agy 2>/dev/null || command -v agy'],
			{encoding: 'utf8'},
		).trim();
	} catch {
		return null;
	}
}
