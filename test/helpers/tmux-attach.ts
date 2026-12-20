import {
	EXISTING_ONLY,
	LAST_RUN_UNREADABLE,
	resolveSpaceLaunch,
} from '../../source/agent-launch.ts';
import {configPathsOf, type ConfigLoad} from '../../source/config.ts';
import {agentFrameTitle} from '../../source/config-launch-flags.ts';
import {reportConfigLoad} from '../../source/config-report.ts';
import {
	fileConfigSource,
	readConfigOnce,
} from '../../source/config-repository.ts';
import {showSpace} from '../../source/show-space.ts';
import {readCheckout} from '../../source/space-target.ts';
import {
	agentStartPolicy,
	companionStartPolicy,
	showInViewers,
	spaceAgentName,
	storedLaunch,
	type AsyncTmuxRunner,
	type ViewerRequest,
} from '../../source/tmux.ts';

let latestConfigLoad: ConfigLoad | undefined;

/**
 * Show a space in the tmux viewer panes the way the TUI asks for it: the
 * config is read only when the space's programs must be started, a fast
 * switch names the agent from the config the last slow one read, and a show
 * that fails is reported as the TUI reports it. No test reads the message
 * the viewers then show, so none is shown.
 */
export async function attachToSpace(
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
	const name = options.label ?? issueKey;
	const stored = () => storedLaunch(issueKey);
	const request: ViewerRequest = {
		signal: options.signal,
		run: options.run,
		title: agentFrameTitle(
			spaceAgentName(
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
			const launch = resolveSpaceLaunch(issueKey, issueTitle, load, stored());
			return {
				...(launch.kind === 'held-back'
					? {agent: EXISTING_ONLY, companion: EXISTING_ONLY}
					: {
							agent:
								launch.kind === 'last-run-unreadable'
									? LAST_RUN_UNREADABLE
									: agentStartPolicy(issueKey, {
											...launch.agent,
											worktreePath: mainWorktreePath,
										}),
							companion: companionStartPolicy(issueKey, {
								worktreePath: mainWorktreePath,
								command: launch.companionCommand,
							}),
						}),
				title: () =>
					agentFrameTitle(spaceAgentName(load, issueKey, issueTitle), name),
			};
		},
	};
	const done = async () => ({kind: 'done'}) as const;
	const shown = await showSpace(
		{
			show: async (_space, {started}) =>
				showInViewers(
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
