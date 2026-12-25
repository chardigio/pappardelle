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
	 * Ends the command, the wait for Enter and all they started. A popup still
	 * opening would outlive a close sent too early, so its shell is waited for,
	 * and never starts the command. `gone` resolves when the popup has closed,
	 * and `onTimeout` closes one whose shell never starts.
	 */
	end(gone: Promise<void>, onTimeout: () => void): Promise<void>;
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

	return {
		script: heldCommandScript(command, {
			readyPath,
			cancelPath,
			statusPath,
		}),
		async exitCode() {
			const code = await read(statusPath);
			return code ? Number(code) : undefined;
		},
		async end(gone, onTimeout) {
			await Bun.write(cancelPath, '');
			const ready =
				(await read(readyPath)) ??
				(await waitForPopupReady(dir, readyPath, gone, onTimeout));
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
 * The shell reports itself at `readyPath` first, runs nothing when
 * `cancelPath` exists by then, and writes the exit code to `statusPath` before
 * the wait.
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
		reportPopupShell(readyPath),
		`if [ -e ${shellQuote(cancelPath)} ]; then exit; fi`,
		`sh -c ${shellQuote(command)}`,
		'code=$?',
		`printf '%s' "$code" > ${shellQuote(statusPath)}`,
		'if [ "$code" -ne 0 ]; then stty sane; printf "\\n[exited %s — press Enter to close]" "$code"; read -r _; fi',
		'exit "$code"',
	].join('; ');
}
