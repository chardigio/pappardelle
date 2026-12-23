import {execFileSync} from 'node:child_process';

/** The path of an installed agent CLI, past mise's shim, which needs the user's HOME. Null when it isn't installed. */
export function installedAgent(command: 'agy' | 'opencode'): string | null {
	try {
		return execFileSync(
			'sh',
			['-c', `mise which ${command} 2>/dev/null || command -v ${command}`],
			{encoding: 'utf8'},
		).trim();
	} catch {
		return null;
	}
}
