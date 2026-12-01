// The rail's pane layout, arranged by herdr instead of tmux.
//
// Pappardelle shows three panes: the rail (this process), an agent viewer and
// a companion viewer. Under tmux those viewers are panes running a nested
// `tmux attach`; under herdr they are panes running a nested `hc attach`.
// The shape is the same, so the layout maths is the same too -- only the calls
// that build it differ.
//
// A pane is created by splitting, and each split returns the new pane's id.
// The three-pane shape is a right split (rail | rest), then the rest split
// again (agent | companion), which is what tmux's own layout produces.
//
// Calls go through the `herdr` CLI: the session server answers one request per
// connection, so it cannot back a long-lived client (see cli.ts).

import {runJsonCli, type CliOutput} from './cli.ts';
import {
	failed,
	isAbsent,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';

/** Runs `herdr` with these arguments. */
export type HerdrCli = (
	args: readonly string[],
) => Promise<HerdrResult<CliOutput>>;

export const herdrCli: HerdrCli = async args => runJsonCli('herdr', args);

/** One `herdr` command's JSON answer; commands that only acknowledge give `{}`. */
async function herdrJson<T>(
	args: readonly string[],
	cli: HerdrCli,
): Promise<HerdrResult<T>> {
	const ran = await cli(args);
	if (!ran.ok) return ran;
	return succeeded((ran.value.kind === 'json' ? ran.value.value : {}) as T);
}

async function herdrCommand(
	args: readonly string[],
	cli: HerdrCli,
): Promise<HerdrResult<void>> {
	const ran = await herdrJson(args, cli);
	return ran.ok ? succeeded(undefined) : ran;
}

/** What herdr calls a pane inside this project. */
export type HerdrPaneId = string;

/** The rail's own pane and its viewers; no companion where the screen has no room for one. */
export type RailPanes = {
	rail: string;
	agent: string;
	companion: string | null;
};

type RawPane = {
	pane_id: string;
};

type SplitDirection = 'right' | 'down';

/**
 * Split `paneId`, returning the new pane.
 *
 * herdr's `ratio` is the share the *target* pane keeps (0.7 leaves the target
 * 70% and the new pane 30%), so callers pass the share the pane should end
 * up with. `toHerdrRatio` converts a desired new-pane share.
 */
export async function splitPane(
	paneId: HerdrPaneId,
	direction: SplitDirection,
	options: {
		/** Share of the space the new pane takes, 0-1. */
		ratio?: number;
		cwd?: string;
		env?: Record<string, string>;
		focus?: boolean;
	},
	cli: HerdrCli,
): Promise<HerdrResult<HerdrPaneId>> {
	const args = ['pane', 'split', paneId, '--direction', direction];
	if (options.ratio !== undefined) {
		args.push('--ratio', String(toHerdrRatio(options.ratio)));
	}

	if (options.cwd) args.push('--cwd', options.cwd);
	for (const [name, value] of Object.entries(options.env ?? {})) {
		args.push('--env', `${name}=${value}`);
	}

	args.push(options.focus ? '--focus' : '--no-focus');

	const split = await herdrJson<{pane?: RawPane}>(args, cli);
	if (!split.ok) return split;
	const id = split.value.pane?.pane_id;
	if (id) return succeeded(id);
	return failed(
		reportedFailure({
			source: 'herdr',
			call: 'herdr pane split',
			code: null,
			message: `pane split returned no pane for ${paneId}`,
		}),
	);
}

const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;

/**
 * Turn the share the new pane should take into the ratio herdr wants, which is
 * the share the pane being split keeps.
 *
 * Rounded to four places: `1 - 0.7` is 0.30000000000000004, and a ratio is a
 * fraction of whole columns, so the extra digits are noise.
 */
export function toHerdrRatio(newPaneShare: number): number {
	const clamped = Math.min(MAX_RATIO, Math.max(MIN_RATIO, newPaneShare));
	const target = Math.min(MAX_RATIO, Math.max(MIN_RATIO, 1 - clamped));
	return Math.round(target * 10_000) / 10_000;
}

/** Name the rail's own pane, so a later run can find it again. */
export async function labelPane(
	paneId: HerdrPaneId,
	label: string,
	cli: HerdrCli,
): Promise<HerdrResult<void>> {
	return herdrCommand(['pane', 'rename', paneId, label], cli);
}

/** Focus a pane, as tmux's `select-pane` does. */
export async function focusPane(
	paneId: HerdrPaneId,
	cli: HerdrCli,
): Promise<HerdrResult<void>> {
	return herdrCommand(['pane', 'focus', '--pane', paneId], cli);
}

/** Close a pane. A pane that has already gone is not an error. */
export async function closePane(
	paneId: HerdrPaneId,
	cli: HerdrCli,
): Promise<HerdrResult<void>> {
	const closed = await herdrCommand(['pane', 'close', paneId], cli);
	return closed.ok || isAbsent(closed.failure) ? succeeded(undefined) : closed;
}

/** Type a command line into a pane and press Enter, as `respawn-pane` did. */
export async function runInPaneResult(
	paneId: HerdrPaneId,
	command: string,
	cli: HerdrCli,
): Promise<HerdrResult<void>> {
	// `pane run` acknowledges by exiting; it prints no JSON body.
	return herdrCommand(['pane', 'run', paneId, command], cli);
}

/** Press named keys in a pane. */
export async function sendKeysToPane(
	paneId: HerdrPaneId,
	keys: readonly string[],
	cli: HerdrCli,
): Promise<HerdrResult<void>> {
	return herdrCommand(['pane', 'send-keys', paneId, ...keys], cli);
}

/**
 * The dimensions of a tab, for the layout maths that decides how wide the rail
 * should be. This must be the whole area, not one pane's rectangle: the layout
 * is computed before any split, when the rail pane still covers the tab. Null
 * when the layout names no size.
 */
export async function paneGeometry(
	paneId: HerdrPaneId,
	cli: HerdrCli,
): Promise<HerdrResult<{cols: number; rows: number} | null>> {
	const laidOut = await herdrJson<{
		layout?: {
			area?: {width?: number; height?: number};
			panes?: Array<{
				pane_id?: string;
				rect?: {width?: number; height?: number};
			}>;
		};
	}>(['pane', 'layout', '--pane', paneId], cli);
	if (!laidOut.ok) return laidOut;

	// Before any split the area is the pane; after one the area stays the
	// tab's, which is what the ratios are relative to.
	const area = laidOut.value.layout?.area;
	if (area?.width && area.height) {
		return succeeded({cols: area.width, rows: area.height});
	}

	const pane = laidOut.value.layout?.panes?.find(
		entry => entry.pane_id === paneId,
	);
	const rect = pane?.rect;
	if (!rect?.width || !rect.height) return succeeded(null);
	return succeeded({cols: rect.width, rows: rect.height});
}
