/**
 * Identity by device and inode rather than realpath: Bun's realpath throws
 * EOPNOTSUPP on Unix sockets (tmux servers) on macOS, and /tmp there is a
 * symlink to /private/tmp.
 */
export async function sameFile(a: string, b: string): Promise<boolean> {
	try {
		const [left, right] = await Promise.all([
			Bun.file(a).stat(),
			Bun.file(b).stat(),
		]);
		return left.dev === right.dev && left.ino === right.ino;
	} catch {
		return a === b;
	}
}
