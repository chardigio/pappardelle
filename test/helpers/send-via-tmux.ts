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
import type {SendTmuxRunner, TmuxSpaces} from '../../source/tmux.ts';
import {tmuxRuntime} from '../../source/tmux-runtime.ts';
import {innerSendRunner} from '../../source/tmux-send.ts';
import {innerServerOver} from './tmux-command-list.ts';
import {OUTSIDE_TMUX} from './tmux-status.ts';
import {unreachable} from './unreachable.ts';

type SnapshotReader = (
	key: string,
	pane: StatusPane,
) => Promise<ProgramStatusSnapshot | null>;

/** `status.run` over the test's inner server, with the socket flags dropped. */
function statusOver(runner: SendTmuxRunner): StatusTmuxRunner {
	return async args =>
		runner(args[0] === '-L' || args[0] === '-S' ? args.slice(2) : args);
}

/**
 * The tmux runtime over a test's inner server `runner`, as the send rule
 * reaches it. The server holds no legacy sessions to rename.
 */
function runtimeOver(
	spaces: TmuxSpaces,
	runner: SendTmuxRunner,
	readSnapshot?: SnapshotReader,
): TerminalRuntime {
	return tmuxRuntime({
		spaces,
		runners: {
			// Asked only for legacy sessions to rename.
			inner: () => ({status: 0, stdout: ''}),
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

function spaceOf(spaces: TmuxSpaces, key: string): SpaceRef {
	return {repo: spaces.checkout.repoName, key};
}

/**
 * The test's fake, answering a tmux command list one command at a time;
 * `tmuxCalls` gets each call tmux itself would have been run with.
 */
function fakeServer(
	{innerSocket}: TmuxSpaces,
	runner: SendTmuxRunner | undefined,
	tmuxCalls?: string[][],
): SendTmuxRunner {
	if (!runner) return innerSendRunner(innerSocket);
	const commands = innerServerOver(runner);
	return async (args, input) => {
		tmuxCalls?.push([...args]);
		return commands(args, input);
	};
}

/** `pappardelle send KEY TEXT` under tmux, through the shared send rule. */
async function sendToSpaceAgent(
	spaces: TmuxSpaces,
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
			spaces,
			fakeServer(spaces, options.runner, options.tmuxCalls),
			options.readSnapshot,
		),
		spaceOf(spaces, key),
		text,
		{
			force: options.force,
			sleep: options.sleep,
			lock: {dir: options.lockDir, timeoutMs: options.lockTimeoutMs},
		},
	);
}

/** `pappardelle send KEY --keys …` under tmux, through the shared send rule. */
async function sendKeysToSpaceAgent(
	spaces: TmuxSpaces,
	key: string,
	names: readonly string[],
	options: {
		runner?: SendTmuxRunner;
		answering?: boolean;
		pause?: (ms: number) => void;
		readSnapshot?: SnapshotReader;
	} = {},
): Promise<
	'sent' | 'prompt' | 'no-session' | 'exited' | 'failed' | 'unavailable'
> {
	const parsed = parseAgentKeys(names);
	if (parsed.kind === 'invalid') throw new Error(parsed.hint);
	const result = await pressAgentKeys(
		runtimeOver(
			spaces,
			fakeServer(spaces, options.runner),
			options.readSnapshot,
		),
		spaceOf(spaces, key),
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

type WithoutSpaces<Send> = Send extends (
	spaces: TmuxSpaces,
	...args: infer Args
) => infer Result
	? (...args: Args) => Result
	: never;

/** The two sends to the agents of `spaces`, which is read on each one. */
export function sendViaTmux(spaces: () => TmuxSpaces): {
	sendToSpaceAgent: WithoutSpaces<typeof sendToSpaceAgent>;
	sendKeysToSpaceAgent: WithoutSpaces<typeof sendKeysToSpaceAgent>;
} {
	return {
		sendToSpaceAgent: async (...args) => sendToSpaceAgent(spaces(), ...args),
		sendKeysToSpaceAgent: async (...args) =>
			sendKeysToSpaceAgent(spaces(), ...args),
	};
}
