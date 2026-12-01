// A space's tmux sessions and panes, which `pappardelle space` and
// `pappardelle spaces` report for scripts that drive tmux themselves.

import type {
	SpacePanes,
	SpaceRef,
	TmuxDetails,
	TmuxSessions,
} from './backend-port.ts';
import {companionMainPane} from './tmux-companion-panes.ts';
import {
	AGENT_PANE_FORMAT,
	statusPaneOf,
	statusSocketFlag,
} from './program-status-monitor.ts';
import {legacyAgentSession, type SpaceIdentityDao} from './space-identity.ts';
import {exactSessionTarget, type OuterTmuxRunner} from './tmux.ts';

export function tmuxDetails(deps: {
	identities: Pick<SpaceIdentityDao, 'get'>;
	/** The inner server, read only. */
	runner: OuterTmuxRunner;
}): TmuxDetails {
	const {identities, runner} = deps;
	type PaneRow = {paneId: string; name: string | null; agentLine: string};
	const listPanes = (): Map<string, PaneRow[]> => {
		const result = runner([
			'list-panes',
			'-a',
			'-F',
			`#{session_name}\t#{pane_id}\t#{@pappa_pane}\t${AGENT_PANE_FORMAT}`,
		]);
		const bySession = new Map<string, PaneRow[]>();
		if (result.error || result.status !== 0) return bySession;
		for (const line of result.stdout.split('\n').filter(Boolean)) {
			const [session = '', paneId = '', name = '', ...rest] = line.split('\t');
			const rows = bySession.get(session) ?? [];
			rows.push({paneId, name: name || null, agentLine: rest.join('\t')});
			bySession.set(session, rows);
		}

		return bySession;
	};

	const sessions = (space: SpaceRef): TmuxSessions | null => {
		const lookup = identities.get(space.key);
		if (lookup.kind !== 'identity') return null;
		const {tmux} = lookup.identity;
		return {
			...tmux,
			socketFlag: statusSocketFlag(tmux.socket),
			legacyAgentSession: legacyAgentSession(tmux.agentSession),
			agentTarget: exactSessionTarget(tmux.agentSession),
			companionTarget: exactSessionTarget(tmux.companionSession),
		};
	};

	return {
		sessions,
		panes() {
			let listed: Map<string, PaneRow[]> | undefined;
			return (space): SpacePanes => {
				const named = sessions(space);
				if (!named) return {agent: null, companion: null};
				listed ??= listPanes();
				const rows = (session: string) => listed!.get(session) ?? [];
				return {
					agent:
						statusPaneOf(
							rows(named.agentSession).map(row => row.agentLine),
							named.socket,
						)?.id ?? null,
					companion:
						companionMainPane(rows(named.companionSession))?.paneId ?? null,
				};
			};
		},
	};
}
