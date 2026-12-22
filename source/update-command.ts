import {railNotSupported, type RailBackend} from './restart-command.ts';
import {listKnownRepos} from './state-db.ts';
import {cliFilePath} from './runtime.ts';
import {homedir} from 'node:os';
import {
	currentDefaultServerSession,
	defaultServerTmuxRunner,
	type OuterTmuxRunner,
} from './tmux.ts';
import {confirm} from './confirm.ts';
import {
	installedLaunchCommand,
	listRunningTuis,
	plural,
	type RestartTiming,
	restartTuis,
} from './tui-sessions.ts';
import {stateDaosByRepo} from './state-daos.ts';
import type {StateSettings} from './state-env.ts';
import {prepareStateDb} from './state-prepare.ts';
import {DEFAULT_REPO_STATE_ROOT, type TuiMarkerDao} from './tui-marker.ts';
import {resolveDisplayVersion, runUpdateScript} from './update-check.ts';

// `pappardelle update`: the CLI twin of pressing U in the TUI. U runs the
// installer and then restarts its own TUI on the new build; from a shell there
// may be several TUIs (one per repo) still on the old build, so the user
// decides whether to restart them.

export type RailChoice =
	| {kind: 'chosen'; backend: RailBackend}
	| {kind: 'invalid'; message: string};

export type UpdateCommandDeps = {
	installedVersion: string | null;
	/** Restarting running TUIs goes through its rail tools; an invalid backend has none to name. */
	rail: RailChoice;
	runInstaller: () => number;
	tmux: OuterTmuxRunner;
	repoStateRoot: string;
	/** Every repo with Pappardelle state, whose TUIs may be running. */
	knownRepos: () => Promise<string[]>;
	tuiMarker: (repo: string) => Pick<TuiMarkerDao, 'read'>;
	// Read after the install, which is what creates or rewrites the shim.
	launchCommand: () => Promise<string>;
	timing?: Partial<RestartTiming>;
	currentSession: () => Promise<string | null>;
	isTTY: boolean;
	confirm: (question: string) => Promise<boolean>;
	print: (line: string) => void;
};

export async function runUpdateCommand(
	options: {restartTuis?: boolean},
	deps: UpdateCommandDeps,
): Promise<number> {
	deps.print(
		deps.installedVersion
			? `Updating Pappardelle (currently on ${deps.installedVersion})...`
			: 'Updating Pappardelle...',
	);

	const status = deps.runInstaller();
	if (status !== 0) return status;
	if (deps.rail.kind === 'invalid') {
		if (!options.restartTuis) return 0;
		deps.print(`Not restarting the running TUIs: ${deps.rail.message}`);
		return 2;
	}

	const {backend} = deps.rail;
	if (!backend.railTools) {
		deps.print(
			`${railNotSupported('Restarting the running TUIs', backend.name)}. Quit each with q and relaunch.`,
		);
		return options.restartTuis ? 1 : 0;
	}

	const running = listRunningTuis(deps.tmux, await deps.knownRepos());
	if (running.length === 0) return 0;

	const shouldRestart =
		options.restartTuis ??
		(deps.isTTY &&
			(await deps.confirm(
				`Restart ${running.length} running Pappardelle ${plural(
					running.length,
					'TUI',
				)} on the new build? [y/N] `,
			)));

	if (!shouldRestart) {
		deps.print(
			`Running Pappardelle TUIs are still on the old build: ${running
				.map(tui => tui.session)
				.join(
					', ',
				)}. Run pappardelle restart in each repo to pick up the update.`,
		);
		return 0;
	}

	const failed = await restartTuis(running, await deps.launchCommand(), deps);
	if (failed.length === 0) return 0;
	deps.print(
		`Pappardelle is updated, but ${failed.join(', ')} ${
			failed.length === 1 ? 'is' : 'are'
		} not confirmed on the new build. Quit with q and relaunch.`,
	);
	return 1;
}

export async function defaultUpdateCommandDeps(
	pappardelleDir: string,
	rail: RailChoice,
	settings: StateSettings,
): Promise<UpdateCommandDeps> {
	const {version, isDev} = await resolveDisplayVersion(pappardelleDir);
	await prepareStateDb({settings});
	const daosFor = stateDaosByRepo({settings});
	return {
		installedVersion: version && isDev ? `${version}-dev` : version,
		rail,
		runInstaller: () => runUpdateScript({waitOnFailure: false}),
		tmux: defaultServerTmuxRunner,
		repoStateRoot: DEFAULT_REPO_STATE_ROOT,
		knownRepos: async () => listKnownRepos(settings.dbPath),
		tuiMarker: repo => daosFor(repo).tuiMarker,
		launchCommand: async () =>
			installedLaunchCommand({
				execPath: process.execPath,
				cliPath: cliFilePath(),
				home: homedir(),
			}),
		currentSession: async () => currentDefaultServerSession(process.env),
		isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
		async confirm(question) {
			return confirm(question);
		},
		print(line) {
			console.log(line);
		},
	};
}
