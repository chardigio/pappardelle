import {EXISTING_ONLY, resolveSpaceLaunch} from '../../source/agent-launch.ts';
import {
	getCompanionSplits,
	readConfig,
	type ConfigLoad,
} from '../../source/config.ts';
import {agentFrameTitle} from '../../source/config-launch-flags.ts';
import {readReportedConfig} from '../../source/config-report.ts';
import {
	agentStartPolicy,
	companionStartPolicy,
	showInViewers,
	spaceAgentName,
	storedLaunch,
	type AsyncTmuxRunner,
} from '../../source/tmux.ts';

let latestConfigLoad: ConfigLoad | undefined;

/**
 * Show a space in the tmux viewer panes the way the TUI asks for it: the
 * config is read only when the space's programs must be started, and a fast
 * switch names the agent from the config the last slow one read.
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
	let started: ConfigLoad | undefined;
	const shown = await showInViewers(
		{listPaneId: listPaneId ?? '', agentViewerPaneId, companionViewerPaneId},
		issueKey,
		{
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
				const load = readReportedConfig();
				latestConfigLoad = load;
				started = load;
				const launch = resolveSpaceLaunch(issueKey, issueTitle, load, stored());
				return {
					...(launch.kind === 'held-back'
						? {agent: EXISTING_ONLY, companion: EXISTING_ONLY}
						: {
								agent: agentStartPolicy(issueKey, {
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
			seedSplits() {
				const load = started ?? readConfig();
				return load.kind === 'valid'
					? getCompanionSplits(load.config, issueTitle, stored().profile)
					: undefined;
			},
		},
	);
	return shown.kind === 'shown';
}
