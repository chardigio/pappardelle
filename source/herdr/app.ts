// The Herdr desktop app (`herdr-app`): the window that shows spaces, tabs and
// panes, and arranges the terminals herdr-core runs.
//
// It is a third program, distinct from the two already handled:
//
//   - herdr-core (`hc`) runs the terminals. It has a socket and many requests
//     per connection, so terminals.ts talks to it directly.
//   - `herdr` is the older terminal multiplexer. Its server answers one request
//     per connection, so rpc.ts dials it once per request.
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

import {rm} from 'node:fs/promises';
import {runJsonCli, type CliOutput} from './cli.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	transportFailure,
	type HerdrResult,
} from './failure.ts';

/** Runs `herdr-app` with these arguments. */
export type AppCli = (
	args: readonly string[],
) => Promise<HerdrResult<CliOutput>>;

/**
 * Runs `herdr-app` against the window whose home is `home`, or the default
 * window when null. The window gives its panes no `HERDR_*` variables, so
 * the home is passed on rather than left to whatever env a caller inherited.
 */
export function herdrAppCliFor(
	home: string | null,
	env: NodeJS.ProcessEnv,
): AppCli {
	return async args =>
		runJsonCli('herdr-app', args, {
			env: home === null ? env : {...env, HERDR_APP_HOME: home},
		});
}

/** The object a `herdr-app` command printed, or a failure. */
async function runHerdrApp(
	args: readonly string[],
	cli: AppCli,
): Promise<HerdrResult<Record<string, unknown>>> {
	const ran = await cli(args);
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
	args: Record<string, unknown>,
	cli: AppCli,
): Promise<HerdrResult<Record<string, unknown>>> {
	const flags: string[] = [];
	for (const [name, value] of Object.entries(args)) {
		if (value === undefined || value === null) continue;
		flags.push(
			`--${name}`,
			typeof value === 'string' ? value : JSON.stringify(value),
		);
	}

	return runHerdrApp(['do', command, ...flags], cli);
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
export async function listSpaces(
	cli: AppCli,
): Promise<HerdrResult<AppSpace[]>> {
	const listed = await runHerdrApp(['ls'], cli);
	if (!listed.ok) return listed;
	const spaces = parseSpaces(listed.value['spaces']);
	if (typeof spaces === 'string') {
		return failed(
			transportFailure(
				'herdr-app',
				'herdr-app ls',
				'unreadable',
				`unexpected listing: ${spaces}`,
			),
		);
	}

	return succeeded(spaces);
}

/** What one listing field held, or why it is not what `ls` prints. */
type Parsed<T> = T | string;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): value is string | null | undefined {
	return value === undefined || value === null || typeof value === 'string';
}

function parseList<T>(
	value: unknown,
	what: string,
	parse: (entry: Record<string, unknown>) => Parsed<T>,
): Parsed<T[]> {
	if (!Array.isArray(value)) return `${what} is not a list`;
	const parsed: T[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) return `${what} holds a non-object`;
		const one = parse(entry);
		if (typeof one === 'string') return one;
		parsed.push(one);
	}

	return parsed;
}

/** `herdr-app ls`'s spaces, checked field by field. */
export function parseSpaces(value: unknown): Parsed<AppSpace[]> {
	return parseList(value, 'spaces', space => {
		const {id, name, folder, machine, active, tabs} = space;
		if (typeof id !== 'string' || typeof name !== 'string') {
			return 'a space has no id or name';
		}

		if (!stringOrNull(folder) || !stringOrNull(machine)) {
			return `space ${id} has a non-string folder or machine`;
		}

		const parsedTabs = parseList(tabs, `space ${id}'s tabs`, parseTab);
		if (typeof parsedTabs === 'string') return parsedTabs;
		return {
			id,
			name,
			folder: folder ?? null,
			machine: machine ?? null,
			active: active === true,
			tabs: parsedTabs,
		};
	});
}

function parseTab(tab: Record<string, unknown>): Parsed<AppTab> {
	const {id, name, active, settled, terminals} = tab;
	if (typeof id !== 'string' || typeof name !== 'string') {
		return 'a tab has no id or name';
	}

	const parsed = parseList(terminals, `tab ${id}'s terminals`, parseTerminal);
	if (typeof parsed === 'string') return parsed;
	return {
		id,
		name,
		active: active === true,
		settled: settled === true,
		terminals: parsed,
	};
}

function parseTerminal(terminal: Record<string, unknown>): Parsed<AppTerminal> {
	const {terminal: address, pane, status, app, name} = terminal;
	if (typeof address !== 'string' || typeof pane !== 'string') {
		return 'a terminal has no address or pane';
	}

	if (!stringOrNull(status) || !stringOrNull(app) || !stringOrNull(name)) {
		return `terminal ${address} has a non-string status, app or name`;
	}

	const subAgents = terminal['sub_agents'];
	if (subAgents !== undefined && !Array.isArray(subAgents)) {
		return `terminal ${address} has a sub_agents that is not a list`;
	}

	return {
		terminal: address,
		pane,
		status: status ?? null,
		app: app ?? null,
		name: name ?? null,
	};
}

/** The pane the window has focused, from `herdr-app status`. */
export async function focusedPane(
	cli: AppCli,
): Promise<HerdrResult<string | null>> {
	const status = await runHerdrApp(['status'], cli);
	if (!status.ok) return status;
	const focused = status.value['focused_pane'];
	return succeeded(typeof focused === 'string' ? focused : null);
}

/**
 * Make the window draw a frame now. A window that is off screen draws only
 * when asked, and a change it has not drawn yet is lost to the next one.
 */
export async function drawFrame(
	cli: AppCli,
	file: string,
): Promise<HerdrResult<void>> {
	const drawn = await cli(['shot', file]);
	// Only the drawing matters; the picture is not kept.
	await rm(file, {force: true});
	return drawn.ok ? succeeded(undefined) : drawn;
}

/** A string argument from a `do` answer, or undefined. */
export function answerField(
	answer: Record<string, unknown>,
	field: string,
): string | undefined {
	const value = answer[field];
	return typeof value === 'string' ? value : undefined;
}
