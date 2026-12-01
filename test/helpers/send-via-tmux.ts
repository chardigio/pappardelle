import {parseAgentKeys} from '../../source/agent-keys.ts';
import {
	pressAgentKeys,
	submitPrompt,
	type SendResult,
} from '../../source/agent-send.ts';
import type {SpaceRef, TerminalRuntime} from '../../source/backend-port.ts';
import type {
	ProgramStatusSnapshot,
	StatusPane,
	StatusTmuxRunner,
} from '../../source/program-status-monitor.ts';
import {storedIdentity} from '../../source/tmux.ts';
import {tmuxRuntime} from '../../source/tmux-runtime.ts';
import {
	defaultInnerSendRunner,
	type SendTmuxRunner,
} from '../../source/tmux-send.ts';
import {asCommandList} from './tmux-command-list.ts';
import {OUTSIDE_TMUX} from './tmux-status.ts';
import {unreachable} from './unreachable.ts';

type SnapshotReader = (
	key: string,
	pane: StatusPane,
) => Promise<ProgramStatusSnapshot | null>;

/** `status.run` over the test's inner server, failing as `execFile` does. */
function statusOver(runner: SendTmuxRunner): StatusTmuxRunner {
	return async args => {
		const result = await runner(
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
 * The tmux runtime over a test's inner server `runner`, as the send rule
 * reaches it. Its agent windows count as viewed, so reading one never resizes
 * it, and the server holds no legacy sessions to rename.
 */
function runtimeOver(
	runner: SendTmuxRunner,
	readSnapshot?: SnapshotReader,
): TerminalRuntime {
	return tmuxRuntime({
		identities: {
			get(key) {
				const identity = storedIdentity(key);
				return identity ? {kind: 'identity', identity} : {kind: 'unknown'};
			},
			list: () => unreachable('a send reads one space'),
		},
		runners: {
			inner: args =>
				args[0] === 'display-message'
					? {status: 0, stdout: '1 200 80\n'}
					: {status: 0, stdout: ''},
			outer: () => unreachable('a send stays on the inner server'),
			send: runner,
		},
		place: OUTSIDE_TMUX,
		status: {
			snapshots: {
				read: readSnapshot ?? (async () => null),
				monitor: () => unreachable('only the rail monitors panes'),
				monitored: () => unreachable('only the rail monitors panes'),
				watch: () => unreachable('a send watches no reports'),
			},
			monitors: 'read',
			run: statusOver(runner),
		},
		async sleep() {},
	});
}

function spaceOf(key: string): SpaceRef {
	return {repo: storedIdentity(key)?.repo ?? 'unknown', key};
}

/**
 * The test's fake, answering a tmux command list one command at a time;
 * `tmuxCalls` gets each call tmux itself would have been run with.
 */
function fakeServer(
	runner: SendTmuxRunner | undefined,
	tmuxCalls?: string[][],
): SendTmuxRunner {
	if (!runner) return defaultInnerSendRunner;
	const commands = asCommandList(runner);
	return async (args, input) => {
		tmuxCalls?.push([...args]);
		return commands(args, input);
	};
}

/** `pappardelle send KEY TEXT` under tmux, through the shared send rule. */
export async function sendToSpaceAgent(
	key: string,
	text: string,
	options: {
		runner?: SendTmuxRunner;
		lockDir?: string;
		lockTimeoutMs?: number;
		force?: boolean;
		sleep?: (ms: number) => Promise<void>;
		readSnapshot?: SnapshotReader;
		tmuxCalls?: string[][];
	} = {},
): Promise<SendResult> {
	return submitPrompt(
		runtimeOver(
			fakeServer(options.runner, options.tmuxCalls),
			options.readSnapshot,
		),
		spaceOf(key),
		text,
		{
			force: options.force,
			sleep: options.sleep,
			lock: {dir: options.lockDir, timeoutMs: options.lockTimeoutMs},
		},
	);
}

/** `pappardelle send KEY --keys …` under tmux, through the shared send rule. */
export async function sendKeysToSpaceAgent(
	key: string,
	names: readonly string[],
	options: {
		runner?: SendTmuxRunner;
		answering?: boolean;
		pause?: (ms: number) => void;
		readSnapshot?: SnapshotReader;
	} = {},
): Promise<'sent' | 'prompt' | 'no-session' | 'failed' | 'unavailable'> {
	const parsed = parseAgentKeys(names);
	if (parsed.kind === 'invalid') throw new Error(parsed.hint);
	const result = await pressAgentKeys(
		runtimeOver(fakeServer(options.runner), options.readSnapshot),
		spaceOf(key),
		parsed.keys,
		{
			answering: options.answering,
			async sleep(ms) {
				options.pause?.(ms);
			},
		},
	);
	if (result.kind === 'unsupported') {
		throw new Error('tmux types every key');
	}

	return result.kind;
}
