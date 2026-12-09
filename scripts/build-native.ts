import path from 'node:path';
import packageJson from '../package.json';
import {
	PTY_SHIM_LIBRARY,
	ptyShimLinkLibraries,
	ptyShimSource,
} from '../source/pty-shim.ts';
import {processFailure, runProcess, succeeded} from '../source/subprocess.ts';

export async function buildNative(destination: string) {
	const project = path.resolve(import.meta.dirname, '..');
	const {platform} = process;
	const compile = nativeCompileOptions(destination);
	await compilePtyShim(path.join(path.dirname(destination), PTY_SHIM_LIBRARY));
	const result = await Bun.build({
		entrypoints: [path.join(project, 'source/standalone.ts')],
		target: 'bun',
		format: 'esm',
		compile,
		minify: {syntax: true, whitespace: true, identifiers: false},
		define: {
			PAPPARDELLE_COMPILED: 'true',
			'process.env.NODE_ENV': JSON.stringify('production'),
			...(platform === 'linux'
				? {'process.env.OPENTUI_LIBC': JSON.stringify('glibc')}
				: {}),
		},
	});
	if (!result.success)
		throw new AggregateError(result.logs, 'Native build failed');
}

/**
 * Throws unless `revision` is the Bun commit package.json pins: only that
 * canary compiles ahead of time the way the executable is built, and another
 * Bun would ignore `aot` and build one that runs differently.
 */
export function nativeCompileOptions(
	outfile: string,
	revision = Bun.revision,
): Bun.CompileBuildOptions {
	const {platform} = process;
	if (platform !== 'linux' && platform !== 'darwin')
		throw new Error(`Unsupported platform: ${platform}`);
	const pinned = packageJson.engines.bun;
	if (!revision.startsWith(pinned.slice(pinned.indexOf('+') + 1)))
		throw new Error(
			`Pappardelle builds with Bun ${pinned}, a canary; this Bun is ${Bun.version} (${revision.slice(0, 9)}). ./install.sh downloads the canary to ~/.pappardelle/bun, and \`mise install\` installs it for this checkout.`,
		);
	// No explicit target: ahead-of-time output only runs on the Bun build that
	// produced it, and it cannot be cross-compiled.
	return {
		outfile,
		aot: true,
		autoloadDotenv: false,
		autoloadBunfig: false,
		autoloadTsconfig: false,
		autoloadPackageJson: false,
	};
}

async function compilePtyShim(outfile: string) {
	const outcome = await runProcess('cc', [
		'-shared',
		'-fPIC',
		'-O2',
		'-o',
		outfile,
		ptyShimSource,
		...ptyShimLinkLibraries.map(library => `-l${library}`),
	]);
	if (!succeeded(outcome))
		throw new Error(
			`Could not compile source/pty-shim.c: cc ${processFailure(outcome)}. Building Pappardelle needs a C compiler, cc (build-essential on Debian and Ubuntu, the Xcode Command Line Tools on macOS).`,
		);
}
