// A program in a companion pane asks its terminal what it supports and takes
// the order of the answers as the answer: the inner tmux replies to device
// attributes at once, and a Kitty graphics reply never makes it back through
// the pane frame. So the inner server tells programs instead, from the
// terminal the user's tmux client reports.

/** terminal-browser's switches past its graphics probe and frame transport probe. */
export const SKIP_GRAPHICS_CHECK = 'PIXEL_SKIP_GRAPHICS_CHECK';
export const FRAME_TRANSPORT = 'TERMINAL_BROWSER_FRAMES';
/** Tells a pane frame its terminal reads image uploads from files. */
export const FRAME_GRAPHICS_FILES_FLAG = '--graphics-files';
/** Set when the terminal reads image uploads from files on this machine. */
export const GRAPHICS_FILES = 'PAPPARDELLE_GRAPHICS_FILES';

// Matched against tmux's client_termtype (the terminal's XTVERSION reply,
// such as `rex 0.1.0`) and client_termname (`xterm-ghostty`, `xterm-kitty`).
const KITTY_GRAPHICS_TERMINALS = ['rex', 'ghostty', 'kitty', 'wezterm'];

export type OuterTerminal = {type: string; name: string};

export function drawsKittyGraphics(terminal: OuterTerminal): boolean {
	const type = terminal.type.toLowerCase().split(' ')[0] ?? '';
	const name = terminal.name.toLowerCase();
	return KITTY_GRAPHICS_TERMINALS.some(
		known => type === known || name.includes(known),
	);
}

export function isRemoteTerminal(env: NodeJS.ProcessEnv): boolean {
	return Boolean(env['SSH_CONNECTION'] ?? env['SSH_TTY']);
}

/**
 * Server-wide environment for the terminal the companion draws in. Frames
 * written to a file need the terminal on this machine to read them; over SSH
 * the pixels go inline.
 */
export function graphicsEnvironmentArgs(
	terminal: OuterTerminal,
	env: NodeJS.ProcessEnv,
): string[][] {
	if (!drawsKittyGraphics(terminal))
		return [
			['set-environment', '-gu', SKIP_GRAPHICS_CHECK],
			['set-environment', '-gu', FRAME_TRANSPORT],
			['set-environment', '-gu', GRAPHICS_FILES],
		];
	return [
		['set-environment', '-g', SKIP_GRAPHICS_CHECK, '1'],
		...(isRemoteTerminal(env)
			? [
					['set-environment', '-gu', FRAME_TRANSPORT],
					['set-environment', '-gu', GRAPHICS_FILES],
				]
			: [
					['set-environment', '-g', FRAME_TRANSPORT, 'file'],
					['set-environment', '-g', GRAPHICS_FILES, '1'],
				]),
	];
}
