import type {TerminalBackend} from '../../source/backend-port.ts';
import {createBackend, readBackendEnv} from '../../source/backends.ts';
import type {
	ProgramStatusDao,
	StatusTmuxRunner,
} from '../../source/program-status-monitor.ts';
import type {SpaceIdentityDao} from '../../source/space-identity.ts';
import type {OuterTmuxRunner} from '../../source/tmux.ts';
import type {TmuxPlace, TmuxStatus} from '../../source/tmux-runtime.ts';
import {innerServerOver} from './tmux-command-list.ts';
import {unreachable} from './unreachable.ts';

/** A process outside every tmux server. */
export const OUTSIDE_TMUX: TmuxPlace = {
	socket: null,
	pane: null,
	innerSocket: 'pappardelle_inner',
	tmpdir: null,
	onInner: false,
	onDefault: false,
};

/**
 * `status.run` over a test's inner-server fake: the socket flags dropped, and
 * a call tmux would refuse thrown with its exit code, as `execFile` throws it.
 */
export function asyncOver(runner: OuterTmuxRunner): StatusTmuxRunner {
	return async args => {
		const result = runner(
			args[0] === '-L' || args[0] === '-S' ? args.slice(2) : args,
		);
		if (result.error) throw result.error;
		if (result.status !== 0) {
			throw Object.assign(new Error(result.stderr ?? 'tmux failed'), {
				code: result.status,
			});
		}

		return result.stdout;
	};
}

/**
 * The status reads of a process other than the rail, with every snapshot
 * read from `read`. A test that passes no runner expects no agent listed.
 */
export function readStatus(
	options: {
		runner?: OuterTmuxRunner;
		read?: ProgramStatusDao['read'];
	} = {},
): TmuxStatus {
	return {
		snapshots: {
			read: options.read ?? (async () => null),
			monitor: () => unreachable('only the rail monitors panes'),
			monitored: () => unreachable('only the rail monitors panes'),
			watch: () => unreachable('no report is watched'),
		},
		monitors: 'read',
		run: options.runner
			? asyncOver(options.runner)
			: async () => unreachable('no agent is listed'),
	};
}

/**
 * A tmux backend whose inner server is `runner`, for a process other than the
 * rail, reading each agent's report from `read`.
 */
export function tmuxBackendOver(
	identities: Pick<SpaceIdentityDao, 'get' | 'list'>,
	runner: OuterTmuxRunner,
	read?: ProgramStatusDao['read'],
): TerminalBackend {
	return createBackend('tmux', {
		env: readBackendEnv({}),
		identities,
		tuiMarker: {read: () => unreachable('no rail is entered')},
		tmux: {
			inner: innerServerOver(runner),
			outer: () => unreachable('only the inner server is read'),
			status: readStatus({runner, read}),
		},
		connectCore: () => unreachable('tmux reaches no core'),
		herdr: async () => unreachable('no herdr pane is laid out'),
		herdrApp: async () => unreachable('no Herdr window is laid out'),
	});
}
