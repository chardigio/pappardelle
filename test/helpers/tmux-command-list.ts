import type {OuterTmuxRunner, SendTmuxRunner} from '../../source/tmux.ts';
import type {TmuxResult as Result} from '../../source/tmux-result.ts';

/** The commands of one tmux call: its arguments split at each lone `;`. */
export function tmuxCommands(args: readonly string[]): string[][] {
	const commands: string[][] = [[]];
	for (const arg of args) {
		if (arg === ';') commands.push([]);
		else commands.at(-1)!.push(arg);
	}

	return commands;
}

/**
 * A fake that answers one tmux command at a time, run as tmux runs a command
 * list: in order, stopping at the first that fails, with the output of each
 * one run. Stdin goes to the first.
 */
export function asCommandList(fake: OuterTmuxRunner): OuterTmuxRunner;
export function asCommandList(fake: SendTmuxRunner): SendTmuxRunner;
export function asCommandList(
	fake: SendTmuxRunner,
): SendTmuxRunner | OuterTmuxRunner {
	return (
		args: readonly string[],
		input?: string,
	): Result | Promise<Result> => {
		const commands = tmuxCommands(args);
		if (commands.length === 1) return fake(args, input);
		const run = (index: number, last?: Result): Result | Promise<Result> => {
			if (index === commands.length) return last!;
			const result = fake(commands[index]!, index === 0 ? input : undefined);
			const next = (answered: Result): Result | Promise<Result> => {
				if (answered.status === null) return answered;
				const output = {
					...answered,
					stdout: `${last?.status === 0 ? last.stdout : ''}${answered.stdout}`,
				};
				return answered.status === 0 ? run(index + 1, output) : output;
			};

			return result instanceof Promise ? result.then(next) : next(result);
		};

		return run(0);
	};
}

// A window a client shows, larger than the size a read grows one to.
const SHOWN_WINDOW = '1 200 80\n';
const READS = new Set(['display-message', 'capture-pane']);

/**
 * A test's inner tmux server over `fake`, which answers `list-sessions` and
 * whatever the test cares about: each call runs as `asCommandList` runs it,
 * a read aimed at a session the fake does not list fails as tmux's does, and
 * the agent's window is one a client shows.
 */
export function innerServerOver(fake: OuterTmuxRunner): OuterTmuxRunner;
export function innerServerOver(fake: SendTmuxRunner): SendTmuxRunner;
export function innerServerOver(
	fake: SendTmuxRunner,
): SendTmuxRunner | OuterTmuxRunner {
	const commands = asCommandList((args, input): Result | Promise<Result> =>
		args[0] === 'display-message'
			? {status: 0, stdout: SHOWN_WINDOW}
			: fake(args, input),
	);
	return (
		args: readonly string[],
		input?: string,
	): Result | Promise<Result> => {
		const read = tmuxCommands(args).find(command => READS.has(command[0]!));
		const session = read
			? /^=(.*):$/.exec(read[read.indexOf('-t') + 1] ?? '')?.[1]
			: undefined;
		if (session === undefined) return commands(args, input);
		const check = (listed: Result): Result | Promise<Result> =>
			listed.status === 0 && listed.stdout.split('\n').includes(session)
				? commands(args, input)
				: {status: 1, stdout: '', stderr: `can't find session: ${session}\n`};
		const listed = fake(['list-sessions', '-F', '#{session_name}']);
		return listed instanceof Promise ? listed.then(check) : check(listed);
	};
}
