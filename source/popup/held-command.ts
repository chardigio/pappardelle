import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {endProcessTree} from '../process-tree.ts';
import {shellQuote} from '../shell-quote.ts';
import {reportPopupShell, waitForPopupReady} from './terminal.ts';

/** A command popup's program, from before its popup opens until it is gone. */
export type HeldCommand = {
	/** What the popup runs with `sh -c`. */
	script: string;
	/** What the command exited with, from when it ends, held or not. */
	exitCode(): Promise<number | undefined>;
	/**
	 * Ends the process tree of the command and of its wait for Enter when
	 * `signal` aborted, or when the popup closed under the command, which may
	 * have ignored the hangup. Leaves alone what a command that ended by itself
	 * left running.
	 */
	end(popup: {
		signal: AbortSignal;
		/** Resolves when the popup has closed. */
		gone: Promise<void>;
		close: () => void;
	}): Promise<void>;
	/** Removes the files the script reports through. */
	dispose(): Promise<void>;
};

/** Prepares `command` for a popup. See heldCommandScript. */
export async function holdCommand(command: string): Promise<HeldCommand> {
	const dir = await mkdtemp(path.join(tmpdir(), 'pappardelle-popup-cmd-'));
	const readyPath = path.join(dir, 'ready');
	const cancelPath = path.join(dir, 'cancelled');
	const statusPath = path.join(dir, 'exit-code');
	const read = async (file: string) => {
		try {
			return await Bun.file(file).text();
		} catch {
			return undefined;
		}
	};

	const exitCode = async () => {
		const code = await read(statusPath);
		return code ? Number(code) : undefined;
	};

	return {
		script: heldCommandScript(command, {
			readyPath,
			cancelPath,
			statusPath,
		}),
		exitCode,
		async end({signal, gone, close}) {
			if (!signal.aborted && (await exitCode()) !== undefined) return;
			// A popup still opening would outlive a close sent now, so its shell is
			// waited for. It never starts the command.
			await Bun.write(cancelPath, '');
			const ready =
				(await read(readyPath)) ??
				(await waitForPopupReady(dir, readyPath, gone, close));
			if (ready) await endProcessTree(Number.parseInt(ready, 10));
		},
		dispose: async () => rm(dir, {recursive: true, force: true}),
	};
}

/**
 * The `sh` script a command popup runs: `command`, then, when it failed, a
 * wait for Enter so its output can be read. The popup host can't do the
 * waiting: tmux's own (`display-popup -EE`) leaves a dead pane that no key
 * closes from tmux 3.9 on. `stty sane` because a program that died in raw mode
 * leaves Enter sending a carriage return, which ends no `read`.
 *
 * The shell reports itself at `readyPath` first and writes the exit code to
 * `statusPath` before the wait. It runs nothing when `cancelPath` exists, or
 * when it can't report: the TUI has given up on it and removed the directory.
 */
export function heldCommandScript(
	command: string,
	{
		readyPath,
		cancelPath,
		statusPath,
	}: {readyPath: string; cancelPath: string; statusPath: string},
): string {
	return [
		`${reportPopupShell(readyPath)} || exit`,
		`if [ -e ${shellQuote(cancelPath)} ]; then exit; fi`,
		`sh -c ${shellQuote(command)}`,
		'code=$?',
		`printf '%s' "$code" > ${shellQuote(statusPath)}`,
		'if [ "$code" -ne 0 ]; then stty sane; printf "\\n[exited %s — press Enter to close]" "$code"; read -r _; fi',
		'exit "$code"',
	].join('; ');
}
