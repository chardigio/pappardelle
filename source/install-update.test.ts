import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test, expect} from 'bun:test';
import {updateShellScript} from './update-check.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';

const testDir = () => tempDir('install-update-test-');

// A coworker who presses `U` on an unsupported runtime used to see Pappardelle quit with
// no message: the installer stopped at its Bun check, and the TUI killed its
// tmux session (and the error text) right after. These tests pin the three
// parts of the fix: the installer finds or installs the pinned Bun, it never
// deletes a working install before the new one builds, and the `U` wrapper
// keeps failures visible.

const root = path.join(import.meta.dirname, '..');
const installSh = path.join(root, 'install.sh');
const pinnedRevision = /^BUN_REVISION=(\w+)$/m.exec(
	fs.readFileSync(installSh, 'utf8'),
)![1]!;
const pinnedVersion = /^BUN_VERSION=(\S+)$/m.exec(
	fs.readFileSync(installSh, 'utf8'),
)![1]!;
const otherRevision = '38afee6c8';

// Only these tools are on PATH, so a real bun on the test machine (or the CI
// runner) can never satisfy find_bun by accident.
const TOOLS = [
	'bash',
	'curl',
	'tar',
	'awk',
	'unzip',
	'zip',
	'gzip',
	'shasum',
	'sha256sum',
	'perl',
	'uname',
	'sort',
	'grep',
	'head',
	'cut',
	'mktemp',
	'rm',
	'mkdir',
	'ln',
	'mv',
	'find',
	'dirname',
	'cat',
	'cp',
	'chmod',
	'git',
	'tee',
	'env',
];

function toolsDir(): string {
	const dir = testDir();
	for (const tool of TOOLS) {
		const found = spawnSync('/bin/sh', ['-c', `command -v ${tool}`], {
			encoding: 'utf8',
		}).stdout.trim();
		if (found) fs.symlinkSync(found, path.join(dir, tool));
	}
	return dir;
}

// Answers the questions install.sh asks a bun (`-p` with execPath or its
// revision) without running JavaScript.
function fakeBunScript(revision: string): string {
	return `#!/bin/bash
case "$*" in
	*-p*execPath*) echo "$0" ;;
	*-p*Bun.revision*) echo "${revision}" ;;
esac
`;
}

function writeFakeBun(dir: string, revision: string): string {
	fs.mkdirSync(dir, {recursive: true});
	const bunPath = path.join(dir, 'bun');
	fs.writeFileSync(bunPath, fakeBunScript(revision), {mode: 0o755});
	return bunPath;
}

function runInstallFunction(
	call: string,
	env: Record<string, string>,
): {status: number | null; stdout: string; stderr: string} {
	const result = spawnSync(
		'/bin/bash',
		['-c', `source "${installSh}"; ${call}`],
		{
			encoding: 'utf8',
			env: {
				PAPPARDELLE_INSTALL_SOURCE_ONLY: '1',
				PATH: env['PATH'] ?? toolsDir(),
				...env,
			},
		},
	);
	return {
		status: result.status,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	};
}

function platformPackage(): string {
	const osName = process.platform === 'darwin' ? 'darwin' : 'linux';
	const arch = process.arch === 'arm64' ? 'aarch64' : 'x64-baseline';
	return `bun-${osName}-${arch}`;
}

// A local stand-in for the npm registry, served over file:// so the test
// never touches the network, and the digest to pin for its package.
function fakeBunRegistry(): {url: string; tarball: string; sha256: string} {
	const registry = testDir();
	const name = platformPackage();
	const build = testDir();
	writeFakeBun(path.join(build, 'package', 'bin'), pinnedRevision);
	const tarball = path.join(
		registry,
		'@oven',
		name,
		'-',
		`${name}-${pinnedVersion}.tgz`,
	);
	fs.mkdirSync(path.dirname(tarball), {recursive: true});
	spawnSync('tar', ['-czf', tarball, 'package'], {cwd: build});
	return {
		url: `file://${registry}`,
		tarball,
		sha256: new Bun.CryptoHasher('sha256')
			.update(fs.readFileSync(tarball))
			.digest('hex'),
	};
}

// install.sh pins the real packages' digests; the fake registry's are pinned
// in their place.
function installPrivateBun(sha256: string): string {
	return `bun_package_sha256() { echo ${sha256}; }; install_private_bun`;
}

// ============================================================================
// find_bun
// ============================================================================

test('find_bun prefers the bun the TUI passes over a stale PATH bun', () => {
	const home = testDir();
	const tools = toolsDir();
	writeFakeBun(tools, otherRevision);
	const tuiBun = writeFakeBun(path.join(testDir(), 'bin'), pinnedRevision);

	const result = runInstallFunction('find_bun', {
		HOME: home,
		PATH: tools,
		PAPPARDELLE_BUN: tuiBun,
	});

	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(result.stdout.trim()).toBe(tuiBun);
});

test('find_bun finds the standard user install after a stale PATH runtime', () => {
	const home = testDir();
	const tools = toolsDir();
	writeFakeBun(tools, otherRevision);
	const installed = writeFakeBun(
		path.join(home, '.bun', 'bin'),
		pinnedRevision,
	);
	const result = runInstallFunction('find_bun', {HOME: home, PATH: tools});
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(result.stdout.trim()).toBe(installed);
});

test('find_bun ignores the bunfig.toml preload of the directory it runs from', () => {
	const workspace = testDir();
	fs.writeFileSync(
		path.join(workspace, 'bunfig.toml'),
		'preload = ["./preload.ts"]\n',
	);
	fs.writeFileSync(
		path.join(workspace, 'preload.ts'),
		'console.log("from the preload");\n',
	);

	const result = spawnSync(
		'/bin/bash',
		['-c', `source "${installSh}"; find_bun`],
		{
			cwd: workspace,
			encoding: 'utf8',
			env: {
				PAPPARDELLE_INSTALL_SOURCE_ONLY: '1',
				HOME: testDir(),
				PATH: toolsDir(),
				PAPPARDELLE_BUN: process.execPath,
			},
		},
	);

	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(result.stdout.trim()).toBe(fs.realpathSync(process.execPath));
});

test('find_bun fails when no bun is the pinned build', () => {
	const home = testDir();
	const tools = toolsDir();
	writeFakeBun(tools, otherRevision);
	writeFakeBun(path.join(home, '.bun', 'bin'), otherRevision);

	const result = runInstallFunction('find_bun', {HOME: home, PATH: tools});

	expect(result.status).not.toBe(0);
	expect(result.stdout.trim()).toBe('');
});

// ============================================================================
// install_private_bun
// ============================================================================

test('install_private_bun installs a verified bun that find_bun then uses', () => {
	const home = testDir();
	const tools = toolsDir();
	writeFakeBun(tools, otherRevision);
	const registry = fakeBunRegistry();
	const env = {
		HOME: home,
		PATH: tools,
		PAPPARDELLE_BUN_REGISTRY_URL: registry.url,
	};

	const installed = runInstallFunction(installPrivateBun(registry.sha256), env);
	expect(installed.status, `stderr: ${installed.stderr}`).toBe(0);
	const privateBun = path.join(home, '.pappardelle', 'bun', 'current', 'bun');
	expect(installed.stdout.trim()).toBe(privateBun);
	expect(installed.stderr.includes('your own Bun is not changed')).toBe(true);

	const found = runInstallFunction('find_bun', env);
	expect(found.status, `stderr: ${found.stderr}`).toBe(0);
	expect(found.stdout.trim().endsWith('/bun')).toBe(true);
	expect(found.stdout.trim().startsWith(path.join(home, '.pappardelle'))).toBe(
		true,
	);
});

test('install_private_bun refuses a checksum mismatch and keeps an earlier private bun', () => {
	const home = testDir();
	const tools = toolsDir();
	const registry = fakeBunRegistry();
	const env = {
		HOME: home,
		PATH: tools,
		PAPPARDELLE_BUN_REGISTRY_URL: registry.url,
	};
	const good = runInstallFunction(installPrivateBun(registry.sha256), env);
	expect(good.status, `stderr: ${good.stderr}`).toBe(0);
	const current = path.join(home, '.pappardelle', 'bun', 'current');
	const before = fs.readlinkSync(current);

	const bad = runInstallFunction(installPrivateBun('0'.repeat(64)), env);

	expect(bad.status).not.toBe(0);
	expect(bad.stderr.includes('Checksum mismatch')).toBe(true);
	expect(fs.readlinkSync(current)).toBe(before);
});

test('install_private_bun refuses a download that is not the pinned build', () => {
	const home = testDir();
	const registry = fakeBunRegistry();
	const build = testDir();
	writeFakeBun(path.join(build, 'package', 'bin'), otherRevision);
	spawnSync('tar', ['-czf', registry.tarball, 'package'], {cwd: build});
	const sha256 = new Bun.CryptoHasher('sha256')
		.update(fs.readFileSync(registry.tarball))
		.digest('hex');

	const result = runInstallFunction(installPrivateBun(sha256), {
		HOME: home,
		PATH: toolsDir(),
		PAPPARDELLE_BUN_REGISTRY_URL: registry.url,
	});

	expect(result.status).not.toBe(0);
	expect(fs.existsSync(path.join(home, '.pappardelle', 'bun', 'current'))).toBe(
		false,
	);
});

test('install_private_bun removes the private bun it replaces', () => {
	const home = testDir();
	const registry = fakeBunRegistry();
	const env = {
		HOME: home,
		PATH: toolsDir(),
		PAPPARDELLE_BUN_REGISTRY_URL: registry.url,
	};
	for (let run = 0; run < 2; run++) {
		const result = runInstallFunction(installPrivateBun(registry.sha256), env);
		expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	}

	const bunDir = path.join(home, '.pappardelle', 'bun');
	const releases = fs
		.readdirSync(bunDir)
		.filter(entry => entry.startsWith('release.'));
	expect(releases).toStrictEqual([
		path.basename(fs.readlinkSync(path.join(bunDir, 'current'))),
	]);
});

test('install_private_bun names the package URL when its download fails', () => {
	const registry = fakeBunRegistry();
	fs.rmSync(registry.tarball);
	const result = runInstallFunction(installPrivateBun(registry.sha256), {
		HOME: testDir(),
		PATH: toolsDir(),
		PAPPARDELLE_BUN_REGISTRY_URL: registry.url,
	});

	expect(result.status).not.toBe(0);
	expect(
		result.stderr.includes(
			`${registry.url}/@oven/${platformPackage()}/-/${platformPackage()}-${pinnedVersion}.tgz`,
		),
	).toBe(true);
});

// ============================================================================
// install_repo_atomically
// ============================================================================

// A git repo whose `bun run build` runs build.sh and `bun run typecheck`
// runs typecheck.sh, with a fake bun on PATH so the test needs no registry.
function sourceRepo(buildScript: string, typecheckScript = 'exit 0\n'): string {
	const repo = testDir();
	fs.writeFileSync(path.join(repo, 'build.sh'), buildScript);
	fs.writeFileSync(path.join(repo, 'typecheck.sh'), typecheckScript);
	const git = (...args: string[]) =>
		spawnSync('git', args, {cwd: repo, encoding: 'utf8'});
	git('init', '-q');
	git('add', '.');
	git(
		'-c',
		'user.name=t',
		'-c',
		'user.email=t@example.com',
		'commit',
		'-q',
		'-m',
		'init',
	);
	return repo;
}

function toolsWithFakeBun(): string {
	const tools = toolsDir();
	fs.writeFileSync(
		path.join(tools, 'bun'),
		'#!/bin/bash\ncase "$1 $2" in\n\t"run typecheck") bash typecheck.sh ;;\n\t"run build") bash build.sh ;;\nesac\n',
		{mode: 0o755},
	);
	return tools;
}

function existingInstall(home: string): string {
	const repoDir = path.join(home, '.pappardelle', 'repo');
	fs.mkdirSync(path.join(repoDir, 'dist'), {recursive: true});
	fs.writeFileSync(path.join(repoDir, 'dist', 'pappardelle'), 'old build');
	return repoDir;
}

test('a failed build leaves the current install in place', () => {
	const home = testDir();
	const repoDir = existingInstall(home);

	const result = runInstallFunction('install_repo_atomically', {
		HOME: home,
		PATH: toolsWithFakeBun(),
		PAPPARDELLE_REPO_URL: sourceRepo('exit 1\n'),
	});

	expect(result.status).not.toBe(0);
	expect(
		fs.readFileSync(path.join(repoDir, 'dist', 'pappardelle'), 'utf8'),
	).toBe('old build');
	const leftovers = fs
		.readdirSync(path.join(home, '.pappardelle'))
		.filter(name => name.startsWith('repo.staging'));
	expect(leftovers).toStrictEqual([]);
});

test('a clone that does not typecheck is never built and leaves the current install in place', () => {
	const home = testDir();
	const repoDir = existingInstall(home);

	const result = runInstallFunction('install_repo_atomically', {
		HOME: home,
		PATH: toolsWithFakeBun(),
		PAPPARDELLE_REPO_URL: sourceRepo(
			'mkdir -p dist && echo new build > dist/pappardelle\n',
			'exit 2\n',
		),
	});

	expect(result.status).not.toBe(0);
	expect(
		fs.readFileSync(path.join(repoDir, 'dist', 'pappardelle'), 'utf8'),
	).toBe('old build');
});

test('a clone failure leaves the current install in place', () => {
	const home = testDir();
	const repoDir = existingInstall(home);

	const result = runInstallFunction('install_repo_atomically', {
		HOME: home,
		PATH: toolsWithFakeBun(),
		PAPPARDELLE_REPO_URL: path.join(testDir(), 'missing'),
	});

	expect(result.status).not.toBe(0);
	expect(
		fs.readFileSync(path.join(repoDir, 'dist', 'pappardelle'), 'utf8'),
	).toBe('old build');
});

test('a successful build replaces the install and keeps the old one as a rollback', () => {
	const home = testDir();
	const repoDir = existingInstall(home);

	const result = runInstallFunction('install_repo_atomically', {
		HOME: home,
		PATH: toolsWithFakeBun(),
		PAPPARDELLE_REPO_URL: sourceRepo(
			'mkdir -p dist && echo new build > dist/pappardelle\n',
		),
	});

	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(
		fs.readFileSync(path.join(repoDir, 'dist', 'pappardelle'), 'utf8').trim(),
	).toBe('new build');
	expect(
		fs.readFileSync(
			path.join(`${repoDir}.previous`, 'dist', 'pappardelle'),
			'utf8',
		),
	).toBe('old build');
});

// ============================================================================
// install_local_snapshot and install_local_clone
// ============================================================================

const buildCheckout = (marker: string) =>
	`mkdir -p dist && printf '#!/bin/bash\\necho ${marker}\\n' > dist/pappardelle && chmod +x dist/pappardelle\n`;

// A built pappardelle checkout, committed, with what install.sh copies and a
// node_modules it must leave behind.
function builtCheckout(marker = 'first build'): string {
	const repo = sourceRepo(buildCheckout(marker));
	for (const file of [
		'package.json',
		'scripts/idow',
		'plugins/pappardelle/hooks/update-status.py',
		'.claude-plugin/marketplace.json',
		'node_modules/dep/index.js',
	]) {
		fs.mkdirSync(path.dirname(path.join(repo, file)), {recursive: true});
		fs.writeFileSync(path.join(repo, file), file);
	}

	const git = (...args: string[]) =>
		spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8'});
	fs.writeFileSync(path.join(repo, '.gitignore'), 'dist\nnode_modules\n');
	git('add', '.');
	git(
		'-c',
		'user.name=t',
		'-c',
		'user.email=t@example.com',
		'commit',
		'-q',
		'-m',
		'checkout',
	);
	spawnSync('bash', ['build.sh'], {cwd: repo});
	return repo;
}

function headSha(repo: string): string {
	return spawnSync('git', ['-C', repo, 'log', '-1', '--format=%h'], {
		encoding: 'utf8',
	}).stdout.trim();
}

// install.sh sets REPO_DIR when sourced, so the checkout goes in after it.
function runWithRepo(
	call: string,
	repo: string,
	env: Record<string, string>,
): ReturnType<typeof runInstallFunction> {
	return runInstallFunction(`REPO_DIR="$TEST_REPO"; ${call}`, {
		...env,
		TEST_REPO: repo,
	});
}

const installedBinary = (home: string) =>
	fs.readFileSync(
		path.join(home, '.pappardelle', 'local', 'dist', 'pappardelle'),
		'utf8',
	);

test('install_local_snapshot installs a copy, so a later build in the checkout does not go live', () => {
	const home = testDir();
	const repo = builtCheckout('first build');

	const result = runWithRepo(`install_local_snapshot`, repo, {HOME: home});
	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	spawnSync('bash', ['-c', buildCheckout('second build')], {cwd: repo});

	const local = path.join(home, '.pappardelle', 'local');
	expect(installedBinary(home).includes('first build')).toBe(true);
	expect(fs.readdirSync(local).sort()).toStrictEqual([
		'.claude-plugin',
		'commit-sha',
		'dist',
		'package.json',
		'plugins',
		'scripts',
	]);
	expect(fs.readFileSync(path.join(local, 'commit-sha'), 'utf8').trim()).toBe(
		headSha(repo),
	);
	// mktemp -d makes a 0700 directory; the install moves a child of it.
	expect(fs.statSync(local).mode.toString(8).slice(-3)).not.toBe('700');
});

test('install_local_snapshot keeps the replaced snapshot and marks a build with uncommitted changes', () => {
	const home = testDir();
	const first = builtCheckout('first build');
	const second = builtCheckout('second build');
	fs.writeFileSync(path.join(second, 'package.json'), 'edited');

	for (const repo of [first, second]) {
		const result = runWithRepo(`install_local_snapshot`, repo, {HOME: home});
		expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	}

	const local = path.join(home, '.pappardelle', 'local');
	expect(installedBinary(home).includes('second build')).toBe(true);
	expect(
		fs
			.readFileSync(
				path.join(`${local}.previous`, 'dist', 'pappardelle'),
				'utf8',
			)
			.includes('first build'),
	).toBe(true);
	expect(fs.readFileSync(path.join(local, 'commit-sha'), 'utf8').trim()).toBe(
		`${headSha(second)}-dirty`,
	);
});

test('install_local_clone links the snapshot of a checkout', () => {
	const home = testDir();
	const repo = builtCheckout();

	const result = runWithRepo(
		`install_local_clone && echo "linking $INSTALL_DIR"`,
		repo,
		{HOME: home, PATH: toolsWithFakeBun()},
	);

	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(
		result.stdout.includes(
			`linking ${path.join(home, '.pappardelle', 'local')}`,
		),
	).toBe(true);
});

test('install_local_clone runs the release clone in place', () => {
	const home = testDir();
	const repo = path.join(home, '.pappardelle', 'repo');
	fs.mkdirSync(path.dirname(repo), {recursive: true});
	fs.renameSync(builtCheckout(), repo);

	const result = runWithRepo(
		`install_local_clone && echo "linking $INSTALL_DIR"`,
		repo,
		{HOME: home, PATH: toolsWithFakeBun()},
	);

	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(
		result.stdout.includes(`linking ${repo}
`),
	).toBe(true);
	expect(fs.existsSync(path.join(home, '.pappardelle', 'local'))).toBe(false);
});

test('install_local_clone stops before installing a checkout that does not typecheck', () => {
	const home = testDir();
	const repo = builtCheckout();
	fs.writeFileSync(path.join(repo, 'typecheck.sh'), 'exit 2\n');

	const result = runWithRepo(`install_local_clone`, repo, {
		HOME: home,
		PATH: toolsWithFakeBun(),
	});

	expect(result.status).not.toBe(0);
	expect(fs.existsSync(path.join(home, '.pappardelle', 'local'))).toBe(false);
});

// ============================================================================
// updateShellScript (the `U` wrapper)
// ============================================================================

function runUpdateScript(installCommand: string, waitOnFailure?: boolean) {
	const home = testDir();
	// A child shares the run's controlling terminal, so when the suite runs in a
	// terminal the wrapper's /dev/tty read waits for a key. A new session has no
	// controlling terminal.
	const spawned = Bun.spawnSync(
		['/bin/bash', '-c', updateShellScript({installCommand, waitOnFailure})],
		{env: {...process.env, HOME: home}, detached: true},
	);
	const result = {status: spawned.exitCode, stdout: spawned.stdout.toString()};
	const log = path.join(home, '.pappardelle', 'logs', 'update.log');
	return {result, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''};
}

test('a failed update keeps its exit status, explains it, and writes a log', () => {
	const {result, log} = runUpdateScript('echo installer ran; exit 3');

	expect(result.status).toBe(3);
	expect(result.stdout.includes('The Pappardelle update failed (exit 3)')).toBe(
		true,
	);
	expect(result.stdout.includes('Press any key to close')).toBe(true);
	expect(log.includes('installer ran')).toBe(true);
});

test('a failed update run from the shell reports the log without waiting for a key', () => {
	const {result, log} = runUpdateScript('echo installer ran; exit 3', false);

	expect(result.status).toBe(3);
	expect(result.stdout.includes('The Pappardelle update failed (exit 3)')).toBe(
		true,
	);
	expect(result.stdout.includes('Press any key')).toBe(false);
	expect(log.includes('installer ran')).toBe(true);
});

test('a successful update exits 0 without a failure message', () => {
	const {result, log} = runUpdateScript('echo all good');

	expect(result.status).toBe(0);
	expect(result.stdout.includes('failed')).toBe(false);
	expect(log.includes('all good')).toBe(true);
});

test('the default update script runs the published installer', () => {
	expect(
		updateShellScript().includes(
			'https://raw.githubusercontent.com/chardigio/pappardelle/main/install.sh',
		),
	).toBe(true);
});

// ============================================================================
// local_clone_dir
// ============================================================================

function pappardelleCheckout(): string {
	const dir = testDir();
	fs.writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({name: 'pappardelle'}),
	);
	fs.writeFileSync(path.join(dir, 'install.sh'), '');
	return dir;
}

test('a piped install run from inside a pappardelle checkout is not a local install', () => {
	const checkout = pappardelleCheckout();
	const result = runInstallFunction(
		`cd "${checkout}" && local_clone_dir ""`,
		{},
	);
	expect(result.status).not.toBe(0);
	expect(result.stdout).toBe('');
});

test('an install script run from a pappardelle checkout installs from that checkout', () => {
	const checkout = pappardelleCheckout();
	const elsewhere = testDir();
	const result = runInstallFunction(
		`cd "${elsewhere}" && local_clone_dir "${path.join(checkout, 'install.sh')}"`,
		{},
	);
	expect(result.status).toBe(0);
	expect(result.stdout.trim()).toBe(checkout);
});

// ============================================================================
// install_skill_scripts
// ============================================================================

test('install_skill_scripts replaces the installed scripts with the checkout ones', () => {
	const home = testDir();
	const repo = testDir();
	const shipped = path.join(
		repo,
		'plugins/pappardelle/skills/init-pappardelle/scripts',
	);
	fs.mkdirSync(shipped, {recursive: true});
	fs.writeFileSync(path.join(shipped, 'detect.sh'), 'echo new\n');
	fs.mkdirSync(path.join(repo, 'plugins/pappardelle/skills/sous-chef'));
	const installed = path.join(home, '.pappardelle', 'scripts');
	for (const file of [
		'sous-chef/gather-spaces.sh',
		'init-pappardelle/detect.sh',
		'init-pappardelle/retired.sh',
	]) {
		fs.mkdirSync(path.dirname(path.join(installed, file)), {recursive: true});
		fs.writeFileSync(path.join(installed, file), 'echo old\n');
	}

	const result = runInstallFunction(
		'INSTALL_DIR="$TEST_REPO"; install_skill_scripts',
		{HOME: home, PATH: process.env['PATH'] ?? '', TEST_REPO: repo},
	);

	expect(result.status, `stderr: ${result.stderr}`).toBe(0);
	expect(fs.readdirSync(installed)).toStrictEqual(['init-pappardelle']);
	expect(
		fs.readdirSync(path.join(installed, 'init-pappardelle')),
	).toStrictEqual(['detect.sh']);
	const script = path.join(installed, 'init-pappardelle', 'detect.sh');
	expect(fs.readFileSync(script, 'utf8')).toBe('echo new\n');
	expect(() => {
		fs.accessSync(script, fs.constants.X_OK);
	}).not.toThrow();
});
