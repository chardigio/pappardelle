import {runProcess, succeeded} from './subprocess.ts';

// A tmux 3.3a server built against ncurses 6.4-20230424 or later crashes when
// any pane sets the cursor colour (OSC 12), which every visible OpenTUI cursor
// does: ncurses' tparm refuses the colour string and 3.3a writes the NULL it
// returns. tmux 3.4 switched to tiparm_s.
// It is also where `allow-passthrough all` arrived, which lets the rail's
// status reports reach the terminal while its pane is hidden.
export const MIN_TMUX_VERSION = {major: 3, minor: 4};

/**
 * Where a version came from. A running server keeps the binary it started
 * with, so after an upgrade `tmux -V` can be newer than the server
 * Pappardelle talks to.
 */
export type TmuxVersion = {version: string; source: 'server' | 'binary'};

async function runTmux(args: string[]): Promise<string | null> {
	const result = await runProcess('tmux', args, {timeoutMs: 5000});
	return (succeeded(result) && result.stdout.trim()) || null;
}

/**
 * The running server's version, which is what Pappardelle's commands run
 * against, or the binary's when no server is running yet.
 */
export async function readTmuxVersion(): Promise<TmuxVersion | null> {
	const server = await runTmux(['display-message', '-p', '#{version}']);
	if (server !== null) return {version: server, source: 'server'};
	const binary = await runTmux(['-V']);
	return binary === null
		? null
		: {version: binary.replace(/^tmux /, ''), source: 'binary'};
}

/**
 * A tmux format that is true on a server below 3.6, for a command that server
 * runs itself. A `next-3.6` build may lack what 3.6 brought, so it counts.
 * Goes, with what it guards here and in scripts/start-agent-session.sh, once
 * MIN_TMUX_VERSION is 3.6.
 */
export const BEFORE_TMUX_3_6 = String.raw`#{m/r:^(3\.[45]|next-3\.[456]),#{version}}`;

export type TmuxRelease = {major: number; minor: number; letter?: string};

/** Null for builds without a release number, such as `master`. */
export function parseTmuxVersion(version: string): TmuxRelease | null {
	const match = /(\d+)\.(\d+)([a-z])?/.exec(version);
	if (match === null) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		letter: match[3],
	};
}

/**
 * True only for a release number below the floor. Builds without one are let
 * through rather than blocked on a guess.
 */
export function tmuxVersionTooOld(version: string): boolean {
	const release = parseTmuxVersion(version);
	if (release === null) return false;
	return (
		release.major < MIN_TMUX_VERSION.major ||
		(release.major === MIN_TMUX_VERSION.major &&
			release.minor < MIN_TMUX_VERSION.minor)
	);
}

export function tmuxTooOldMessage({version, source}: TmuxVersion): string[] {
	const floor = `${MIN_TMUX_VERSION.major}.${MIN_TMUX_VERSION.minor}`;
	return [
		source === 'server'
			? `Error: the running tmux server is ${version}; Pappardelle needs tmux ${floor} or newer.`
			: `Error: tmux is ${version}; Pappardelle needs tmux ${floor} or newer.`,
		...(source === 'server'
			? [
					'If `tmux -V` already shows a newer release, restart the tmux server so it runs that binary.',
				]
			: []),
		'See https://github.com/chardigio/pappardelle/blob/main/docs/tmux.md#tmux-version',
	];
}
