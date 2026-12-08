import {
	EXISTING_ONLY,
	LAST_RUN_UNREADABLE,
	resolveSpaceLaunch,
} from '../../source/agent-launch.ts';
import type {ConfigLoad} from '../../source/config.ts';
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
				const load = await readReportedConfig();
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
		},
	);
	return shown.kind === 'shown';
}
