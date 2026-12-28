import path from 'node:path';
import {tmuxLayoutHost} from '../../source/tmux-host.ts';
import {readySession} from './host-contract.ts';
import {stopProcessesNaming} from './processes.ts';
import {testTmuxState} from './state.ts';
import {setTestEnv, teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';
import {tmuxOn} from './tmux-test.ts';

/** The space the servers' state holds. */
export const KEY = 'KEY-1';

/** An inner and an outer tmux server of the test's own. */
export async function servers() {
	const dir = tempDir('papp-layout-');
	const inner = path.join(dir, 'inner');
	const outer = path.join(dir, 'outer');
	const state = await testTmuxState({innerSocket: inner, spaces: [KEY]});
	setTestEnv('TMUX', undefined);
	setTestEnv('SHELL', '/bin/sh');
	teardown(async () => stopProcessesNaming(state.stateDir, 0));
	const on = (socket: string) => {
		const tmux = tmuxOn(socket);
		teardown(() => tmux('kill-server'));
		return (...args: string[]) => {
			const {status, stdout, stderr} = tmux(...args);
			if (status !== 0) throw new Error(`tmux ${args[0]}: ${stderr}`);
			return stdout.trim();
		};
	};

	return {dir, state, outer, runInner: on(inner), runOuter: on(outer), inner};
}

/** The rail's window laid out on the outer server, as the TUI does it. */
export async function laidOut() {
	const {dir, state, outer, runInner, runOuter} = await servers();
	runOuter(
		'new-session',
		'-d',
		'-s',
		'fixture',
		'-x',
		'200',
		'-y',
		'50',
		// The shell a viewer leaves; tmux sets it by itself only from 3.5.
		'-e',
		'SHELL=/bin/sh',
		';',
		'set-option',
		'-g',
		'status',
		'off',
	);
	const rail = runOuter('display-message', '-p', '#{pane_id}');
	setTestEnv('TMUX', `${outer},0,0`);
	setTestEnv('TMUX_PANE', rail);
	const session = await readySession(
		tmuxLayoutHost({
			spaces: state.spaces,
			place: {
				socket: outer,
				pane: rail,
				tmpdir: null,
				onDefault: false,
				onInner: false,
			},
			tuiMarker: {read: () => null},
			repo: state.repo,
		}),
	);
	const panes = () =>
		runOuter('list-panes', '-t', rail, '-F', '#{pane_id}').split('\n');
	return {dir, state, runInner, runOuter, rail, session, panes};
}
