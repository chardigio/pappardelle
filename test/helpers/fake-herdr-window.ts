import type {AppCli} from '../../source/herdr/app.ts';
import {
	failed,
	reportedFailure,
	succeeded,
} from '../../source/herdr/failure.ts';

/**
 * A Herdr window holding one tab with the rail's pane `p1` (terminal `t1`),
 * answering the `herdr-app` commands the layout uses. Commands in `refuse`
 * fail as the window reports a refusal; the set may change as a test goes.
 * Every `do` command is kept in `commands`. `shot` draws a frame and `status`
 * names the focused pane.
 */
export function fakeWindow(refuse: ReadonlySet<string> = new Set()) {
	const panes = [{terminal: 't1', pane: 'p1'}];
	const commands: string[][] = [];
	// A show or focus applies at the next frame, and one sent before that
	// frame replaces it, as the window does while it is off screen.
	let pending: {pane: string; terminal: string | null} | null = null;
	let focused = 'p1';
	const showing = new Map<string, string>();
	const cli: AppCli = async args => {
		if (args[0] === 'shot') {
			if (pending) {
				focused = pending.pane;
				if (pending.terminal) showing.set(pending.pane, pending.terminal);
				pending = null;
			}

			return succeeded({kind: 'text', text: args[1] ?? ''});
		}

		if (args[0] === 'status') {
			return succeeded({kind: 'json', value: {focused_pane: focused}});
		}

		if (args[0] === 'ls') {
			const terminals = panes.map(pane => ({...pane, sub_agents: []}));
			return succeeded({
				kind: 'json',
				value: {
					spaces: [
						{
							id: 'sp1',
							name: 'repo',
							tabs: [{id: 'tb1', name: 'rail', terminals}],
						},
					],
				},
			});
		}

		commands.push(args.slice(1));
		const command = args[1] ?? '';
		if (refuse.has(command)) {
			return failed(
				reportedFailure({
					source: 'herdr-app',
					call: command,
					code: null,
					message: 'refused',
				}),
			);
		}

		const flag = (name: string) => args[args.indexOf(`--${name}`) + 1] ?? '';
		if (command === 'terminal.show') {
			pending = {pane: flag('pane'), terminal: flag('terminal')};
		}

		if (command === 'pane.focus')
			pending = {pane: flag('pane'), terminal: null};

		if (command === 'pane.split') {
			const pane = {
				terminal: `t${panes.length + 1}`,
				pane: `p${panes.length + 1}`,
			};
			panes.push(pane);
			return succeeded({kind: 'json', value: pane});
		}

		return succeeded({kind: 'json', value: {ok: true}});
	};

	return {
		panes,
		commands,
		cli,
		/** The terminal each pane draws, once a frame has drawn it. */
		showing,
		focused: () => focused,
	};
}
