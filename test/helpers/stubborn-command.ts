import {existsSync, readFileSync} from 'node:fs';
import {shellQuote} from '../../source/shell-quote.ts';
import {untilValue} from './wait.ts';

/**
 * A shell command that ignores being hung up and SIGTERM, and `pid`, which
 * waits for it to start. It writes its pid to `pidPath`.
 */
export function stubbornCommand(pidPath: string) {
	return {
		command: `trap '' HUP TERM; echo $$ > ${shellQuote(pidPath)}; while :; do sleep 0.1; done`,
		pid: async () => writtenPid(pidPath),
	};
}

/** The pid a program writes to `pidPath`, once it has. */
export async function writtenPid(pidPath: string): Promise<number> {
	return untilValue(
		() => (existsSync(pidPath) ? Number(readFileSync(pidPath, 'utf8')) : 0),
		pid => pid > 0,
		{what: `a pid in ${pidPath}`, timeoutMs: 10_000},
	);
}
