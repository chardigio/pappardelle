// The approval rules over a parsed command: every program it can run, with
// what its words can be by then. What the parser or the walk can't follow is
// held, and so is a target or a socket with any value outside the space.

import path from 'node:path';
import {
	approve,
	approvedPlace,
	below,
	DELETES,
	GIT_ELSEWHERE,
	gitSubcommand,
	hardStop,
	hold,
	invocationStart,
	isAgentConfig,
	KILL,
	mayClimb,
	movesBranch,
	namesHardStop,
	placeOf,
	programName,
	pushToMain,
	QKILL,
	resolveReal,
	RUNS_INPUT,
	SHARED_GIT,
	SHELL,
	shellScriptAt,
	TMUX_RUNS,
	TYPES_INTO,
	type ApprovalPolicy,
	type ApprovalVerdict,
} from './approve-rules.ts';
import {UnreadableShell} from './shell-parser.ts';
import {
	invocationsOf,
	scriptIn,
	type ExpandedWord,
	type Invocation,
	type Values,
} from './shell-walk.ts';

const MAX_NESTING = 5;
/** How many programs may each run the next: strace nice bash …. */
const MAX_CHAIN = 10;

/** What xargs and parallel add to a command from their input. */
const FROM_INPUT: ExpandedWord = {
	source: '…',
	spelled: '$input',
	values: null,
	fromCommand: false,
	several: true,
};

// Programs that only read their arguments, or take them as text: a word in
// them that names rm or tmux runs nothing.
const TAKES_TEXT = new Set([
	'[',
	'acli',
	'ag',
	'apt',
	'basename',
	'bat',
	'bd',
	'brew',
	'cat',
	'cd',
	'chmod',
	'claude',
	'cmp',
	'cut',
	'declare',
	'diff',
	'dirname',
	'du',
	'echo',
	'egrep',
	'export',
	'fgrep',
	'file',
	'gh',
	'git',
	'glab',
	'grep',
	'head',
	'jq',
	'less',
	'local',
	'ls',
	'man',
	'mkdir',
	'pacman',
	'pappardelle',
	'printf',
	'ps',
	'pgrep',
	'read',
	'readlink',
	'realpath',
	'rg',
	'set',
	'sha256sum',
	'shellcheck',
	'source',
	'stat',
	'tail',
	'test',
	'tldr',
	'tr',
	// The walk follows what a trap runs.
	'trap',
	'type',
	'wc',
	'whereis',
	'which',
	'yq',
	'.',
]);
const ONLY_LOOKS_UP = new Set(['type', 'which', 'whereis']);
const READS_INPUT = new Set(['xargs', 'parallel']);
/** Take code of their own as an argument, which isn't shell. */
const TAKES_CODE =
	/^(?:psql|sqlite3|mysql|python[\d.]*|node|bun|deno|perl|ruby|php|osascript|[gm]?awk|sed)$/;
// Of the programs in TAKES_TEXT, those that write files they are given.
const WRITES_OPTION = new Set(['gh', 'git', 'glab']);
const WRITES_IN_PLACE = /^(?:-[A-Za-z]*i|--in-?place)/;
const READERS = new Set([
	'awk',
	'fd',
	'gawk',
	'mawk',
	'md5sum',
	'nl',
	'od',
	'sed',
	'sha1sum',
	'sort',
	'strings',
	'tac',
	'tree',
	'yq',
]);
const EDITORS = new Set(['vi', 'vim', 'nvim', 'ex', 'ed', 'emacs']);
/** Write only their last argument, or the directory an option names. */
const WRITES_LAST = new Set(['cp', 'install', 'rsync', 'scp']);
const TMUX = new Set(['tmux', 'qtmux', 'qenv']);
// tmux commands that keep another command to run later.
const KEEPS_COMMAND = /^set-h[\w-]*$/;

type Surroundings = {
	/** Each place the command may start in; null when that isn't known. */
	cwd: Values;
	/** Whether its input is a pipe, a heredoc or another command. */
	fed?: boolean;
	/** The command this one is part of, for what its environment can hold. */
	whole?: string;
	depth?: number;
};

export async function checkTree(
	command: string,
	policy: ApprovalPolicy,
	{cwd, fed = false, whole = command, depth = 0}: Surroundings,
): Promise<ApprovalVerdict> {
	if (depth > MAX_NESTING)
		return hold('shells inside shells, too deep to read');
	let invocations: Invocation[];
	try {
		invocations = invocationsOf(command, {
			cwd,
			fed,
			tempDir: policy.roots[0] ?? null,
		});
	} catch (error) {
		// A RangeError is a command nested or chained past the stack.
		if (!(error instanceof UnreadableShell || error instanceof RangeError))
			throw error;
		return hold(`it can't be read for certain: ${error.message}`);
	}

	const checked = new Set<string>();
	for (const invocation of invocations) {
		// A loop runs the same command in the same state more than once.
		const seen = JSON.stringify(invocation);
		if (checked.has(seen)) continue;
		checked.add(seen);
		const verdict = await new Check(policy, invocation, whole, depth).run();
		if (verdict.kind === 'hold') return verdict;
	}

	return approve;
}

class Check {
	private cwd: Values;

	constructor(
		private readonly policy: ApprovalPolicy,
		private readonly invocation: Invocation,
		private readonly whole: string,
		private readonly depth: number,
	) {
		this.cwd = invocation.cwd;
	}

	async run(): Promise<ApprovalVerdict> {
		const {words, redirects} = this.invocation;
		for (const {op, target} of redirects) {
			if (!op.includes('>')) continue;
			const verdict = await this.writes([target], 'a redirect');
			if (verdict.kind === 'hold') return verdict;
		}

		const spelled = words.map(word => word.spelled);
		if (
			ONLY_LOOKS_UP.has(spelled[0] ?? '') ||
			(spelled[0] === 'command' && /^-[vV]$/.test(spelled[1] ?? ''))
		)
			return approve;
		const start = invocationStart(spelled);
		const wrappers = spelled.slice(0, start);
		if (wrappers.some(word => MOVES_FIRST.test(word))) this.cwd = null;
		const wraps = words.slice(0, start).map(word => envScript(word));
		const verdict = await this.scripts(wraps.filter(script => script !== null));
		if (verdict.kind === 'hold') return verdict;
		const program = words.slice(start);
		return this.program(
			wrappers.some(word => READS_INPUT.has(programName(word)))
				? [...program, FROM_INPUT]
				: program,
		);
	}

	/** Checks a program and its arguments, past any wrapper. */
	private async program(
		words: readonly ExpandedWord[],
		chain = 0,
	): Promise<ApprovalVerdict> {
		const [first, ...args] = words;
		if (!first) return approve;
		if (chain > MAX_CHAIN) return hold('too many programs that run another');
		const spelled = words.map(word => word.spelled);
		const name = programName(first.spelled);
		// rtk git … and rtk proxy git … are that git.
		if (name === 'rtk' && args.length > 0)
			return this.program(
				/^(?:bypass|proxy)$/.test(spelled[1]!) ? args.slice(1) : args,
				chain + 1,
			);
		const stopped = hardStop(spelled);
		if (stopped) return hold(stopped);
		// r{m,} and /bin/r[m] run rm.
		if (/[{*?]|\[./.test(name) && name !== '[[')
			return hold("the program it runs can't be read");
		// watch 'cd /x; rm y' runs its argument as a script.
		if (/\s/.test(first.spelled.trim()))
			return this.scripts([spelled.join(' ')]);
		if (name === 'qkill') return hold(QKILL);
		if (movesBranch(spelled))
			return hold('it moves a branch on GitHub directly');
		if (runsItsInput(name, args, this.invocation.fed))
			return hold(`${name} runs a script from its input`);
		if (['source', '.'].includes(name) && args[0]?.fromCommand)
			return hold(`${name} runs a script made by another command`);

		const checks = [
			name === 'git' ? this.git(words) : null,
			TMUX.has(name) ? this.tmux(name, words) : null,
			DELETES.has(name) ? this.deletes(name, args) : null,
			name === 'gio' && spelled[1] === 'trash'
				? this.deletes('gio trash', args.slice(1))
				: null,
			name === 'find' ? this.find(args) : null,
			this.writesConfig(name, args),
		];
		for (const check of checks) {
			const verdict = await check;
			if (verdict?.kind === 'hold') return verdict;
		}

		return this.inner(name, words, chain);
	}

	private async git(words: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const spelled = words.map(word => word.spelled);
		for (const from of this.cwd ?? [null]) {
			const pushed = pushToMain(spelled, this.policy, from);
			if (pushed) return hold(pushed);
		}

		const rest = gitSubcommand(spelled);
		const [sub = '', action = ''] = rest;
		if (SHARED_GIT[sub]?.has(action))
			return hold(`git ${sub} ${action} reaches state every space shares`);
		if (sub === 'push') {
			if (GIT_ELSEWHERE.test(this.whole))
				return hold("a push from another repository's git directory");
			// A='origin main'; git push $A is a push to main in bash.
			const unread = words.find(word => word.several);
			if (unread)
				return hold(`a push with ${unread.source}, which can't be read`);
		}

		// -c alias.x='!cmd' and config alias.x '!cmd' keep a command to run.
		const settings =
			sub === 'config' ? spelled : spelled.slice(0, -rest.length || undefined);
		this.cwd = null;
		return this.scripts(
			settings
				.map(word => /^(?:[\w.-]+=)?!(.+)$/s.exec(word)?.[1])
				.filter(script => script !== undefined),
		);
	}

	private async scripts(scripts: readonly string[]): Promise<ApprovalVerdict> {
		for (const script of scripts) {
			const verdict = await checkTree(script, this.policy, {
				cwd: this.cwd,
				fed: this.invocation.fed,
				whole: this.whole,
				depth: this.depth + 1,
			});
			if (verdict.kind === 'hold') return verdict;
		}

		return approve;
	}

	/** Commands in the arguments of a program: bash -c '…', strace rm …. */
	private async inner(
		name: string,
		words: readonly ExpandedWord[],
		chain: number,
	): Promise<ApprovalVerdict> {
		const spelled = words.map(word => word.spelled);
		const at = shellScriptAt(spelled);
		if (at !== null) {
			const script = words[at] ? scriptIn(words[at]) : null;
			return script === null
				? hold(`${name} -c runs a script that can't be read`)
				: this.scripts([script]);
		}

		if (takesText(name, spelled)) return approve;
		// tmux -c, uv --directory: programs that run another can move it first.
		this.cwd = null;
		// qenv NAME tmux … was checked as that tmux.
		const from = name === 'qenv' && spelled[2] === 'tmux' ? 3 : 1;
		for (const [index, word] of words.entries()) {
			if (index < from) continue;
			const isScript = /\s/.test(word.spelled.trim());
			const named = programName(word.spelled);
			// find -exec rm was checked by where find starts.
			if (name === 'find' && !isScript && DELETES.has(named)) continue;
			if (isScript) {
				const names = TAKES_CODE.test(name)
					? [named]
					: word.spelled.split(/[\s;&|()`]+/).map(each => programName(each));
				if (!names.some(each => runsWhenNamed(each))) continue;
				const verdict = await this.scripts([word.spelled]);
				if (verdict.kind === 'hold') return verdict;
			} else if (runsWhenNamed(named)) {
				const verdict = await this.program(words.slice(index), chain + 1);
				// That read the words after it too, unless they are its text.
				if (verdict.kind === 'hold' || !TAKES_TEXT.has(named)) return verdict;
			}
		}

		return approve;
	}

	private async tmux(
		name: string,
		words: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		// qenv NAME runs what follows it.
		const from = name === 'qenv' ? 3 : name === 'qtmux' ? 2 : 1;
		const args = words.slice(from);
		const spelled = args.map(word => word.spelled);
		if (spelled.some(word => KEEPS_COMMAND.test(word)))
			return hold('a tmux hook, which runs a command later');
		const acts = spelled.find(word => KILL.test(word) || TYPES_INTO.test(word));
		if (spelled.some(word => TMUX_RUNS.test(word)))
			return hold('a tmux command that runs a shell command');
		if (acts === undefined) return approve;
		// $A or {-S,/x} before the command can name another socket.
		if (args.slice(0, spelled.indexOf(acts)).some(word => word.several))
			return hold(`${acts} on a socket that can't be read`);
		const sockets = tmuxSockets(args);
		const isolated =
			sockets.length === 0
				? name !== 'tmux'
				: await this.isolated(sockets.at(-1)!);
		return isolated ? approve : hold(`${acts} outside an isolated socket`);
	}

	/** Whether every value of a socket is under a /tmp/q-* directory. */
	private async isolated(sockets: Values): Promise<boolean> {
		if (!sockets) return false;
		for (const socket of sockets) {
			if (!socket.startsWith('/') || mayClimb(socket)) return false;
			const real = await resolveReal(socket, this.policy);
			const places = await Promise.all(
				this.policy.roots.map(async root =>
					below(real, await resolveReal(root, this.policy)),
				),
			);
			if (!places.some(place => place !== null && /^q-[^/]*\//.test(place)))
				return false;
		}

		return true;
	}

	private async deletes(
		what: string,
		args: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		const end = args.findIndex(({spelled}) => spelled === '--');
		const targets = args.filter(({spelled}, index) =>
			end === -1 || index < end ? !spelled.startsWith('-') : index > end,
		);
		if (targets.length === 0) return hold(`${what} with no target`);
		for (const target of targets) {
			const verdict = await this.target(what, target);
			if (verdict.kind === 'hold') return verdict;
		}

		return approve;
	}

	/** Whether everything a word can name may be deleted. */
	private async target(
		what: string,
		{source, values}: ExpandedWord,
	): Promise<ApprovalVerdict> {
		const paths = values && this.absolute(values.filter(value => value !== ''));
		if (!paths)
			return hold(
				`${what} of ${source}, which can't be placed inside the space`,
			);
		for (const target of paths) {
			if (mayClimb(target)) return hold(`${what} of ${source} may climb out`);
			// rm -rf link/ and find link/. -delete reach what the link points at.
			const followLast = /\/\.?$/.test(target);
			const parts = target.replace(/\/+$/, '').split('/');
			if (
				parts.slice(0, -1).some(part => /[*?[]/.test(part)) ||
				(followLast && /[*?[]/.test(parts.at(-1) ?? ''))
			)
				return hold(
					`${what} of ${source}, a glob that can pass through a link`,
				);
			const place = await placeOf(target, this.policy, {followLast});
			if (place.kind === 'hold') return hold(`${what}: ${place.reason}`);
		}

		return approve;
	}

	/** `paths` from every directory the shell may be in, as written. */
	private absolute(paths: readonly string[]): string[] | null {
		const from = this.cwd;
		if (!from && paths.some(target => !target.startsWith('/'))) return null;
		return paths.flatMap(target =>
			target.startsWith('/')
				? [target]
				: (from ?? []).map(directory => `${directory}/${target}`),
		);
	}

	private async find(args: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const spelled = args.map(word => word.spelled);
		// find's own options come before the start paths.
		let from = 0;
		while (/^-(?:[PLH]|O\d|D|-)$/.test(spelled[from] ?? ''))
			from += spelled[from] === '-D' ? 2 : 1;
		const first = spelled.findIndex(
			(word, index) => index >= from && /^[-(!]/.test(word),
		);
		const given = args.slice(from, first === -1 ? undefined : first);
		const starts = given.length > 0 ? given : [HERE];
		const removes =
			spelled.includes('-delete') ||
			spelled.some(
				(word, index) =>
					/^-(?:exec|ok)(?:dir)?$/.test(word) &&
					DELETES.has(programName(spelled[index + 1] ?? '')),
			);
		if (
			removes &&
			spelled.some(word => /^-(?:L|H|follow|files0-from)$/.test(word))
		)
			return hold(
				'a find that deletes and follows links or reads its paths from a file',
			);
		if (spelled.includes('-delete')) {
			for (const start of starts) {
				const verdict = await this.target('find -delete', start);
				if (verdict.kind === 'hold') return verdict;
			}
		}

		for (const [index, word] of spelled.entries()) {
			if (!/^-(?:exec|ok)(?:dir)?$/.test(word)) continue;
			const rest = args.slice(index + 1);
			const end = rest.findIndex(({spelled}) => /^[;+]$/.test(spelled));
			const command = end === -1 ? rest : rest.slice(0, end);
			if (!DELETES.has(programName(command[0]?.spelled ?? ''))) continue;
			// {} is anything under the starts, which may be the whole worktree.
			for (const start of starts) {
				const paths = start.values && this.absolute(start.values);
				if (!paths || !(await this.allInside(paths)))
					return hold(
						`find -exec ${command[0]!.spelled} under ${start.source}, which can't be placed inside the space`,
					);
			}
		}

		return approve;
	}

	private async allInside(paths: readonly string[]): Promise<boolean> {
		for (const target of paths) {
			if (
				path.posix.normalize(target).replace(/\/$/, '') !==
					this.policy.worktree &&
				!(await approvedPlace(target, this.policy))
			)
				return false;
		}

		return true;
	}

	private async writesConfig(
		name: string,
		args: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		if (DELETES.has(name) || name === 'find') return approve;
		return this.writes(this.written(name, args), name);
	}

	/** The words that can name a file a program writes. */
	private written(
		name: string,
		args: readonly ExpandedWord[],
	): readonly ExpandedWord[] {
		const operands = args.filter(({spelled}) => !spelled.startsWith('-'));
		if (WRITES_OPTION.has(name)) {
			const outputs = args.flatMap(({spelled}, index) =>
				/^(?:-[ODo]|--(?:output|dir))$/.test(spelled)
					? args.slice(index + 1, index + 2)
					: /^--(?:output|dir)=/.test(spelled)
						? optionValues(args[index]!)
						: [],
			);
			const moves =
				name === 'git' &&
				operands.some(({spelled}) => /^(?:mv|checkout|restore)$/.test(spelled));
			return moves ? [...outputs, ...operands] : outputs;
		}

		const inPlace = args.some(({spelled}) => WRITES_IN_PLACE.test(spelled));
		if (READERS.has(name) && !inPlace) {
			const named = args.findIndex(({spelled}) =>
				/^(?:-o|--output)$/.test(spelled),
			);
			return [
				// sed 'w file' and awk '{print > "file"}'
				...args.filter(({spelled}) => /\s/.test(spelled)).flatMap(inside),
				...(named === -1 ? [] : args.slice(named + 1, named + 2)),
				...(name === 'sort' ? args.flatMap(optionValues) : []),
			];
		}

		if (TAKES_TEXT.has(name) && name !== 'yq') return [];
		const options = args.flatMap(word => optionValues(word));
		if (WRITES_LAST.has(name)) {
			// cp -rt dir file, but rsync's t keeps times.
			const into =
				name === 'cp' || name === 'install'
					? args.findIndex(({spelled}) =>
							/^(?:-[A-Za-z]*t|--t[\w-]*)$/.test(spelled),
						)
					: -1;
			return [
				...(into === -1 ? operands.slice(-1) : args.slice(into + 1, into + 2)),
				...options,
			];
		}

		if (name === 'tar') {
			const extracts = args.some(({spelled}, index) =>
				(index === 0
					? /^(?:-?[A-Za-z]*x[A-Za-z]*|--(?:extract|get))$/
					: /^(?:-[A-Za-z]*x[A-Za-z]*|--(?:extract|get))$/
				).test(spelled),
			);
			// It writes names of its own where it runs.
			return extracts ? [...operands, ...options, HERE] : options;
		}

		return [
			...operands,
			...options,
			...(name === 'patch' ? [HERE] : []),
			...(EDITORS.has(name) ? args.flatMap(inside) : []),
		];
	}

	/** Holds when one of `words` is agent configuration in the worktree. */
	private async writes(
		words: readonly ExpandedWord[],
		what: string,
	): Promise<ApprovalVerdict> {
		const {worktree} = this.policy;
		if (!worktree) return approve;
		const roots = [worktree, await resolveReal(worktree, this.policy)];
		for (const {spelled, values, source} of words) {
			const held = hold(`${what} writes ${source}, agent configuration`);
			if (!values) {
				// What follows the last expansion is the path inside what it names.
				if (isAgentConfig(spelled.replace(/^.*[$)}][^/]*\/+/, ''))) return held;
				continue;
			}

			for (const value of values) {
				if (value === '' || (!value.startsWith('/') && !this.cwd)) {
					if (value !== '' && isAgentConfig(value)) return held;
					continue;
				}

				for (const target of this.absolute([value])!) {
					const absolute = path.posix.normalize(target);
					// Through a link such as c -> .claude, the real path is written.
					for (const where of [
						absolute,
						await resolveReal(absolute, this.policy),
					]) {
						const relative = roots
							.map(root => below(where, root))
							.find(inside => inside !== null);
						if (relative && isAgentConfig(relative.replace(/\/+$/, '')))
							return held;
					}
				}
			}
		}

		return approve;
	}
}

const HERE: ExpandedWord = {
	source: '.',
	spelled: '.',
	values: ['.'],
	fromCommand: false,
	several: false,
};

// env -C dir and the like run the command somewhere else, and systemd-run
// starts it outside the shell's directory.
const MOVES_FIRST =
	/^(?:-\w*C|--(?:chdir|cwd|dir|wd|working-directory)|(?:.*\/)?systemd-run$)/;

/** Whether a program is worth checking wherever an argument names it. */
const runsWhenNamed = (name: string) =>
	DELETES.has(name) ||
	TMUX.has(name) ||
	SHELL.test(name) ||
	['find', 'git', 'qkill'].includes(name) ||
	namesHardStop(name);

function takesText(name: string, spelled: readonly string[]): boolean {
	// mise install helm, npm rm x and docker rm x name no program.
	if (name === 'mise') return !/^(?:x|exec|run|r)$/.test(spelled[1] ?? '');
	if (/^(?:npm|pnpm|yarn|bun|docker|podman)$/.test(name))
		return spelled[1] === 'rm';
	if (!TAKES_TEXT.has(name)) return false;
	// pappardelle companion run, git bisect run, git submodule foreach and git
	// rebase -x run a command.
	return !(
		['git', 'pappardelle'].includes(name) &&
		spelled.some(word =>
			/^(?:run|foreach|-x|--exec.*|filter-branch)$/.test(word),
		)
	);
}

/** Whether an interpreter's program is its input or another command's. */
function runsItsInput(
	name: string,
	args: readonly ExpandedWord[],
	fed: boolean,
): boolean {
	if (!RUNS_INPUT.test(name)) return false;
	const shell = SHELL.test(name);
	const spelled = args.map(word => word.spelled);
	if (shell && shellScriptAt([name, ...spelled]) !== null) return false;
	const at = spelled.findIndex(
		(word, index) =>
			!/^[-+]./.test(word) &&
			!(shell && /^[-+]\w*[oO]$/.test(spelled[index - 1] ?? '')),
	);
	const script = spelled[at];
	if (script?.startsWith('<(')) return true;
	if (script && /^(?:-|\/dev\/(?:stdin|fd\/.*)|\/proc\/.*)$/.test(script))
		return true;
	const options = at === -1 ? spelled : spelled.slice(0, at);
	return (
		fed && (at === -1 || (shell && options.some(word => /^-\w*s/.test(word))))
	);
}

/** The words a script in an argument, such as sed's or vim's, is made of. */
const inside = (word: ExpandedWord): ExpandedWord[] =>
	word.spelled
		.split(/[\s"'{}();]+/)
		.map(spelled => ({...word, spelled, values: [spelled]}));

/** The command in env -S'cmd' or --split-string=cmd. */
const envScript = ({spelled}: ExpandedWord) =>
	/^(?:-S|--split-string=)(.+)$/s.exec(spelled)?.[1] ?? null;

/** What an option may hold in its own word: --output=x, of=x, -Cx, -sSLox. */
function optionValues(word: ExpandedWord): ExpandedWord[] {
	const {spelled, values} = word;
	if (/^--(?:exclude|ignore|filter|include)/.test(spelled)) return [];
	const named = /^-{0,2}[\w-]+=/.exec(spelled)?.[0].length;
	const letters = /^-([A-Za-z]+)/.exec(spelled)?.[1]!.length ?? 0;
	const starts = named
		? [named]
		: Array.from({length: letters}, (_, index) => index + 2);
	return starts.map(start => ({
		...word,
		spelled: spelled.slice(start),
		values: values?.map(value => value.slice(start)) ?? null,
	}));
}

/** What each -S names, in any of the forms getopt takes: -S x, -Sx, -uSx. */
function tmuxSockets(args: readonly ExpandedWord[]): Values[] {
	const sockets: Values[] = [];
	for (let index = 0; index < args.length; index++) {
		const {spelled, values} = args[index]!;
		if (!spelled.startsWith('-') || spelled === '--') break;
		const option = /^-[^cfLST]*([cfLST])(.*)$/s.exec(spelled);
		if (!option) continue;
		const [, letter, attached] = option;
		const length = spelled.length - attached!.length;
		const given = attached
			? (values?.map(value => value.slice(length)) ?? null)
			: (args[++index]?.values ?? null);
		if (letter === 'S') sockets.push(given);
	}

	return sockets;
}
