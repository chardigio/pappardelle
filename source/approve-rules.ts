// What the approval gate decides by, however a command was read: which
// programs are hard stops, which pushes and deletes need the chef, and which
// paths are inside a space.

import path from 'node:path';
import {bare} from './shell-quote.ts';

export type ApprovalVerdict =
	| {kind: 'approve'; reason?: string}
	| {kind: 'hold'; reason: string};

export type ApprovalPolicy = {
	/** The space's worktree. Null for the main checkout, which every space shares. */
	worktree: string | null;
	/** The main checkout, whose agent configuration is the user's. */
	mainRoot: string;
	/** Temp directories: anything strictly below one is inside the space. */
	roots: readonly string[];
	/**
	 * Path prefixes under a temp root that belong to the user, not a space:
	 * tmux's socket directories. Nothing at or under one is inside the space.
	 */
	reserved: readonly string[];
	/**
	 * Directories under a temp root whose subdirectories are each an agent's
	 * own, such as the parent of every agent's scratchpad.
	 */
	shared: readonly string[];
	/**
	 * The name of this space's own subdirectory of each shared directory:
	 * Claude names a scratchpad after the checkout it started in.
	 */
	scratchpad: string;
	/** origin's default branch, which pushes never reach without the chef. */
	defaultBranch: string | null;
	realpath: (target: string) => Promise<string>;
};

export const approve: ApprovalVerdict = {kind: 'approve'};
export const hold = (reason: string): ApprovalVerdict => ({
	kind: 'hold',
	reason,
});

// tmux takes any unique prefix of a command name: send-k, kill-ses.
export const KILL =
	/\b(?:kill-(?:se|p|w)[\w-]*|kill[pw]|respawn-?(?:pane|p|window|w)|unlink-?w[\w-]*)\b/;
export const TYPES_INTO =
	/^(?:send-?k[\w-]*|send|paste-?b[\w-]*|run(?:-shell)?|if(?:-shell)?)$/;
/** tmux commands that run a shell command, or a file of tmux commands. */
export const TMUX_RUNS =
	/^(?:run(?:-shell)?|if(?:-shell)?|display-?p\w*|popup|source(?:-file)?|pipe-?p\w*|confirm(?:-before)?)$/;
/** tmux itself, and QA's wrappers for one on a socket of its own. */
export const TMUX = new Set(['tmux', 'qtmux', 'qenv']);
export const QKILL =
	"qkill kills every tmux server its glob finds, which can be the user's through a link";
export const SHELL = /^(?:a|ba|da|k|mk|rba|z)?sh$/;
export const RUNS_INPUT =
	/^(?:(?:a|ba|da|k|mk|rba|z|fi)?sh|python[\d.]*|node|bun|deno|perl|ruby|php|osascript)$/;
/** A git directory given by the environment, so a push isn't the space's. */
export const GIT_ELSEWHERE = /\bGIT_(?:DIR|WORK_TREE)=/;
export const ASSIGNMENT = /^[A-Za-z_]\w*=/;

// Deploys, cloud and production access, and publishing: what an agent may
// never do without the chef, whatever the model check would say. Each entry
// is the program and, when only some of its subcommands reach out, those.
const HARD_STOPS: Array<{
	programs: readonly string[];
	subcommands?: RegExp;
	why: string;
}> = [
	{
		programs: [
			'dokku',
			'doctl',
			'aws',
			'aws-vault',
			'gcloud',
			'gsutil',
			'az',
			'kubectl',
			'helm',
			'heroku',
			'vercel',
		],
		why: 'deploys or reaches a cloud account',
	},
	{
		programs: ['eksctl', 'ansible-playbook'],
		why: 'changes real infrastructure',
	},
	{
		programs: ['terragrunt'],
		subcommands: /^(?:apply|destroy|import)(?:-all)?$/,
		why: 'changes real infrastructure',
	},
	{
		programs: ['terraform', 'tofu'],
		subcommands: /^(?:apply|destroy|import)$/,
		why: 'changes real infrastructure',
	},
	{
		programs: ['pulumi'],
		subcommands: /^(?:up|destroy)$/,
		why: 'changes real infrastructure',
	},
	{
		programs: ['wrangler'],
		subcommands: /^(?:deploy|publish|secret)$/,
		why: 'deploys',
	},
	{
		programs: ['fly', 'flyctl'],
		subcommands: /^(?:deploy|secrets)$/,
		why: 'deploys',
	},
	{programs: ['netlify'], subcommands: /^(?:deploy|env:set)$/, why: 'deploys'},
	{
		programs: [
			'npm',
			'pnpm',
			'yarn',
			'bun',
			'poetry',
			'uv',
			'flit',
			'hatch',
			'lerna',
			'changeset',
			'changesets',
			'vsce',
			'ovsx',
		],
		subcommands: /^publish$/,
		why: 'publishes a package',
	},
	{
		programs: ['cargo'],
		subcommands: /^(?:publish|release)$/,
		why: 'publishes a package',
	},
	{
		programs: ['mvn', 'mvnw'],
		subcommands: /^deploy(?::.*)?$/,
		why: 'publishes a package',
	},
	{
		// :app:publish and publishAllPublications, but not publishToMavenLocal.
		programs: ['gradle', 'gradlew'],
		subcommands: /^(?:[\w:-]*:)?publish(?!\w*ToMavenLocal)\w*$/,
		why: 'publishes a package',
	},
	{programs: ['dotnet'], subcommands: /^push$/, why: 'publishes a package'},
	{programs: ['gem'], subcommands: /^push$/, why: 'publishes a package'},
	{programs: ['twine'], subcommands: /^upload$/, why: 'publishes a package'},
	{
		programs: [
			'docker',
			'docker-compose',
			'podman',
			'podman-compose',
			'nerdctl',
			'buildah',
		],
		subcommands: /^(?:push|--push)$/,
		why: 'publishes an image',
	},
	{
		programs: ['crane', 'oras'],
		subcommands: /^(?:push|copy|cp)$/,
		why: 'publishes an image',
	},
	{programs: ['skopeo'], subcommands: /^copy$/, why: 'publishes an image'},
	{
		programs: ['sudo', 'sudoedit', 'doas', 'pkexec', 'su', 'run0'],
		why: 'runs as root',
	},
];

// Words that run the command after them, as far as a hard stop goes, and
// the options of each that take a value.
const RUNS_NEXT = new Map<string, readonly string[]>([
	['!', []],
	['{', []],
	['if', []],
	['then', []],
	['else', []],
	['elif', []],
	['do', []],
	['while', []],
	['until', []],
	['time', []],
	['nohup', []],
	['command', []],
	['builtin', []],
	['eval', []],
	['setsid', []],
	['busybox', []],
	['npx', ['-p', '--package']],
	['bunx', ['-p', '--package']],
	// env -S's value is the command itself, so it isn't skipped.
	['env', ['-u', '--unset', '-C', '--chdir']],
	['nice', ['-n', '--adjustment']],
	['exec', ['-a']],
	['ionice', ['-c', '-n', '-p', '--class', '--classdata']],
	['stdbuf', ['-i', '-o', '-e']],
	['timeout', ['-s', '-k', '--signal', '--kill-after']],
	['xargs', ['-I', '-n', '-P', '-d', '-E', '-L', '-s', '-a']],
	['watch', ['-n', '-d', '--interval']],
	['systemd-run', ['-p', '--property', '-u', '--unit', '-E', '--setenv']],
	['unshare', []],
	['parallel', ['-j', '--jobs']],
	['script', ['-O', '--output']],
]);
// Wrappers whose first word after the options is theirs, not the command:
// a priority, a CPU mask, a lock file, a coprocess name.
const TAKES_ONE = new Map<string, readonly string[]>([
	['chrt', ['-p']],
	['taskset', ['-p', '-c']],
	['flock', ['-w', '-E', '--timeout', '--conflict-exit-code']],
	['coproc', []],
]);
const RUNS_PACKAGE = /^(?:dlx|exec|x)$/;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** The index past the options at `index`, and the values of `values`. */
function pastOptions(
	words: string[],
	index: number,
	values: readonly string[],
): number {
	let at = index;
	while (bare(words[at] ?? '').startsWith('-'))
		at += values.includes(bare(words[at]!)) ? 2 : 1;
	return at;
}

/** Where the program a segment runs starts, past wrappers and env prefixes. */
export function invocationStart(words: string[]): number {
	let index = 0;
	let wrapper: string | undefined;
	for (;;) {
		const word = bare(words[index] ?? '');
		if (ASSIGNMENT.test(word)) {
			index++;
		} else if (wrapper !== undefined && word.startsWith('-')) {
			index += RUNS_NEXT.get(wrapper)!.includes(word) ? 2 : 1;
		} else if (RUNS_NEXT.has(programName(word))) {
			wrapper = programName(word);
			index++;
			// timeout's first word is how long, not the command.
			if (wrapper === 'timeout') {
				index = pastOptions(words, index, RUNS_NEXT.get(wrapper)!) + 1;
			}
		} else if (TAKES_ONE.has(programName(word))) {
			const values = TAKES_ONE.get(programName(word))!;
			// coproc NAME { …; } takes a name only before a compound command.
			const next = pastOptions(words, index + 1, values);
			index = word === 'coproc' && words[next + 1] !== '{' ? next : next + 1;
			wrapper = undefined;
		} else if (
			PACKAGE_MANAGERS.has(word) &&
			RUNS_PACKAGE.test(bare(words[index + 1] ?? ''))
		) {
			wrapper = 'npx';
			index += 2;
		} else {
			break;
		}
	}

	return index;
}

export function programName(word: string): string {
	// npx wrangler@3 deploy, deno run npm:wrangler, /usr/bin/doctl, eval
	// "doctl apps list"
	const first = bare(word).trim().split(/\s+/)[0] ?? '';
	return (
		path.posix
			// @changesets/cli is changesets.
			.basename(first.replace(/@([\w-]+)\/cli(?=@|$)/, '$1'))
			.replace(/^npm:/, '')
			.replace(/(?<=.)@.*$/, '')
	);
}

/** Whether a program is Pappardelle, or its CLI run from source. */
export const isPappardelle = (program: string): boolean =>
	program === 'pappardelle' || program === 'cli.tsx';

/** Whether some use of a program is a hard stop. */
export const namesHardStop = (program: string): boolean =>
	HARD_STOPS.some(({programs}) => programs.includes(program));

export function hardStop(args: string[]): string | null {
	const [first, ...rest] = args;
	if (!first) return null;
	const program = programName(first);
	// x=doctl; $x, or doctl${IFS}account: the program isn't known until it runs.
	if (/[$`]/.test(program)) return "the program it runs can't be read";
	// eval "doctl apps list" runs the words inside the quotes.
	const inner = bare(first).trim().split(/\s+/);
	// npm pub""lish is npm publish.
	const words = [...inner.slice(1), ...rest.map(word => bare(word))];
	for (const {programs, subcommands, why} of HARD_STOPS) {
		if (!programs.includes(program)) continue;
		if (!subcommands) return `${program} ${why}`;
		const subcommand = words.find(word => subcommands.test(word));
		if (subcommand) return `${program} ${subcommand} ${why}`;
	}

	if (program === 'wrangler' && words.includes('--remote'))
		return 'wrangler --remote reaches a production database';
	if (
		['ssh', 'scp', 'rsync'].includes(program) &&
		words.some(word => word.includes('dokku'))
	)
		return `${program} to a dokku host deploys`;
	if (program === 'gh') {
		const [noun, verb = ''] = ghWords(words);
		if (noun === 'release' && /^(?:create|upload|edit|delete)$/.test(verb))
			return `gh release ${verb} changes a release`;
		const deletes =
			(noun === 'repo' && verb === 'delete') ||
			(noun === 'api' &&
				words.some(word => /^(?:-X|--method=)?DELETE$/i.test(word)) &&
				words.some(word => /^\/?repos\/[^/]+\/[^/]+$/.test(word)));
		if (deletes) return 'gh repo delete removes a repository';
	}

	const subcommand = words.find(word => !word.startsWith('-')) ?? '';
	if (
		isPappardelle(program) &&
		(['holds', 'answer'].includes(subcommand) ||
			(subcommand === 'send' &&
				words.some(word => word === '--keys' || word.startsWith('--keys='))))
	)
		return `pappardelle ${subcommand} answers for agents, which only the chef or a space's supervisor does`;
	// yarn wrangler deploy, pnpm npm publish: a package manager runs the
	// program named after it.
	if (PACKAGE_MANAGERS.has(program)) {
		const runs = words.findIndex(word =>
			HARD_STOPS.some(stop => stop.programs.includes(programName(word))),
		);
		if (runs !== -1) return hardStop(words.slice(runs));
	}

	return null;
}

const GIT_OPTION_WITH_VALUE = new Set([
	'-C',
	'-c',
	'--git-dir',
	'--work-tree',
	'--namespace',
	'--config-env',
	'--super-prefix',
]);

/** The words from git's subcommand on, past git's own options. */
export function gitSubcommand(args: string[]): string[] {
	let index = 1;
	while (args[index]?.startsWith('-'))
		index += GIT_OPTION_WITH_VALUE.has(args[index]!) ? 2 : 1;
	return args.slice(index);
}

/** gh's words without its options: gh -R o/r release create v1. */
const ghWords = (args: readonly string[]): string[] =>
	args.filter(
		(word, index) =>
			!word.startsWith('-') && !/^(?:-R|--repo)$/.test(args[index - 1] ?? ''),
	);

/** Whether a gh command moves a branch on GitHub, as a push would. */
export function movesBranch(args: readonly string[]): boolean {
	const [program = '', noun, verb] = ghWords(args);
	return (
		programName(program) === 'gh' &&
		(args.some(word => word.includes('/git/refs/heads/')) ||
			(noun === 'repo' && verb === 'sync'))
	);
}

// Every space shares the repository's stash and worktree list.
export const SHARED_GIT: Record<string, ReadonlySet<string>> = {
	stash: new Set(['clear', 'drop', 'pop']),
	worktree: new Set(['remove', 'prune']),
};

/** Why a git push needs the chef, or null when it reaches only the space's own branches. */
export function pushToMain(
	args: string[],
	policy: ApprovalPolicy,
	cwd: string | null,
): string | null {
	if (programName(args[0] ?? '') !== 'git') return null;
	let index = 1;
	let elsewhere = false;
	let at = cwd;
	while (args[index]?.startsWith('-')) {
		if (/^(?:--git-dir|--work-tree)/.test(args[index]!)) elsewhere = true;
		// git -C <dir> runs there; the worktree or a directory in it is fine.
		if (args[index] === '-C') {
			const dir = bare(args[index + 1] ?? '');
			at =
				/[$`*?{]/.test(dir) || (at === null && !dir.startsWith('/'))
					? null
					: path.posix.resolve(at ?? '/', dir);
		}
		// -c push.default=upstream or remote.origin.push=HEAD:main decide
		// where a bare push goes.
		if (
			args[index] === '-c' &&
			/^(?:push\.|remote\..*\.push)/.test(args[index + 1] ?? '')
		)
			return 'a push whose destination is set on the command line';
		index += GIT_OPTION_WITH_VALUE.has(args[index]!) ? 2 : 1;
	}

	if (
		args[index] === 'config' &&
		args
			.slice(index)
			.some(word => /^(?:push\.|remote\..*\.push|branch\..*\.merge)/.test(word))
	)
		return 'a change to where pushes go';
	if (args[index] !== 'push') return null;
	if (policy.worktree === null)
		return "a push from the main checkout, whose branch isn't a space's";
	// A push from another checkout, whose branch may be main.
	if (
		elsewhere ||
		at === null ||
		(at !== policy.worktree && below(at, policy.worktree) === null)
	)
		return "a push from outside the space's worktree";
	const pushArgs = args.slice(index + 1);
	if (pushArgs.some(word => word === '--all' || word === '--mirror'))
		return 'a push of every branch';
	const positionals = pushArgs.filter(word => !word.startsWith('-'));
	const protectedBranches = new Set(
		['main', 'master', policy.defaultBranch].filter(Boolean),
	);
	// The repository is the first positional unless --repo=<name> gave it.
	const repoGiven = pushArgs.some(word => word.startsWith('--repo='));
	// What can't be read before the refs may be an option: --mirror.
	const unread = pushArgs
		.filter(word => word.startsWith('-') || word === positionals[0])
		.find(word => /[$`{*?]/.test(word));
	if (unread) return `a push with ${unread}, which can't be read`;
	for (const word of positionals.slice(repoGiven ? 0 : 1)) {
		const refspec = bare(word);
		// B=main; git push origin $B, or {HEAD:x,HEAD:main}
		if (/[$`{}*]/.test(refspec))
			return `a push to ${refspec}, which can't be read`;
		// : and +: push every branch that has the same name on the remote.
		if (/^\+?:$/.test(refspec)) return 'a push of every matching branch';
		const destination = refspec.replace(/^\+/, '').split(':').at(-1)!;
		const branch = destination.replace(/^(?:refs\/)?heads\//, '');
		if (protectedBranches.has(branch)) return `a push to ${branch}`;
	}

	return null;
}

// Brace expansion builds `..` out of pieces such as {..,} or {.,.}{.,}, and
// a glob that names the leading dot, such as .? or .*, can match `..`.
export function mayClimb(target: string): boolean {
	return (
		/[{}]/.test(target) ||
		target
			.split('/')
			.some(
				part => part === '..' || (part.startsWith('.') && /[*?]/.test(part)),
			)
	);
}

/**
 * `target` with every symlink in it resolved, as far as it exists. The last
 * component is left as written unless `followLast`: rm of a symlink removes
 * the link, not what it points at.
 */
export async function resolveReal(
	target: string,
	policy: ApprovalPolicy,
	followLast = true,
): Promise<string> {
	const tail: string[] = [];
	let current = path.posix.normalize(target).replace(/(?<=.)\/+$/, '');
	if (!followLast && current !== '/') {
		tail.unshift(path.posix.basename(current));
		current = path.posix.dirname(current);
	}

	for (;;) {
		try {
			return path.posix.join(await policy.realpath(current), ...tail);
		} catch {
			if (current === '/') return path.posix.join('/', ...tail);
			tail.unshift(path.posix.basename(current));
			current = path.posix.dirname(current);
		}
	}
}

export function below(target: string, directory: string): string | null {
	const base = directory.replace(/\/+$/, '');
	return target.startsWith(`${base}/`) ? target.slice(base.length + 1) : null;
}

/**
 * Files that decide what the space's agent may do, or that hold its git
 * metadata. idow copies settings.local.json into every worktree, so an edit
 * there would let the agent rewrite its own permissions.
 */
export function isAgentConfig(relative: string): boolean {
	// macOS file systems ignore case: .Claude is .claude. What a variable adds
	// to a name may be nothing: settings.json$X.
	const [first, second] = path.posix
		.normalize(relative)
		.toLowerCase()
		.split('/')
		.map(part => part.replace(/[$`{}].*$/s, ''));
	// A stale lock left by a crashed git is the agent's to clear.
	if (/^\.git\/(?:[\w.-]+\/)*[\w.-]+\.lock$/.test(relative)) return false;
	if (first === '.git' || first === '.codex' || first === '.mcp.json')
		return true;
	return (
		first === '.claude' &&
		(second === undefined || /^settings.*\.json$|[*?[]/.test(second))
	);
}

export async function approvedPlace(
	target: string,
	policy: ApprovalPolicy,
): Promise<boolean> {
	const verdict = await placeOf(target, policy);
	return verdict.kind === 'approve';
}

/**
 * Whether an absolute path is inside the space, or why not. A glob in its
 * last component is matched as a name, which holds for a glob that could
 * reach anything under a temp directory. Reading agent configuration is
 * fine; only writing it changes what agents may do.
 */
export async function placeOf(
	target: string,
	policy: ApprovalPolicy,
	{
		followLast = true,
		reading = false,
	}: {followLast?: boolean; reading?: boolean} = {},
): Promise<ApprovalVerdict> {
	if (!target.startsWith('/')) return hold(`${target} is not an absolute path`);
	if (mayClimb(target)) return hold(`${target} may climb out of its directory`);
	const real = await resolveReal(target, policy, followLast);
	if (policy.worktree) {
		const relative = below(real, await resolveReal(policy.worktree, policy));
		if (relative !== null) {
			return isAgentConfig(relative) && !reading
				? hold(`${target} is agent configuration`)
				: approve;
		}
	}

	for (const root of policy.roots) {
		const relative = below(real, await resolveReal(root, policy));
		if (relative === null) continue;
		for (const prefix of policy.reserved)
			if (real.startsWith(await resolveReal(prefix, policy)))
				return hold(`${target} holds the user's sockets`);
		for (const shared of policy.shared) {
			const realShared = await resolveReal(shared, policy);
			if (real === realShared)
				return hold(`${target} holds every space's scratch`);
			const within = below(real, realShared);
			if (within === null) continue;
			const owner = within.split('/')[0]!;
			// /tmp/claude-1000/* reaches every space's scratchpad at once.
			if (/[*?[]/.test(owner))
				return hold(`${target} globs every space's scratch`);
			if (owner !== policy.scratchpad)
				return hold(`${target} is another agent's scratch`);
		}
		if (/[*?[]/.test(relative.split('/')[0]!))
			return hold(`${target} globs a whole temp directory`);
		return approve;
	}

	return hold(`${target} is outside the space`);
}

/** Whether a tmux socket is QA's own, under a /tmp/q-* directory. */
export async function isIsolatedSocket(
	socket: string,
	policy: ApprovalPolicy,
): Promise<boolean> {
	if (!socket.startsWith('/') || mayClimb(socket)) return false;
	const real = await resolveReal(socket, policy);
	for (const root of policy.roots) {
		const relative = below(real, await resolveReal(root, policy));
		if (relative !== null && /^q-[^/]*\//.test(relative)) return true;
	}

	return false;
}

/** rm -rf link/ and find link/. -delete reach what the link points at. */
export const entersLink = (target: string): boolean => /\/\.?$/.test(target);

/** Whether a glob can match a link and go through it, as one before a / does. */
export function globsThroughLinks(target: string): boolean {
	const parts = target.replace(/\/+$/, '').split('/');
	const passed = entersLink(target) ? parts : parts.slice(0, -1);
	return passed.some(part => /[*?[]/.test(part));
}

export const DELETES = new Set([
	'rm',
	'rmdir',
	'unlink',
	'shred',
	'rimraf',
	'trash',
	'trash-put',
	'srm',
	'wipe',
]);

/** The index of the command `bash -c` runs, or null when `args` isn't one. */
export function shellScriptAt(args: readonly string[]): number | null {
	if (!SHELL.test(programName(args[0] ?? ''))) return null;
	const option = args.findIndex(
		(word, index) => index > 0 && /^-\w*c\w*$/.test(word),
	);
	if (option === -1) return null;
	// -o pipefail, +O extglob and -co pipefail take a value.
	const takesValue = (word: string) => /^[-+][a-zA-Z]*[oO]/.test(word);
	let skip = takesValue(args[option]!) ? 1 : 0;
	let at = option + 1;
	for (; at < args.length; at++) {
		const word = args[at]!;
		if (skip > 0) skip--;
		else if (/^[-+]/.test(word)) skip += takesValue(word) ? 1 : 0;
		else break;
	}

	return at;
}
