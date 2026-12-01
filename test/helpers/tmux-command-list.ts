import type {OuterTmuxRunner} from '../../source/tmux.ts';
import type {SendTmuxRunner} from '../../source/tmux-send.ts';

type Result = ReturnType<OuterTmuxRunner>;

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
 * list: in order, stopping at the first that fails. Stdin goes to the first.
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
			const next = (answered: Result): Result | Promise<Result> =>
				answered.error !== undefined || answered.status !== 0
					? answered
					: run(index + 1, answered);
			return result instanceof Promise ? result.then(next) : next(result);
		};

		return run(0);
	};
}
