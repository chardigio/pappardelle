// tmux takes an escape sequence it doesn't know for its own pane and drops it.
// Wrapped in tmux's passthrough sequence, once for each tmux between the
// program and the terminal, it reaches the terminal instead.
export function wrapForTmux(command: string, depth: number): string {
	let wrapped = command;
	for (let layer = 0; layer < depth; layer++)
		wrapped = `\u001BPtmux;${wrapped.replaceAll('\u001B', '\u001B\u001B')}\u001B\\`;
	return wrapped;
}
