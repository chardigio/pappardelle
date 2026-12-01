import {readFileSync} from 'node:fs';
import type {TerminalBackendName} from './backend.ts';
import type {
	CompanionPanes,
	CompanionWidthSupport,
	SpaceRef,
} from './backend-port.ts';
import {
	CompanionUsageError,
	parseCompanionArgs,
	type CompanionCommand,
} from './companion-args.ts';
import {
	closeCompanionPane,
	CompanionError,
	formatPaneList,
	listCompanion,
	readCompanionPane,
	resizeCompanionPane,
	runInCompanion,
	sendCompanionKeys,
} from './companion.ts';
import {MAIN_PANE} from './companion-splits.ts';
import {
	requestCompanionLayout,
	requestCompanionWidth,
	type LayoutOutcome,
} from './companion-width.ts';
import {NoTargetSpaceError} from './space-target.ts';
import type {StateDaos} from './state-daos.ts';
import {processIsAlive, type TuiMarkerDao} from './tui-marker.ts';

/** Where the verbs reach a space's companion. */
export type CompanionRuntime = {
	repo: string;
	backend: TerminalBackendName;
	panes: CompanionPanes;
	companionWidth: CompanionWidthSupport;
};

export interface CompanionCommandDeps {
	/** Resolves --space (or $PAPPARDELLE_SPACE when undefined) to a key. */
	resolveSpace: (flag: string | undefined) => string;
	/** Built once a verb needs it, so --help works outside a repo. */
	runtime: () => CompanionRuntime;
	/** The repo's stores, built once they are used so --help works outside a repo. */
	daos: () => Pick<
		StateDaos,
		'companionWidths' | 'companionRequests' | 'tuiMarker'
	>;
	readStdin?: () => string | undefined;
	out?: (text: string) => void;
	err?: (text: string) => void;
}

function defaultReadStdin(): string | undefined {
	if (process.stdin.isTTY) return undefined;
	return readFileSync(0, 'utf8').replace(/\n$/, '');
}

function tuiIsRunning(tuiMarker: TuiMarkerDao): boolean {
	const marker = tuiMarker.read();
	return marker !== null && processIsAlive(marker.pid);
}

async function execute(
	command: Exclude<CompanionCommand, {verb: 'help'}>,
	key: string,
	deps: Required<CompanionCommandDeps>,
): Promise<number> {
	const runtime = () => {
		const {repo, backend, panes} = deps.runtime();
		const space: SpaceRef = {repo, key};
		return {space, backend, panes};
	};

	switch (command.verb) {
		case 'run': {
			const {space, panes} = runtime();
			const ran = await runInCompanion(panes, space, command);
			const label = `${ran.kind === 'created' ? 'Opened' : 'Restarted'} ${command.pane} in ${key}'s companion`;
			// A pane restarted in place goes on showing in its viewer; one that
			// runs under a new terminal, main too, must be shown again.
			const unchanged =
				ran.kind === 'restarted' &&
				!ran.replaced &&
				(command.pane === MAIN_PANE || command.size === undefined);
			if (unchanged) {
				deps.out(label);
				return 0;
			}

			return relayout(deps, label, key);
		}

		case 'keys': {
			const text =
				command.keys.length === 0 && command.text === undefined
					? deps.readStdin()
					: command.text;
			if (command.keys.length === 0 && !text && !command.enter) {
				deps.err(
					'Usage: pappardelle companion keys [--pane NAME] [--no-enter] [--keys KEY]... [text]',
				);
				return 1;
			}

			const {space, panes, backend} = runtime();
			const sent = await sendCompanionKeys(panes, space, {...command, text});
			if (sent.kind === 'unsupported') {
				deps.err(
					`Nothing typed: ${sent.what} is not supported under backend: ${backend}`,
				);
				return 1;
			}

			return 0;
		}

		case 'read': {
			const {space, panes} = runtime();
			deps.out(await readCompanionPane(panes, space, command));
			return 0;
		}

		case 'resize': {
			const {space, panes} = runtime();
			await resizeCompanionPane(panes, space, command);
			return relayout(
				deps,
				`Resized ${command.pane} in ${key}'s companion to ${command.size}`,
				key,
			);
		}

		case 'close': {
			const {space, panes} = runtime();
			await closeCompanionPane(panes, space, command.pane);
			return relayout(
				deps,
				`Closed ${command.pane} in ${key}'s companion`,
				key,
			);
		}

		case 'list': {
			const {space, panes} = runtime();
			const listed = await listCompanion(panes, space);
			deps.out(
				command.json
					? JSON.stringify(
							listed.map(pane => ({
								name: pane.name,
								split: pane.split,
								size: pane.size,
								command: pane.command,
								width: pane.cols,
								height: pane.rows,
								shown: pane.shown ?? 'unknown',
							})),
							null,
							2,
						)
					: formatPaneList(listed),
			);
			return 0;
		}

		case 'width': {
			const support = deps.runtime().companionWidth;
			if (support.kind === 'unsupported') {
				deps.err(`Nothing stored: ${support.reason}`);
				return 1;
			}

			const width = command.width === 'reset' ? null : command.width;
			const label =
				width === null
					? `Reset ${key}'s companion width`
					: `Stored ${key} companion width ${width}`;
			const {companionWidths, companionRequests, tuiMarker} = deps.daos();
			const result = await requestCompanionWidth({
				widths: companionWidths,
				requests: companionRequests,
				space: key,
				width,
				tuiIsRunning: () => tuiIsRunning(tuiMarker),
			});
			if (result.outcome === 'applied') {
				deps.out(`Applied ${key} companion width: ${result.columns} columns`);
				return 0;
			}

			return report(deps, label, 'applies', result, key);
		}
	}
}

/**
 * Print where a change landed in the TUI, as the outcome of its layout
 * request says.
 */
function report(
	deps: Required<CompanionCommandDeps>,
	label: string,
	verb: 'applies' | 'shows',
	result: LayoutOutcome,
	space: string,
): number {
	switch (result.outcome) {
		case 'applied': {
			deps.out(`${label}; the TUI shows it`);
			return 0;
		}

		case 'stored': {
			deps.out(`${label}; ${verb} when ${space} is selected`);
			return 0;
		}

		case 'no-pane': {
			deps.out(`${label}; ${verb} when the companion pane is showing`);
			return 0;
		}

		case 'deferred': {
			deps.out(`${label}; ${verb} when the open dialog closes`);
			return 0;
		}

		case 'no-tui': {
			deps.out(`${label}; ${verb} when Pappardelle next launches`);
			return 0;
		}

		case 'failed': {
			deps.err(`${label}; the TUI could not apply it`);
			return 1;
		}

		case 'no-ack': {
			deps.err(`${label}; the running TUI did not confirm`);
			return 1;
		}
	}
}

async function relayout(
	deps: Required<CompanionCommandDeps>,
	label: string,
	space: string,
): Promise<number> {
	const {companionRequests, tuiMarker} = deps.daos();
	const result = await requestCompanionLayout({
		requests: companionRequests,
		space,
		tuiIsRunning: () => tuiIsRunning(tuiMarker),
	});
	return report(deps, label, 'shows', result, space);
}

export async function runCompanionCommand(
	argv: readonly string[],
	options: CompanionCommandDeps,
): Promise<number> {
	const deps: Required<CompanionCommandDeps> = {
		readStdin: defaultReadStdin,
		out: text => console.log(text),
		err: text => console.error(text),
		...options,
	};
	try {
		const command = parseCompanionArgs(argv);
		if (command.verb === 'help') {
			deps.out(command.text);
			return 0;
		}

		return await execute(command, deps.resolveSpace(command.space), deps);
	} catch (error) {
		if (
			error instanceof CompanionUsageError ||
			error instanceof CompanionError ||
			error instanceof NoTargetSpaceError
		) {
			deps.err(error.message);
			return error instanceof CompanionUsageError ? 2 : 1;
		}

		throw error;
	}
}
