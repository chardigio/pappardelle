import {
	EXISTING_ONLY,
	LAST_RUN_UNREADABLE,
	prepareAgentLaunch,
	prepareCompanionLaunch,
	resolveSpaceLaunch,
	storedLaunchOf,
	type AgentLaunchInputs,
	type CompanionLaunchInputs,
	type LaunchContext,
} from '../../source/agent-launch.ts';
import type {StartPolicy} from '../../source/backend-port.ts';
import {configPathsOf, type ConfigLoad} from '../../source/config.ts';
import {agentFrameTitle} from '../../source/config-launch-flags.ts';
import {reportConfigLoad} from '../../source/config-report.ts';
import {
	fileConfigSource,
	readConfigOnce,
} from '../../source/config-repository.ts';
import {showSpace} from '../../source/show-space.ts';
import type {StateDaos} from '../../source/state-daos.ts';
import {readCheckout} from '../../source/space-target.ts';
import {
	getWorktreePath,
	showInViewers,
	spaceAgentName,
	type AsyncTmuxRunner,
	type TmuxSpaces,
	type TmuxViewer,
	type ViewerRequest,
} from '../../source/tmux.ts';

let latestConfigLoad: ConfigLoad | undefined;

function launchContext({daos, checkout}: TmuxSpaces): LaunchContext {
	return {
		backend: 'tmux',
		mainRepoRoot: () => checkout.mainRoot,
		worktreePath: async key => getWorktreePath(daos.spaceIdentities, key),
		stateDb: daos.dbPath,
	};
}

/** Starts a space's agent as `inputs` say, preparing it only when it must start. */
export function agentStartPolicy(
	spaces: TmuxSpaces,
	issueKey: string,
	inputs: AgentLaunchInputs,
): StartPolicy {
	return {
		kind: 'start',
		prepare: async () =>
			prepareAgentLaunch(
				{repo: spaces.checkout.repoName, key: issueKey},
				inputs,
				{...launchContext(spaces), states: spaces.daos.spaceState},
			),
	};
}

export function companionStartPolicy(
	spaces: TmuxSpaces,
	issueKey: string,
	inputs: CompanionLaunchInputs,
): StartPolicy {
	return {
		kind: 'start',
		prepare: async () =>
			prepareCompanionLaunch(
				{repo: spaces.checkout.repoName, key: issueKey},
				inputs,
				launchContext(spaces),
			),
	};
}

/**
 * Show a space in the tmux viewer panes the way the TUI asks for it: the
 * config is read only when the space's programs must be started, a fast
 * switch names the agent from the config the last slow one read, and a show
 * that fails is reported as the TUI reports it. No test reads the message
 * the viewers then show, so none is shown.
 */
export async function attachToSpace(
	{viewer, daos}: {viewer: TmuxViewer; daos: StateDaos},
	agentViewerPaneId: string,
	companionViewerPaneId: string,
	issueKey: string,
	listPaneId: string | undefined,
	mainWorktreePath: string | undefined,
	issueTitle: string | undefined,
	options: {
		signal?: AbortSignal;
		run?: AsyncTmuxRunner;
		label?: string;
		configLoad: ConfigLoad;
	},
): Promise<boolean> {
	const {spaces} = viewer;
	const {spaceState} = spaces.daos;
	const name = options.label ?? issueKey;
	const request: ViewerRequest = {
		signal: options.signal,
		run: options.run,
		title: agentFrameTitle(
			spaceAgentName(
				spaceState,
				latestConfigLoad ?? options.configLoad,
				issueKey,
				issueTitle,
			),
			name,
		),
		async start() {
			// The config files as they are now, as the TUI's repository holds them.
			const {load} = await readConfigOnce(
				fileConfigSource({paths: configPathsOf(readCheckout(process.env))}),
			);
			reportConfigLoad(load);
			latestConfigLoad = load;
			const launch = resolveSpaceLaunch(
				issueKey,
				issueTitle,
				load,
				storedLaunchOf(issueKey, daos),
			);
			return {
				...(launch.kind === 'held-back'
					? {agent: EXISTING_ONLY, companion: EXISTING_ONLY}
					: {
							agent:
								launch.kind === 'last-run-unreadable'
									? LAST_RUN_UNREADABLE
									: agentStartPolicy(spaces, issueKey, {
											...launch.agent,
											worktreePath: mainWorktreePath,
										}),
							companion: companionStartPolicy(spaces, issueKey, {
								worktreePath: mainWorktreePath,
								command: launch.companionCommand,
							}),
						}),
				title: () =>
					agentFrameTitle(
						spaceAgentName(spaceState, load, issueKey, issueTitle),
						name,
					),
			};
		},
	};
	const done = async () => ({kind: 'done'}) as const;
	const shown = await showSpace(
		{
			show: async (_space, {started}) =>
				showInViewers(
					viewer,
					{
						listPaneId: listPaneId ?? '',
						agentViewerPaneId,
						companionViewerPaneId,
					},
					issueKey,
					{...request, started},
				),
			showMessage: done,
			closeSplits: done,
		},
		{repo: 'repo', key: issueKey},
		request,
	);
	return shown.kind === 'shown';
}
