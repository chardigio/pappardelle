/**
 * What every tmux process Pappardelle starts is given before its own
 * arguments. Run without a UTF-8 locale (cron, `env -i`, ssh with LANG
 * unset), tmux prints the tabs in -F output as `_` unless given -u, and
 * every tab-separated read then finds nothing.
 */
export function tmuxArgv(args: readonly string[]): string[] {
	return ['-u', ...args];
}
