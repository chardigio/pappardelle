import path from 'node:path';

/** What the build compiles source/pty-shim.c to, next to the executable. */
export const PTY_SHIM_LIBRARY = 'pty-shim.so';
export const ptyShimSource = path.join(import.meta.dir, 'pty-shim.c');
// glibc before 2.34 keeps openpty in libutil; macOS has it in libSystem.
export const ptyShimLinkLibraries: string[] =
	process.platform === 'darwin' ? [] : ['util'];
