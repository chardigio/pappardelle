import {shellQuote} from '../shell-quote.ts';

/**
 * The `sh` script a command popup runs: `command`, then, when it failed, a
 * wait for Enter so its output can be read. The popup host can't do the
 * waiting: tmux's own (`display-popup -EE`) leaves a dead pane that no key
 * closes from tmux 3.9 on. `stty sane` because a program that died in raw mode
 * leaves Enter sending a carriage return, which ends no `read`.
 *
 * With `statusPath`, the exit code is written there before the wait.
 */
export function heldCommandScript(
	command: string,
	statusPath?: string,
): string {
	return [
		`sh -c ${shellQuote(command)}`,
		'code=$?',
		...(statusPath ? [`printf '%s' "$code" > ${shellQuote(statusPath)}`] : []),
		'if [ "$code" -ne 0 ]; then stty sane; printf "\\n[exited %s — press Enter to close]" "$code"; read -r _; fi',
		'exit "$code"',
	].join('; ');
}
