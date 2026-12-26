import {bunForChildren} from './runtime.ts';
import {homedir} from 'node:os';
import path from 'node:path';
import {isRecord} from './is-record.ts';
import {readJsonFile} from './json-file.ts';
import {createLogger} from './logger.ts';
import {exitCode, runProcess, runProcessSync, succeeded} from './subprocess.ts';

const log = createLogger('update-check');

const RELEASES_API_URL =
	'https://api.github.com/repos/chardigio/pappardelle/releases/latest';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const HTTP_TIMEOUT_MS = 3000;

export type Semver = {major: number; minor: number; patch: number};

export type CacheEntry = {
	checkedAt: number;
	latestVersion: string;
};

export type UpdateInfo = {
	installedVersion: string;
	latestVersion: string;
};

// ============================================================================
// Pure version helpers
// ============================================================================

export function parseSemver(version: string): Semver | null {
	if (!version) return null;
	const stripped = version.replace(/^[vV]/, '');
	const match = stripped.match(/^(\d+)\.(\d+)\.(\d+)$/);
	if (!match) return null;
	return {
		major: Number.parseInt(match[1]!, 10),
		minor: Number.parseInt(match[2]!, 10),
		patch: Number.parseInt(match[3]!, 10),
	};
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return 0;
	if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
	if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
	if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
	return 0;
}

// ============================================================================
// package.json + cache IO
// ============================================================================

export async function readInstalledVersion(
	pkgJsonPath: string,
): Promise<string | null> {
	const parsed = await readJsonFile(pkgJsonPath);
	const version = isRecord(parsed) ? parsed['version'] : undefined;
	return typeof version === 'string' && version.length > 0 ? version : null;
}

// The installed version is whatever semver tag is reachable from HEAD in the
// cloned pappardelle repo. Releases live on chardigio/pappardelle as
// `vX.Y.Z` tags (package.json is not bumped on release — see release.yml).
// Returns null if not a git repo, git is missing, or HEAD has no reachable
// semver tag (e.g. a fresh install before the first release has landed).
export async function readInstalledVersionFromGit(
	projectDir: string,
): Promise<string | null> {
	return (
		(await gitOutput([
			'-C',
			projectDir,
			'describe',
			'--tags',
			'--abbrev=0',
			'--match',
			'v*.*.*',
		])) || null
	);
}

async function gitOutput(
	args: string[],
	cwd?: string,
): Promise<string | undefined> {
	const result = await runProcess('git', args, {cwd});
	return succeeded(result) ? result.stdout.trim() : undefined;
}

// Combined lookup used by the orchestrator: prefer the git tag (source of
// truth) and fall back to package.json so that pre-release installs still
// report something useful in the help overlay.
export async function resolveInstalledVersion(
	projectDir: string,
): Promise<string | null> {
	return (
		(await readInstalledVersionFromGit(projectDir)) ??
		readInstalledVersion(path.join(projectDir, 'package.json'))
	);
}

// A snapshot has no git history, so install.sh stamps the sha of the clone it
// copied into commit-sha.
export async function readCommitSha(
	projectDir: string,
): Promise<string | undefined> {
	try {
		const stamped = await Bun.file(path.join(projectDir, 'commit-sha')).text();
		return stamped.trim();
	} catch {}

	return (
		(await gitOutput(['log', '-1', '--format=%h', '--', '.'], projectDir)) ||
		undefined
	);
}

export type DisplayVersion = {
	// The semver tag to show (e.g. "v0.7.9"), or null when nothing is
	// resolvable and the help line should degrade to the sha-only form.
	version: string | null;
	// True when running outside a tagged release checkout — the version is the
	// latest *installed* release and the running code is ahead of it, so the
	// help line is rendered with a `-dev` marker.
	isDev: boolean;
};

// Resolve the version to display in the help (?) overlay.
//
// Release tags (vX.Y.Z) live only on the standalone chardigio/pappardelle repo,
// never in the stardust-labs monorepo. So:
//   1. A real release checkout (run from ~/.pappardelle/repo) carries the tag in
//      its own git tree → report it as the released version (isDev: false).
//   2. A dev/worktree build (run from the monorepo, where no release tag is
//      reachable) reports the latest release the user has installed at
//      `installedRoot`, flagged isDev: true → "ahead of <that release>". This
//      replaces the old package.json fallback, which always leaked the stale,
//      never-bumped 0.1.0 for such builds (STA-1494).
//   3. When neither is resolvable, returns {version: null} so the help line
//      degrades to the sha-only form.
//
// Note this deliberately does NOT fall back to package.json: release.yml never
// bumps it, so its version is always a lie for display purposes.
export async function resolveDisplayVersion(
	projectDir: string,
	installedRoot: string = path.join(homedir(), '.pappardelle', 'repo'),
): Promise<DisplayVersion> {
	const own = await readInstalledVersionFromGit(projectDir);
	if (own) return {version: own, isDev: false};

	const installed = await readInstalledVersionFromGit(installedRoot);
	if (installed) return {version: installed, isDev: true};

	return {version: null, isDev: false};
}

/** The last answer from the releases API, on this machine. */
export interface UpdateCheckDao {
	read(): CacheEntry | null;
	/** Never rejects: a cache that cannot be written costs one more lookup. */
	write(entry: CacheEntry): Promise<void>;
}

// ============================================================================
// LOCAL_MODE detection
// ============================================================================

// Pappardelle ships as a clone at ~/.pappardelle/repo/. When running from
// anywhere else (a checkout, or the snapshot install.sh makes of one at
// ~/.pappardelle/local/), we're in LOCAL_MODE and skip the update prompt: that
// build isn't a release, so comparing its version would always prompt.
export function isLocalMode(projectDir: string): boolean {
	const installedRoot = path.join(homedir(), '.pappardelle', 'repo');
	const normalizedProject = path.resolve(projectDir);
	return (
		normalizedProject !== installedRoot &&
		!normalizedProject.startsWith(installedRoot + path.sep)
	);
}

// ============================================================================
// Network
// ============================================================================

async function fetchLatestVersion(): Promise<string | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
	try {
		const res = await fetch(RELEASES_API_URL, {
			headers: {
				Accept: 'application/vnd.github+json',
				'User-Agent': 'pappardelle-update-check',
			},
			signal: controller.signal,
		});
		if (!res.ok) {
			log.warn(`GitHub Releases API returned ${res.status}`);
			return null;
		}
		const data = (await res.json()) as {tag_name?: unknown};
		if (typeof data.tag_name === 'string' && data.tag_name.length > 0) {
			return data.tag_name;
		}
		return null;
	} catch (err) {
		log.warn(
			`Update check network error: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

// ============================================================================
// Orchestration
// ============================================================================

export type CheckForUpdateOptions = {
	projectDir: string;
	cache: UpdateCheckDao;
	now?: number;
	// Injectable for tests. Defaults to `fetchLatestVersion`, which hits
	// api.github.com. Passing a stub here lets tests exercise the
	// stale-cache → fetch branch without going over the network.
	fetchLatest?: () => Promise<string | null>;
};

// Wrapper that never rejects. Use this from `cli.tsx` so render() is not
// blocked on the network and a flaky GitHub response can't crash startup.
export async function safeCheckForUpdate(
	opts: CheckForUpdateOptions,
): Promise<UpdateInfo | null> {
	try {
		return await checkForUpdate(opts);
	} catch (err) {
		log.warn(
			`Update check failed: ${err instanceof Error ? err.message : String(err)}`,
		);
		return null;
	}
}

export async function checkForUpdate(
	opts: CheckForUpdateOptions,
): Promise<UpdateInfo | null> {
	if (isLocalMode(opts.projectDir)) {
		log.info('Update check skipped: LOCAL_MODE');
		return null;
	}

	const installedVersion = await resolveInstalledVersion(opts.projectDir);
	if (!installedVersion) {
		log.warn('Update check skipped: could not read installed version');
		return null;
	}

	const now = opts.now ?? Date.now();

	const fetchLatest = opts.fetchLatest ?? fetchLatestVersion;

	let latestVersion: string | null = null;
	const cached = opts.cache.read();
	if (cached && now - cached.checkedAt < CACHE_TTL_MS) {
		latestVersion = cached.latestVersion;
	} else {
		latestVersion = await fetchLatest();
		if (latestVersion) {
			await opts.cache.write({checkedAt: now, latestVersion});
		}
	}

	if (!latestVersion) return null;
	if (compareSemver(installedVersion, latestVersion) >= 0) return null;

	return {installedVersion, latestVersion};
}

export function pappardelleInstallCommand(): string {
	return 'curl -fsSL https://raw.githubusercontent.com/chardigio/pappardelle/main/install.sh | bash';
}

/**
 * The script the `U` update and `pappardelle update` run. The TUI kills its own
 * tmux session as soon as the script returns, which takes the pane and any
 * error text with it, so a failed update used to look like Pappardelle quitting
 * for no reason. On failure this points at a log that outlives the pane and,
 * with `waitOnFailure`, keeps the pane open until a key press. `pipefail` keeps
 * the installer's exit status through `tee`. `read` takes one key because the
 * renderer leaves the tty in raw mode, where Enter never ends a line.
 */
export function updateShellScript({
	installCommand = pappardelleInstallCommand(),
	waitOnFailure = true,
}: {installCommand?: string; waitOnFailure?: boolean} = {}): string {
	const failureMessage =
		'The Pappardelle update failed (exit %s). The log is at %s.\\n' +
		(waitOnFailure ? 'Press any key to close.\\n' : '');
	return [
		'set -o pipefail',
		'log="$HOME/.pappardelle/logs/update.log"',
		'mkdir -p "$(dirname "$log")"',
		`{ ${installCommand}; } 2>&1 | tee "$log"`,
		'status=$?',
		'if [ "$status" -ne 0 ]; then',
		`  printf "\\n${failureMessage}" "$status" "$log"`,
		...(waitOnFailure ? ['  read -rsn1 _ </dev/tty 2>/dev/null'] : []),
		'fi',
		'exit "$status"',
	].join('\n');
}

// Runs the update script in the foreground and returns its exit status.
export function runUpdateScript(options: {waitOnFailure: boolean}): number {
	const result = runProcessSync('bash', ['-c', updateShellScript(options)], {
		stdin: 'inherit',
		output: 'inherit',
		env: {
			...process.env,
			PAPPARDELLE_BUN: bunForChildren(),
		},
	});
	return exitCode(result) ?? 1;
}

// Exported only for tests — ensures the test file sees the cache dir constant.
export const _INTERNAL = {
	RELEASES_API_URL,
	CACHE_TTL_MS,
	HTTP_TIMEOUT_MS,
};
