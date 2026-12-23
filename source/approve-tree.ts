// The approval rules over a parsed command: every program it can run, with
// what its words can be by then. What the parser or the walk can't follow is
// held, and so is a target or a socket with any value outside the space.

import path from 'node:path';
import {
	approve,
	approvedPlace,
	below,
	DELETES,
	gitSubcommand,
	hardStop,
	hold,
	invocationStart,
	isAgentConfig,
	KILL,
	mayClimb,
	namesHardStop,
	placeOf,
	programName,
	pushToMain,
	resolveReal,
	SHARED_GIT,
	shellScriptAt,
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

/** What xargs and parallel add to a command from their input. */
const FROM_INPUT: ExpandedWord = {
	source: '…',
	spelled: '$input',
	values: null,
	fromCommand: false,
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
const SHELL = /^(?:ba|da|k|z)?sh$/;
const READS_INPUT = new Set(['xargs', 'parallel']);
const EDITORS = new Set(['vi', 'vim', 'nvim', 'ex', 'ed', 'emacs']);
/** Writes only its last argument, or the directory an option names. */
const WRITES_LAST = new Set(['cp', 'install', 'rsync', 'scp']);
const TMUX = new Set(['tmux', 'qtmux', 'qenv']);
// tmux commands that keep another command to run later.
const KEEPS_COMMAND = /^set-h[\w-]*$/;

/** `cwd` is each place the command may start in; null when that isn't known. */
export async function checkTree(
	command: string,
	policy: ApprovalPolicy,
	cwd: Values,
	depth = 0,
): Promise<ApprovalVerdict> {
	if (depth > MAX_NESTING)
		return hold('shells inside shells, too deep to read');
	let invocations: Invocation[];
	try {
		invocations = invocationsOf(command, {
			cwd,
			tempDir: policy.roots[0] ?? null,
		});
	} catch (error) {
		if (!(error instanceof UnreadableShell)) throw error;
		return hold(`it can't be read for certain: ${error.message}`);
	}

	const checked = new Set<string>();
	for (const invocation of invocations) {
		// A loop runs the same command in the same state more than once.
		const seen = JSON.stringify(invocation);
		if (checked.has(seen)) continue;
		checked.add(seen);
		const verdict = await new Check(policy, depth).invocation(invocation);
		if (verdict.kind === 'hold') return verdict;
	}

	return approve;
}

class Check {
	private cwd: Values = null;

	constructor(
		private readonly policy: ApprovalPolicy,
		private readonly depth: number,
	) {}

	async invocation({
		words,
		redirects,
		cwd,
	}: Invocation): Promise<ApprovalVerdict> {
		this.cwd = cwd;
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
		// env -C dir runs the command somewhere else.
		if (wrappers.some(word => /^(?:-\w*C|--chdir)/.test(word))) this.cwd = null;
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
	): Promise<ApprovalVerdict> {
		const [first, ...args] = words;
		if (!first) return approve;
		const spelled = words.map(word => word.spelled);
		const name = programName(first.spelled);
		const stopped = hardStop(spelled);
		if (stopped) return hold(stopped);

		if (name === 'git') {
			for (const from of this.cwd ?? [null]) {
				const pushed = pushToMain(spelled, this.policy, from);
				if (pushed) return hold(pushed);
			}

			const [sub = '', action = ''] = gitSubcommand(spelled);
			if (SHARED_GIT[sub]?.has(action))
				return hold(`git ${sub} ${action} reaches state every space shares`);
		}

		const checks = [
			TMUX.has(name) ? this.tmux(name, words) : null,
			DELETES.has(name) ? this.deletes(name, args) : null,
			name === 'gio' && spelled[1] === 'trash'
				? this.deletes('gio trash', args.slice(1))
				: null,
			name === 'find' ? this.find(args) : null,
			this.writesConfig(name, args),
			this.inner(name, words),
		];
		for (const check of checks) {
			const verdict = await check;
			if (verdict?.kind === 'hold') return verdict;
		}

		return approve;
	}

	private async scripts(scripts: readonly string[]): Promise<ApprovalVerdict> {
		for (const script of scripts) {
			const verdict = await checkTree(
				script,
				this.policy,
				this.cwd,
				this.depth + 1,
			);
			if (verdict.kind === 'hold') return verdict;
		}

		return approve;
	}

	/** Commands in the arguments of a program: bash -c '…', strace rm …. */
	private async inner(
		name: string,
		words: readonly ExpandedWord[],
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
		// qenv NAME tmux … was checked as that tmux.
		const from = name === 'qenv' && spelled[2] === 'tmux' ? 3 : 1;
		for (const [index, word] of words.entries()) {
			if (index < from) continue;
			// find -exec rm was checked by where find starts.
			if (name === 'find' && DELETES.has(programName(word.spelled))) continue;
			const verdict = runsWhenNamed(programName(word.spelled))
				? /\s/.test(word.spelled.trim())
					? await this.scripts([word.spelled])
					: await this.program(words.slice(index))
				: approve;
			if (verdict.kind === 'hold') return verdict;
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
		if (acts === undefined) return approve;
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
		const first = spelled.findIndex(word => /^[-(!]/.test(word));
		const starts = args.slice(0, first === -1 ? undefined : first);
		for (const [index, word] of spelled.entries()) {
			if (!/^-(?:exec|ok)(?:dir)?$/.test(word)) continue;
			const rest = args.slice(index + 1);
			const end = rest.findIndex(({spelled}) => /^[;+]$/.test(spelled));
			const command = end === -1 ? rest : rest.slice(0, end);
			if (!DELETES.has(programName(command[0]?.spelled ?? ''))) continue;
			// {} is anything under the starts, which may be the whole worktree.
			for (const start of starts.length > 0 ? starts : [HERE]) {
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
		if (takesText(name, [name]) || DELETES.has(name) || name === 'find')
			return approve;
		const into = args.findIndex(({spelled}) =>
			/^(?:-t|--t[\w-]*)$/.test(spelled),
		);
		const operands = args.filter(({spelled}) => !spelled.startsWith('-'));
		const extracts = args.some(({spelled}, index) =>
			index === 0
				? /^(?:-?[A-Za-z]*x[A-Za-z]*|--(?:extract|get))$/.test(spelled)
				: /^(?:-[A-Za-z]*x[A-Za-z]*|--(?:extract|get))$/.test(spelled),
		);
		const written = WRITES_LAST.has(name)
			? [into === -1 ? operands.at(-1) : args[into + 1]].filter(
					word => word !== undefined,
				)
			: name === 'tar' && !extracts
				? []
				: operands;
		const options = args.flatMap(word => optionValue(word));
		const inEditor = EDITORS.has(name)
			? args.flatMap(word =>
					word.spelled
						.split(/\s+/)
						.map(spelled => ({...word, spelled, values: [spelled]})),
				)
			: [];
		// tar and patch write names of their own where they run.
		const here = name === 'patch' || (name === 'tar' && extracts) ? [HERE] : [];
		return this.writes([...written, ...options, ...inEditor, ...here], name);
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
};

/** Whether a program is worth checking wherever an argument names it. */
const runsWhenNamed = (name: string) =>
	DELETES.has(name) ||
	TMUX.has(name) ||
	SHELL.test(name) ||
	namesHardStop(name);

function takesText(name: string, spelled: readonly string[]): boolean {
	return (
		TAKES_TEXT.has(name) &&
		// git bisect run, git submodule foreach and git rebase -x run a command.
		!(
			name === 'git' &&
			spelled.some(word =>
				/^(?:run|foreach|-x|--exec.*|filter-branch)$/.test(word),
			)
		)
	);
}

/** The command in env -S'cmd' or --split-string=cmd. */
const envScript = ({spelled}: ExpandedWord) =>
	/^(?:-S|--split-string=)(.+)$/s.exec(spelled)?.[1] ?? null;

/** The value written into an option: --output=x, of=x, -Cx. */
function optionValue(word: ExpandedWord): ExpandedWord[] {
	const length = /^(?:-{0,2}[\w-]+=|-[A-Za-z](?=[./\w]))/.exec(
		word.spelled,
	)?.[0].length;
	if (!length) return [];
	return [
		{
			...word,
			spelled: word.spelled.slice(length),
			values: word.values?.map(value => value.slice(length)) ?? null,
		},
	];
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
