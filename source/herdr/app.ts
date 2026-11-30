// The Herdr desktop app (`herdr-app`): the window that shows spaces, tabs and
// panes, and arranges the terminals herdr-core runs.
//
// It is a third program, distinct from the two already handled:
//
//   - herdr-core (`hc`) runs the terminals. It has a socket and many requests
//     per connection, so terminals.ts talks to it directly.
//   - `herdr` is the older terminal multiplexer. Its server answers one request
//     per connection, so layout.ts drives it through the CLI.
//   - `herdr-app` is this: a GUI window. Every change goes through `herdr-app
//     do <command>`, which prints one JSON document, and `herdr-app ls` reads
//     the current window's spaces, tabs and panes.
//
// What matters for Pappardelle is the pane model. In the app a pane *is* a
// terminal: it is not a viewer that attaches to one. A new pane is
// `pane.split`, and its new terminal is chosen by `argv`. `terminal.show`
// draws any other core terminal in a pane and resizes it to fit, but `ls`
// keeps listing the pane's own terminal, so the listing never says what a pane
// is showing.

import {runJsonCli} from './cli.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	type HerdrResult,
} from './failure.ts';

/** The object a `herdr-app` command printed, or a failure. */
async function runHerdrApp(
	args: readonly string[],
): Promise<HerdrResult<Record<string, unknown>>> {
	const ran = await runJsonCli('herdr-app', args);
	if (!ran.ok) return ran;
	const output = ran.value;
	if (
		output.kind === 'json' &&
		typeof output.value === 'object' &&
		output.value !== null
	) {
		return succeeded(output.value as Record<string, unknown>);
	}

	return failed(
		reportedFailure({
			source: 'herdr-app',
			call: `herdr-app ${args.slice(0, 2).join(' ')}`,
			code: null,
			message:
				output.kind === 'text'
					? `unparseable output: ${output.text.slice(0, 200)}`
					: 'no output',
		}),
	);
}

/** `herdr-app do <command>` with name/value arguments. */
export async function doCommand(
	command: string,
	args: Record<string, unknown> = {},
): Promise<HerdrResult<Record<string, unknown>>> {
	const flags: string[] = [];
	for (const [name, value] of Object.entries(args)) {
		if (value === undefined || value === null) continue;
		flags.push(
			`--${name}`,
			typeof value === 'string' ? value : JSON.stringify(value),
		);
	}

	return runHerdrApp(['do', command, ...flags]);
}

export type AppSpace = {
	id: string;
	name: string;
	folder: string | null;
	machine: string | null;
	active: boolean;
	tabs: AppTab[];
};

export type AppTab = {
	id: string;
	name: string;
	active: boolean;
	settled: boolean;
	terminals: AppTerminal[];
};

export type AppTerminal = {
	terminal: string;
	pane: string;
	status: string | null;
	app: string | null;
	name: string | null;
};

/** `herdr-app ls`: every space in the open window, with its tabs and panes. */
export async function listSpaces(): Promise<HerdrResult<AppSpace[]>> {
	const listed = await runHerdrApp(['ls']);
	if (!listed.ok) return listed;
	const spaces = (listed.value['spaces'] as AppSpace[] | undefined) ?? [];
	return succeeded(
		spaces.map(space => ({
			id: space.id,
			name: space.name,
			folder: space.folder ?? null,
			machine: space.machine ?? null,
			active: space.active ?? false,
			tabs: (space.tabs ?? []).map(tab => ({
				id: tab.id,
				name: tab.name,
				active: tab.active ?? false,
				settled: tab.settled ?? false,
				terminals: (tab.terminals ?? []).map(terminal => ({
					terminal: terminal.terminal,
					pane: terminal.pane,
					status: terminal.status ?? null,
					app: terminal.app ?? null,
					name: terminal.name ?? null,
				})),
			})),
		})),
	);
}

/** A string argument from a `do` answer, or undefined. */
export function answerField(
	answer: Record<string, unknown>,
	field: string,
): string | undefined {
	const value = answer[field];
	return typeof value === 'string' ? value : undefined;
}
