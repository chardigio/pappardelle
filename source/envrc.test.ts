import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {loadRepoEnvrc, parseEnvrc} from './envrc.ts';
import {subscribeToErrors} from './logger.ts';
import type {CheckoutLookup} from './space-target.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';

function makeTmpRepo(envrc: string | null): string {
	const dir = tempDir('pappardelle-envrc-test-');
	if (envrc !== null) {
		fs.writeFileSync(path.join(dir, '.envrc'), envrc);
	}

	return dir;
}

// ============================================================================
// parseEnvrc — pure parsing
// ============================================================================

const HOME = '/home/me';

const homeEnv: NodeJS.ProcessEnv = {HOME};

function parse(content: string, env = homeEnv) {
	return Object.fromEntries(parseEnvrc(content, env));
}

test('parseEnvrc: reads each export line and skips the rest', () => {
	const input = `
# a comment
dotenv
use nodejs 22
source_up
export FOO=bar

    export BAZ=qux # trailing
export A=1 B="2 3"
LOCAL=no
	`;
	expect(parse(input)).toStrictEqual({
		FOO: 'bar',
		BAZ: 'qux',
		A: '1',
		B: '2 3',
	});
	expect(parse('')).toStrictEqual({});
});

const read = {
	bar: 'bar',
	'bar baz': 'bar',
	'': '',
	'"bar baz"': 'bar baz',
	"'bar baz'": 'bar baz',
	'bar#baz': 'bar#baz',
	'"bar # not a comment"': 'bar # not a comment',
	'"/a # b/c.db" # moved': '/a # b/c.db',
	'bar=baz==': 'bar=baz==',
	"'pa$$word'": 'pa$$word',
	price$: 'price$',
	'"price$"': 'price$',
	'"$HOME/state.db"': '/home/me/state.db',
	'${HOME}/state.db': '/home/me/state.db',
	'~/state.db': '/home/me/state.db',
	'~': '/home/me',
	'/a:~/b': '/a:/home/me/b',
	'"~/state.db"': '~/state.db',
	'a~b': 'a~b',
	"'$HOME'/state.db": '$HOME/state.db',
	'"$HOME"/"my state.db"': '/home/me/my state.db',
	'my\\ state.db': 'my state.db',
	'"\\$HOME \\"x\\" \\n"': '$HOME "x" \\n',
} as const;

for (const [value, expected] of Object.entries(read)) {
	test(`parseEnvrc: export FOO=${value} is read as bash reads it`, () => {
		expect(parse(`export FOO=${value}`)['FOO']).toBe(expected);
		expect(
			execFileSync(
				'bash',
				['--norc', '-c', `export FOO=${value}\nprintf %s "$FOO"`],
				{env: {HOME, PATH: process.env['PATH']}, encoding: 'utf8'},
			),
		).toBe(expected);
	});
}

test('parseEnvrc: gives null for a value that takes a shell to read', () => {
	for (const value of [
		'$(op read op://dev/linear)',
		'"$(pwd)/state.db"',
		'`pwd`/state.db',
		'${XDG_STATE_HOME:-/tmp}/state.db',
		'$((1 + 1))',
		'"pid-$$"',
		"$'a\\tb'",
		'~other/state.db',
		'$not_exported/state.db',
		'"on two',
		'a;',
	]) {
		expect(parse(`export FOO=${value}`)).toStrictEqual({FOO: null});
	}
});

test('parseEnvrc: gives null for a Pappardelle setting only a shell can tell is set', () => {
	const input = `
# PAPPARDELLE_BACKEND=rex
export A=1 # PAPPARDELLE_BACKEND=rex
export PAPPARDELLE_TMUX_SOCKET=a
[[ -d /tmp ]] && export PAPPARDELLE_TMUX_SOCKET=b
export TOKEN=$(cmd) PAPPARDELLE_STATUS_SOCKET=/x.sock
if [[ $OSTYPE == darwin* ]]; then
  export PAPPARDELLE_REPO=mac
  export IN_BLOCK=yes
  cat x | while read -r l; do echo "$l"; done
elif false; then
  export PAPPARDELLE_REPO=other
fi
if true; then export PAPPARDELLE_SPACE=one-line; fi
export PAPPARDELLE_BUN=/bun
`;
	expect(parse(input)).toStrictEqual({
		A: '1',
		PAPPARDELLE_TMUX_SOCKET: null,
		TOKEN: null,
		PAPPARDELLE_STATUS_SOCKET: null,
		PAPPARDELLE_REPO: null,
		IN_BLOCK: 'yes',
		PAPPARDELLE_SPACE: null,
		PAPPARDELLE_BUN: '/bun',
	});
});

test('parseEnvrc: a Pappardelle setting is read whatever else the file mentions or defines', () => {
	const input = `
export PAPPARDELLE_STATE_DB=/data/x.db PAPPARDELLE_BACKEND=rex # PAPPARDELLE_BACKEND=tmux
echo "for a scratch run: PAPPARDELLE_STATE_DB=/tmp/x.db pappardelle"
alias pt='PAPPARDELLE_BACKEND=tmux pappardelle'
use nix # export PAPPARDELLE_BACKEND=tmux
# load {
load() {
  source ./x.env; }
cat <<'EOF'
for help, ask in chat
EOF
case "$HOST" in
  mac) echo mac ;;
esac
export PAPPARDELLE_TMUX_SOCKET=x
`;
	expect(parse(input)).toStrictEqual({
		PAPPARDELLE_STATE_DB: '/data/x.db',
		PAPPARDELLE_BACKEND: 'rex',
		PAPPARDELLE_TMUX_SOCKET: 'x',
	});
});

test('parseEnvrc: a value may use the lines above it, and what is already set wins', () => {
	const input =
		'export DIR=/file\nexport DB="$DIR/x.db"\nexport DB="$DB.bak"\n';
	expect(parse(input)['DB']).toBe('/file/x.db.bak');
	expect(parse(input, {DIR: '/env'})['DB']).toBe('/env/x.db.bak');
});

// ============================================================================
// loadRepoEnvrc — files + env integration
// ============================================================================

function checkout(repoRoot: string, mainRoot = repoRoot): CheckoutLookup {
	return {
		kind: 'checkout',
		checkout: {repoName: path.basename(mainRoot), repoRoot, mainRoot},
	};
}

test('loadRepoEnvrc: existing env vars take precedence over .envrc', async () => {
	// Real failure mode: someone exported a key in their shell to override
	// homebase's default — pappardelle should respect that explicit value,
	// not silently overwrite it from disk.
	const repo = makeTmpRepo('export PRESET=from-file\nexport OTHER=from-file');
	const env: NodeJS.ProcessEnv = {PRESET: 'from-shell'};
	await loadRepoEnvrc(checkout(repo), env);
	expect(env).toStrictEqual({PRESET: 'from-shell', OTHER: 'from-file'});
});

test('loadRepoEnvrc: no-op when .envrc is absent', async () => {
	const env: NodeJS.ProcessEnv = {EXISTING: 'still here'};
	await loadRepoEnvrc(checkout(makeTmpRepo(null)), env);
	expect(env).toStrictEqual({EXISTING: 'still here'});
});

test("loadRepoEnvrc: a worktree's .envrc wins, and the main checkout's fills the rest", async () => {
	const repoRoot = makeTmpRepo('export BOTH=worktree\nexport UNREAD=$(cmd)');
	const mainRoot = makeTmpRepo(
		'export BOTH=main\nexport UNREAD=main\nexport MAIN_ONLY=main\nexport DB="$PWD/$BOTH.db"',
	);
	const env: NodeJS.ProcessEnv = {PWD: '/elsewhere'};
	await loadRepoEnvrc(checkout(repoRoot, mainRoot), env);
	expect(env).toStrictEqual({
		PWD: '/elsewhere',
		BOTH: 'worktree',
		MAIN_ONLY: 'main',
		DB: path.join(mainRoot, 'worktree.db'),
	});
});

test("loadRepoEnvrc: a command run in another repo from inside a space doesn't get the space's .envrc", async () => {
	const repoRoot = makeTmpRepo('export OWN=yes');
	const mainRoot = makeTmpRepo('export LINCTL_API_KEY=other-repo');
	const env: NodeJS.ProcessEnv = {};
	await loadRepoEnvrc(
		{
			kind: 'checkout',
			checkout: {repoName: path.basename(repoRoot), repoRoot, mainRoot},
		},
		env,
	);
	expect(env).toStrictEqual({OWN: 'yes'});
});

test('loadRepoEnvrc: reports a value only a shell can read, unless the environment has it', async () => {
	const repo = makeTmpRepo(
		'export UNREAD_KEY=$(op read x)\nexport SET_KEY=$(op read y)\n',
	);
	const env: NodeJS.ProcessEnv = {SET_KEY: 'from-direnv'};
	let listed: string[] = [];
	const unsubscribe = subscribeToErrors(entries => {
		listed = entries.map(({level, message}) => `${level} ${message}`);
	});
	await loadRepoEnvrc(checkout(repo), env);
	unsubscribe();
	expect(env).toStrictEqual({SET_KEY: 'from-direnv'});
	const about = listed.filter(line => line.includes(repo));
	expect(about).toHaveLength(1);
	expect(about[0]).toStartWith(
		`notice ${path.join(repo, '.envrc')}: ignored UNREAD_KEY`,
	);
});
