/**
 * Whether anything is at `file`, a directory included, as existsSync said.
 * Bun.file(file).exists() is false for a directory.
 */
export async function pathExists(file: string): Promise<boolean> {
	try {
		await Bun.file(file).stat();
		return true;
	} catch {
		return false;
	}
}
