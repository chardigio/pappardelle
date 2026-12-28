import {
	access,
	chmod,
	constants,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import path from 'node:path';

export type ConfigFileWrite = {path: string; content: string};

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Write every file, or none if any can't be written: a half-written config
 * resolves differently from both the old and the new one. A symlinked config
 * (a dotfiles checkout) is rewritten at its target so the link survives, and
 * each file keeps its permissions; a read-only one is refused. A file that
 * doesn't exist yet is created.
 */
export async function writeConfigFilesAtomically(
	writes: readonly ConfigFileWrite[],
): Promise<void> {
	const staged: Array<{target: string; temporary: string}> = [];
	try {
		for (const {path: filePath, content} of writes) {
			let target = filePath;
			let mode: number | undefined;
			try {
				target = await realpath(filePath);
				await access(target, constants.W_OK);
				({mode} = await stat(target));
			} catch (error) {
				if (!isMissing(error)) throw error;
			}

			const temporary = path.join(
				path.dirname(target),
				`.${path.basename(target)}.pappardelle-write`,
			);
			await writeFile(temporary, content);
			// The umask applies to a create mode, and a leftover temporary keeps its own.
			if (mode !== undefined) await chmod(temporary, mode);
			staged.push({target, temporary});
		}
	} catch (error) {
		await Promise.all(
			staged.map(async ({temporary}) => rm(temporary, {force: true})),
		);
		throw error;
	}

	for (const {target, temporary} of staged) {
		await rename(temporary, target);
	}
}
