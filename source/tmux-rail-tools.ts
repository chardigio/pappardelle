// The tmux rail seen from outside the TUI: rerunning it, and listing or
// watching the panes of every `pappardelle-<repo>` session on the user's
// tmux server.

import type {RailTools} from './backend-port.ts';
import type {OuterTmuxRunner} from './tmux.ts';
import {tmuxFailure} from './tmux-result.ts';

export type TmuxRailToolsDeps = {
	/** The user's own tmux server, where the rails' sessions are. */
	server: OuterTmuxRunner;
	/** `pappardelle restart` for this repo, as its exit status. */
	restart: () => Promise<number>;
	/** `pappardelle restart --hard`, as its exit status. */
	hardRestart?: (yes: boolean) => Promise<number>;
	now: () => Date;
	sleep: (ms: number) => Promise<void>;
};

const PANE_FIELDS = [
	'#{session_name}',
	'#{pane_id}',
	'#{@pappardelle_title}',
	'#{pane_current_command}',
	'#{pane_start_command}',
].join('\t');

const isRailLine = (line: string) => line.startsWith('pappardelle-');

export function tmuxRailTools(deps: TmuxRailToolsDeps): RailTools {
	const read = (args: string[]) => {
		const result = deps.server(args);
		return result.status === 0 ? result.stdout : '';
	};

	return {
		async restart() {
			const status = await deps.restart();
			return status === 0
				? {kind: 'restarted'}
				: {kind: 'failed', reason: `restart exited ${status}`};
		},

		async hardRestart(yes) {
			if (!deps.hardRestart) {
				return {kind: 'failed', reason: 'hardRestart not configured'};
			}

			const status = await deps.hardRestart(yes);
			return status === 0
				? {kind: 'restarted'}
				: {kind: 'failed', reason: `restart --hard exited ${status}`};
		},

		async panes() {
			const result = deps.server(['list-panes', '-a', '-F', PANE_FIELDS]);
			if (result.status !== 0) {
				return {
					kind: 'failed',
					reason: `tmux list-panes failed: ${tmuxFailure(result)}`,
				};
			}

			const rows = result.stdout
				.split('\n')
				.filter(line => isRailLine(line))
				.map(line => line.split('\t'));
			return {
				kind: 'rows',
				text: [['SESSION', 'PANE', 'TITLE', 'RUNNING', 'STARTED AS'], ...rows]
					.map(row => row.join('\t'))
					.join('\n'),
			};
		},

		async focusLog(seconds, out) {
			const end = deps.now().getTime() + seconds * 1000;
			let previous = '';
			while (deps.now().getTime() < end) {
				const active = read([
					'list-panes',
					'-a',
					'-F',
					'#{session_name}:#{pane_id}:#{pane_active}',
				])
					.split('\n')
					.filter(line => isRailLine(line) && line.endsWith(':1'))
					.map(line => line.slice(0, -2))
					.join(' ');
				const clients = read([
					'list-clients',
					'-F',
					'#{client_session}:#{client_flags}',
				])
					.split('\n')
					.filter(Boolean)
					.join(' ');
				const line = `${active} | ${clients}`;
				if (line !== previous) {
					out(`${deps.now().toISOString().slice(11, 23)} ${line}`);
					previous = line;
				}

				await deps.sleep(50);
			}

			return {kind: 'done'};
		},
	};
}
