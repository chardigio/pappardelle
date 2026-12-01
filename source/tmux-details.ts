// A space's tmux sessions and panes, which `pappardelle space` and
// `pappardelle spaces` report for scripts that drive tmux themselves.

import type {SpaceRef, TmuxDetails, TmuxSessions} from './backend-port.ts';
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
	const rows = (session: string, format: string): string[] => {
		const result = runner([
			'list-panes',
			'-s',
			'-t',
			exactSessionTarget(session),
			'-F',
			format,
		]);
		return result.error || result.status !== 0
			? []
			: result.stdout.split('\n').filter(Boolean);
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
		panes(space) {
			const named = sessions(space);
			if (!named) return {agent: null, companion: null};
			const companion = companionMainPane(
				rows(named.companionSession, '#{pane_id}\t#{@pappa_pane}').map(row => {
					const [paneId = '', name = ''] = row.split('\t');
					return {paneId, name: name || null};
				}),
			);
			return {
				agent:
					statusPaneOf(
						rows(named.agentSession, AGENT_PANE_FORMAT),
						named.socket,
					)?.id ?? null,
				companion: companion?.paneId ?? null,
			};
		},
	};
}
