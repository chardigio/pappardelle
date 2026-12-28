// The approval rules over a parsed command: every program it can run, with
// what its words can be by then. What the parser or the walk can't follow is
// held, and so is a target or a socket with any value outside the space.

import path from 'node:path';
import {
	extracts,
	gitDirectory,
	HERE,
	makesLinks,
	valuesAfter,
	WrittenLinks,
} from './approve-links.ts';
import {
	approve,
	approvedPlace,
	below,
	DELETES,
	entersLink,
	GIT_ELSEWHERE,
	gitSubcommand,
	globsThroughLinks,
	hardStop,
	hold,
	invocationStart,
	isAgentConfig,
	isIsolatedSocket,
	isPappardelle,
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
	TMUX,
	TMUX_RUNS,
	TYPES_INTO,
	type ApprovalPolicy,
	type ApprovalVerdict,
} from './approve-rules.ts';
import {SCRIPT_READERS, type ScriptActions} from './approve-scripts.ts';
import {DECLARES, runsSubscript} from './shell-parser.ts';
import {unescaped, unquoted} from './shell-quote.ts';
import {
	invocationsOf,
	scriptsIn,
	type ExpandedWord,
	type Invocation,
	type Values,
} from './shell-walk.ts';

const MAX_NESTING = 5;
/** How many programs may each run the next: strace nice bash …. */
const MAX_CHAIN = 10;
/** Where a command with one of these runs is no longer where it started. */
const MOVES = /\b(?:cd|chdir|popd|pushd)\b|\benv\b.*\s-C|\s-execdir\b/;
/** How many places links may lead one write to. */
const MAX_LINKS = 200;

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
/** What rex does to a terminal or a session: rex send-key, rex block close. */
const REX_ACTS =
	/^(?:(?:block |session |window )?(?:send-key|send|kill|close)|server (?:stop|uninstall))\b/;
const REX_GROUPS = new Set(['block', 'session', 'window', 'server']);
const REX_TAKES_VALUE = /^(?:-\w*[SC]|--(?:server|client|timeout|color))$/;
/** A script that gives rex another server, or sources a file that may. */
const MOVES_REX =
	/\b(?:REX_SERVER|XDG_RUNTIME_DIR|HOME)=["']?(?:unix:\/\/)?\/tmp\/(?!tmux-)|(?:^|[;&|('"\n]|\b(?:then|do|else))\s*(?:source|\.)\s+[^\s;&|]/;
/** Code that may make a link: symlinkSync(…), os.symlink(…), system("ln …"). */
const CODE_LINKS =
	/symlink|hardlink_to|ln_s|\bln\b|\blink(?:Sync)?\b|extractall|unpack_archive/;
/** The options that take code: node -e, python3 -c, perl -pe. */
const CODE_OPTION = /^(?:-\w*[ceEp]|--(?:eval|print))$/;
/** What git, gh and others open a file to edit with, and its value. */
const EDITOR_SET =
	/^(?:GIT_EDITOR|GIT_SEQUENCE_EDITOR|GH_EDITOR|VISUAL|EDITOR)=(.+)$/s;
/** Take code of their own as an argument, besides the interpreters. */
const TAKES_CODE = /^(?:psql|sqlite3|mysql|[gm]?awk|sed)$/;
/** The options that take a command, or code in another language. */
const COMMAND_OPTION = /^(?:-[ce]|--(?:command|eval|exec|run))$/;
// Of the programs in TAKES_TEXT, those that write files they are given.
const WRITES_OPTION = new Set(['bd', 'gh', 'git', 'glab', 'less']);
const OUTPUT = /^(?:-[ODo]$|--(?:output|dir|directory)(?:=|$))/;
/** The same for bd and less, which take -Ro file and -ofile too. */
const BUNDLED_OUTPUT =
	/^(?:-[A-Za-z]*?[Oo]|--(?:output|log-file|LOG-FILE)(?:=|$))/;
// GNU's long options can be shortened: --ou.
const SORT_OUTPUT = /^(?:-[A-Za-z]*?o|--o[a-z]*(?:=|$))/;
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
/** Change the files they are given, and put them where the last one says. */
const MOVES_FILES = new Set(['mv', 'ln']);
/** Take where from and where to by their place in the arguments. */
const COPIES = new Set(['cp', 'install', 'ln', 'mv', 'rsync', 'scp']);
/** Write only their last argument, or the directory an option names. */
const WRITES_LAST = new Set(['cp', 'install', 'rsync', 'scp']);
const ENDS_BY_NAME = new Set(['pkill', 'killall']);
/** Their options that take a value of their own. */
const ENDS_TAKES_VALUE = /^-[gGPstuU]$/;
/** A pattern that starts as their command lines do: /usr/bin/rex, tmux -L x. */
const NAMES_SERVER = /^\^?(?:\S*\/)?(?:tmux|rex)(?:[\s:$]|$)/;
/** tmux options, shortened or not, that end the sessions nobody watches. */
const ENDS_UNATTACHED = /^(?:des|exit-u)[\w-]*$/;
const SETS_OPTION = /^(?:set|setw|set-[ow][\w-]*)$/;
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
	surroundings: Surroundings,
): Promise<ApprovalVerdict> {
	const real = new Map<string, Promise<string>>();
	const once: ApprovalPolicy = {
		...policy,
		async realpath(target) {
			const found = real.get(target) ?? policy.realpath(target);
			real.set(target, found);
			return found;
		},
	};
	const links = new WrittenLinks(
		once,
		surroundings.cwd || !policy.worktree || MOVES.test(command)
			? null
			: [policy.worktree],
	);
	const verdict = await checkScript(command, once, links, surroundings);
	if (verdict.kind === 'hold' || links.none) return verdict;
	// Again, now that every link it can make is known, whichever runs first.
	await links.finish();
	return checkScript(command, once, links, surroundings);
}

async function checkScript(
	command: string,
	policy: ApprovalPolicy,
	links: WrittenLinks,
	{cwd, fed = false, whole = command, depth = 0}: Surroundings,
): Promise<ApprovalVerdict> {
	if (depth > MAX_NESTING)
		return hold('shells inside shells, too deep to read');
	const reading = invocationsOf(command, {
		cwd,
		fed,
		tempDir: policy.roots[0] ?? null,
	});
	if (reading.kind === 'unreadable')
		return hold(`it can't be read for certain: ${reading.reason}`);

	const subscript = reading.words.find(({source, spelled, values}) =>
		[source, spelled, ...(values ?? [])].some(text => runsSubscript(text)),
	);
	if (subscript)
		return hold(`${subscript.source} has a subscript that runs a command`);

	const arrays = [
		...reading.words.map(({source}) => source),
		...reading.invocations.flatMap(({assigns}) =>
			assigns.map(({name, value}) => `${name}=${value.source}`),
		),
	];
	for (const source of new Set(arrays)) {
		const verdict = await checkArray(source, policy, links, {whole, depth});
		if (verdict.kind === 'hold') return verdict;
	}

	const checked = new Set<string>();
	for (const invocation of reading.invocations) {
		// A loop runs the same command in the same state more than once.
		const seen = JSON.stringify(invocation);
		if (checked.has(seen)) continue;
		checked.add(seen);
		const verdict = await new Check(policy, links, invocation, {
			whole,
			depth,
		}).run();
		if (verdict.kind === 'hold') return verdict;
	}

	return approve;
}

/** Judges an array as a command, since strace "${a[@]}" runs it as one. */
async function checkArray(
	source: string,
	policy: ApprovalPolicy,
	links: WrittenLinks,
	{whole, depth}: {whole: string; depth: number},
): Promise<ApprovalVerdict> {
	const [, name, elements] = /^([A-Za-z_]\w*)\+?=\((.*)\)$/s.exec(source) ?? [];
	// {git,push} is a git push.
	const names = namesIn(elements?.replaceAll(/[{},]/g, ' ') ?? '');
	if (!elements || !names.some(each => runsWhenNamed(each))) return approve;
	// One that nothing else names, or could name, runs nothing.
	const command = unquoted(whole);
	const mentions = command.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
	if (mentions.length === 1 && !/\$\{[!(]/.test(command)) return approve;
	// Its line breaks end nothing, and a comment would hide what follows them.
	if (elements.includes('#'))
		return hold(`${source}, an array that can't be read`);
	return checkScript(elements.replaceAll('\n', ' '), policy, links, {
		cwd: null,
		whole,
		depth: depth + 1,
	});
}

class Check {
	private readonly cwd: Values;

	constructor(
		private readonly policy: ApprovalPolicy,
		private readonly links: WrittenLinks,
		private readonly invocation: Invocation,
		private readonly script: {whole: string; depth: number},
	) {
		this.cwd = invocation.cwd;
	}

	/** The same checks for a command that can run in any directory. */
	private get anywhere(): Check {
		return new Check(
			this.policy,
			this.links,
			{...this.invocation, cwd: null},
			this.script,
		);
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
		const moved = wrappers.some(word => MOVES_FIRST.test(word));
		const at: Check = moved ? this.anywhere : this;
		const wraps = words.slice(0, start).map(word => envScript(word));
		const verdict = await at.scripts(wraps.filter(script => script !== null));
		if (verdict.kind === 'hold') return verdict;
		const edited = await at.editors(words.slice(0, start + 1));
		if (edited.kind === 'hold') return edited;
		const program = words.slice(start);
		if (
			this.given(/^PAPPARDELLE_SPACE=/, wrappers.length).length > 0 &&
			startsPappardelle(program)
		)
			return hold('it runs Pappardelle as another space');
		// They join their words into a script: watch ls ';' rm x.
		if (
			program.length > 0 &&
			wrappers.some(word => /^(?:parallel|watch)$/.test(programName(word)))
		) {
			const verdict = await at.scripts([
				program.map(({spelled}) => spelled).join(' '),
			]);
			if (verdict.kind === 'hold') return verdict;
		}

		return at.program(
			wrappers.some(word => READS_INPUT.has(programName(word)))
				? [...withInput(program, placeholder(wrappers)), FROM_INPUT]
				: program,
		);
	}

	/** The editors it sets, each run on a file whose text the agent wrote. */
	private async editors(
		before: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		const {assigns, words} = this.invocation;
		const settings = [
			...assigns.map(({name, value}) => ({
				spelled: `${name}=${value.spelled}`,
				values: value.values?.map(each => `${name}=${each}`) ?? null,
			})),
			...(DECLARES.has(programName(before.at(-1)?.spelled ?? ''))
				? words
				: before),
		];
		for (const {spelled, values} of settings) {
			if (!values && EDITOR_SET.test(spelled))
				return hold("an editor that can't be read");
			for (const value of values ?? []) {
				const editor = EDITOR_SET.exec(value)?.[1];
				if (!editor) continue;
				const verdict = await this.editor(editor);
				if (verdict.kind === 'hold') return verdict;
			}
		}

		return approve;
	}

	/** An editor, run on a file whose text the agent wrote. */
	private async editor(editor: string): Promise<ApprovalVerdict> {
		// Its own shell gives it the file as $1.
		return /[$`<#]/.test(editor)
			? hold("an editor that can't be read")
			: this.scripts([edits(editor)], false);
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
		if (first.several && /[{*?]|\[./.test(first.spelled.replace('${…}/', '')))
			return hold("the program it runs can't be read");
		// watch 'cd /x; rm y' runs its argument as a script.
		if (/\s/.test(first.spelled.trim()))
			return this.scripts([spelled.join(' ')]);
		if (name === 'qkill') return hold(QKILL);
		if (movesBranch(spelled))
			return hold('it moves a branch on GitHub directly');
		if (runsItsInput(name, args, this.invocation.fed))
			return hold(`${name} runs a script from its input`);
		const [sourced] = ['source', '.'].includes(name) ? args : [];
		if (
			sourced &&
			(sourced.fromCommand ||
				(!sourced.values && (this.invocation.fed || this.invocation.reads)) ||
				(sourced.values ?? [sourced.spelled]).some(
					// -- and -p dir come before the file.
					value => value.startsWith('-') || STDIN.test(path.normalize(value)),
				))
		)
			return hold(`${name} runs a script made by another command`);

		const own = await this.ownRules(name, words, chain);
		if (own.kind === 'hold') return own;
		// GIT_WORK_TREE and GIT_DIR put its files somewhere else.
		const elsewhere = name === 'git' && GIT_ELSEWHERE.test(this.script.whole);
		// ln -s $X l is not ln -s l: the reading with $X there records it.
		if (
			!COPIES.has(name) ||
			this.invocation.dropped.every(({values}) => values)
		)
			await this.links.add(words, elsewhere ? null : this.runsIn);
		const written = await this.writes(filesWritten(name, args), name);
		return written.kind === 'hold' ? written : this.inner(name, words, chain);
	}

	/** The rules for the programs that have some of their own. */
	private async ownRules(
		name: string,
		words: readonly ExpandedWord[],
		chain: number,
	): Promise<ApprovalVerdict> {
		const args = words.slice(1);
		if (name === 'git') return this.git(words);
		if (TMUX.has(name)) return this.tmux(name, words);
		if (name === 'rex') return this.rex(args);
		if (DELETES.has(name)) return this.deletes(name, args);
		if (ENDS_BY_NAME.has(name)) return this.endsByName(name, args);
		const readScript = SCRIPT_READERS.get(name);
		if (readScript)
			return this.ownScript(
				name,
				// $'…' is read as what it stands for.
				readScript(
					args.map(word => ({...word, spelled: mayRead(word)[0] ?? ''})),
				),
			);
		if (name === 'gh') return this.gh(args);
		if (name === 'find') return this.finds(args, chain);
		if (EDITORS.has(name))
			// :!cmd runs cmd.
			return this.anywhere.scripts(
				args.flatMap(({spelled}) => spelled.split('!').slice(1)),
			);
		return name === 'gio' && args[0]?.spelled === 'trash'
			? this.deletes('gio trash', args.slice(1))
			: approve;
	}

	/** What the script given to awk, sed or sqlite3 runs and writes. */
	private async ownScript(
		name: string,
		{runs, writes, read}: ScriptActions,
	): Promise<ApprovalVerdict> {
		// sed $X f is not sed f: the reading with $X there is judged too.
		if (!read && this.invocation.dropped.every(({values}) => values))
			return hold(`a ${name} script that can't be read`);
		// print | "sh" gives the command its input.
		const ran = await this.scripts(runs, true);
		if (ran.kind === 'hold') return ran;
		return this.writes(
			writes.map(file => ({
				...HERE,
				source: file,
				spelled: file,
				values: file.includes('$') ? null : [file],
			})),
			name,
		);
	}

	/** gh config set editor x, which gh opens the text it is given with. */
	private async gh(args: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const spelled = args.map(word => word.spelled);
		const at = spelled.indexOf('editor');
		const editor = at === -1 ? undefined : spelled[at + 1];
		return editor && /^config set\b/.test(spelled.join(' '))
			? this.editor(editor)
			: approve;
	}

	/** pkill tmux ends every session on the machine. */
	private endsByName(
		name: string,
		args: readonly ExpandedWord[],
	): ApprovalVerdict {
		const spelled = args.map(word => word.spelled);
		const whole = spelled.some(word => /^(?:-[a-z]*f|--full$)/.test(word));
		const patterns = args
			.filter((_, index) => !ENDS_TAKES_VALUE.test(spelled[index - 1] ?? ''))
			.flatMap(({values, spelled}) => values ?? [spelled])
			.filter(
				pattern =>
					!pattern.startsWith('-') &&
					// tmux -S /tmp/q-a/s is QA's own.
					!this.policy.roots.some(root => pattern.includes(root)),
			);
		const found = patterns.find(
			pattern =>
				NAMES_SERVER.test(pattern) ||
				// killall takes a name, and pkill -f a pattern for the command line.
				(name === 'pkill' &&
					matchesAny(pattern, [
						'tmux',
						'rex',
						...(whole ? [] : ['tmux: server']),
					])),
		);
		return found
			? hold(`${name} ${found} ends the user's tmux or Rex sessions`)
			: approve;
	}

	private async git(words: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const spelled = words.map(word => word.spelled);
		for (const from of this.cwd ?? [null]) {
			const pushed = pushToMain(spelled, this.policy, from);
			if (pushed) return hold(pushed);
		}

		const rest = gitSubcommand(spelled);
		const [sub = ''] = rest;
		const [subWord, actionWord] = words.slice(words.length - rest.length);
		const subs = subWord?.values;
		if (
			rest.length > 0 &&
			(!subs || (subs.length > 1 && subs.some(each => GIT_CHECKED.test(each))))
		)
			return hold("a git command that can't be read");
		const shared = SHARED_GIT[sub];
		if (shared && actionWord) {
			const {values, source} = actionWord;
			if (!values || values.some(value => shared.has(value)))
				return hold(`git ${sub} ${source} reaches state every space shares`);
		}
		if (sub === 'push') {
			if (GIT_ELSEWHERE.test(this.script.whole))
				return hold("a push from another repository's git directory");
			// A='origin main'; git push $A is a push to main in bash.
			const unread = words.find(word => word.several);
			if (unread)
				return hold(`a push with ${unread.source}, which can't be read`);
			for (const from of gitDirectory(words, this.cwd) ?? []) {
				const link = await this.links.reach(from, true, {named: true});
				if (link)
					return hold(
						`a push through ${link}, which the command may make a link`,
					);
			}
		}

		if (discards(rest)) {
			const from = gitDirectory(words, this.cwd);
			if (
				!from ||
				GIT_ELSEWHERE.test(this.script.whole) ||
				!(await this.allInside(from))
			)
				return hold(
					`git ${sub} in a directory that can't be placed inside the space`,
				);
		}

		return this.anywhere.scripts(gitScripts(spelled, rest));
	}

	/** Whether a program is a file an agent could have put there: ./bd. */
	private isLocal(program: string): boolean {
		const {worktree, roots} = this.policy;
		return (
			program.includes('/') &&
			(!program.startsWith('/') ||
				[...(worktree ? [`${worktree}/`] : []), ...roots].some(root =>
					program.startsWith(root),
				))
		);
	}

	private async scripts(
		scripts: readonly string[],
		fed = this.invocation.fed,
	): Promise<ApprovalVerdict> {
		for (const script of scripts) {
			const verdict = await checkScript(script, this.policy, this.links, {
				cwd: this.cwd,
				fed,
				whole: this.script.whole,
				depth: this.script.depth + 1,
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
			const scripts = words[at] ? scriptsIn(words[at]) : null;
			if (scripts === null)
				return hold(`${name} -c runs a script that can't be read`);
			// bash -T -c '…' runs a DEBUG trap in subshells too.
			const options = spelled.slice(1, at).join(' ');
			return (/(?:^|\s)-\w*T|functrace|extdebug/.test(options) ||
				/\b(?:SHELL|BASH)OPTS=/.test(this.script.whole)) &&
				scripts.some(script => /\btrap\b/.test(script))
				? hold(`${name} runs a trap in subshells too`)
				: this.scripts(scripts);
		}

		if (takesText(name, spelled) && !this.isLocal(spelled[0]!)) return approve;
		if (
			spelled.some(
				(word, index) => word === 'holds' && spelled[index + 1] === 'approve',
			)
		)
			return hold('holds approve, which only the chef runs');
		// tmux -c, uv --directory: programs that run another can move it first.
		const {anywhere} = this;
		// qenv NAME tmux … was checked as that tmux.
		const from = name === 'qenv' && spelled[2] === 'tmux' ? 3 : 1;
		const texts = words.flatMap((word, index) =>
			(index < from ? [] : mayRead(word)).map(text => ({
				index,
				text,
				rest: [
					{...word, spelled: text, values: [text]},
					...words.slice(index + 1),
				],
			})),
		);
		for (const {index, text, rest} of texts) {
			const isCode =
				CODE_OPTION.test(spelled[index - 1] ?? '') || /^-[ceE]./.test(text);
			if (isCode && CODE_LINKS.test(text)) this.links.addAnywhere();
			const isScript = /\s/.test(text.trim());
			const named = programName(text);
			if (isScript) {
				const code =
					TAKES_CODE.test(name) ||
					(RUNS_INPUT.test(name) && !name.endsWith('sh'));
				const names = code ? [named] : namesIn(text);
				const option = spelled[index - 1] ?? '';
				const runs =
					names.some(each => runsWhenNamed(each)) ||
					(!code && COMMAND_OPTION.test(option) && isShellCode(text));
				if (!runs && !names.some(each => makesLinks(each) && !WORDS.has(each)))
					continue;
				const verdict = await anywhere.scripts([text]);
				if (verdict.kind === 'approve') continue;
				if (runs) return verdict;
				// Text such as "won't mv files", or a script that can't be read.
				this.links.addIn(null);
			} else if (
				(runsWhenNamed(named) || isPappardelle(named)) &&
				// A script of its own that wraps rex gives it a server.
				!(named === 'rex' && this.isLocal(spelled[0]!))
			) {
				const verdict = await anywhere.program(rest, chain + 1);
				// That read the words after it too, unless they are its text.
				if (verdict.kind === 'hold' || !TAKES_TEXT.has(named)) return verdict;
			} else if (
				makesLinks(named) &&
				!WORDS.has(named) &&
				index < words.length - 1
			) {
				await this.links.add(rest, null);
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
		// What each word can be: c=send-keys on one branch, c=ls on another.
		const candidates = args.map(word => word.values ?? [word.spelled]);
		const at = candidates.findIndex(
			(values, index) =>
				values.some(value => KILL.test(value) || TYPES_INTO.test(value)) ||
				setsUnattached(candidates, index),
		);
		// status-right '#(cmd)' runs cmd.
		if (
			candidates
				.flat()
				.some(value => TMUX_RUNS.test(value) || value.includes('#('))
		)
			return hold('a tmux command that runs a shell command');
		const {sockets, command} = tmuxOptions(args);
		const commands = [
			command,
			// tmux ls $s $c: $s may be the ; before $c.
			...args.filter(
				({source, values, several}, index) =>
					(index > 0 && mayEndCommand(args[index - 1]!)) ||
					(!values && several && source.includes(';')),
			),
		];
		const unread =
			name === 'tmux' && commands.some(word => word && !word.values);
		if (at === -1 && !unread) return approve;
		const acts = at === -1 ? "a tmux command that can't be read" : spelled[at]!;
		// $A or {-S,/x} before the command can name another socket.
		if (args.slice(0, Math.max(at, 0)).some(word => word.several))
			return hold(`${acts} on a socket that can't be read`);
		const isolated =
			sockets.length === 0
				? name !== 'tmux'
				: await this.isolated(sockets.at(-1)!);
		return isolated ? approve : hold(`${acts} outside an isolated socket`);
	}

	/** Typing into a Rex server or ending what runs there, as for tmux. */
	private async rex(words: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const end = words.findIndex(({spelled}) => spelled === '--');
		const args = end === -1 ? words : words.slice(0, end);
		const spelled = args.map(word => word.spelled);
		if (spelled.some(word => /^(?:-h|--help)$/.test(word))) return approve;
		const operands = args.filter(
			(word, index) =>
				!word.spelled.startsWith('-') &&
				!REX_TAKES_VALUE.test(spelled[index - 1] ?? ''),
		);
		const [verb, noun] = operands;
		const verbs = (verb?.values ?? []).flatMap(value =>
			(REX_GROUPS.has(value) && noun ? (noun.values ?? [null]) : ['']).map(
				each => each !== null && `${value} ${each}`.trim(),
			),
		);
		const acts = verbs.find(each => each && REX_ACTS.test(each));
		if (!acts && (!verb || verb.values) && !verbs.includes(false))
			return approve;
		return (await this.hasOwnRex(args))
			? approve
			: hold(
					`${acts ? `rex ${acts}` : "a rex command that can't be read"} outside an isolated server`,
				);
	}

	/**
	 * Whether rex runs on a server in a temporary directory: the one named, or
	 * the one of the home or runtime directory it is given. Else whether the
	 * script moves it there, or sources a file, which may.
	 */
	private async hasOwnRex(args: readonly ExpandedWord[]): Promise<boolean> {
		const named = [
			...this.given(/^REX_SERVER=/),
			...valuesAfter(args, /^(?:-\w*S|--server(?:=|$))/).map(
				({values}) => values,
			),
		];
		const places =
			named.length > 0
				? named.slice(-1)
				: this.given(/^(?:XDG_RUNTIME_DIR|HOME)=/);
		if (places.length === 0 || (named.length === 0 && places.includes(null)))
			return MOVES_REX.test(this.script.whole);
		for (const place of places.flat())
			if (place === null || !(await this.isTemporary(rexSocket(place))))
				return false;
		return true;
	}

	/** What A=1 x and env A=1 x set a variable to, in the words up to `end`. */
	private given(name: RegExp, end?: number): Values[] {
		const {assigns} = this.invocation;
		const words = this.invocation.words.slice(0, end);
		return [
			...assigns
				.filter(assign => name.test(`${assign.name}=`))
				.map(({value}) => value.values),
			...valuesAfter(words, name).map(({values}) => values),
		];
	}

	private async isTemporary(target: string): Promise<boolean> {
		const {roots, reserved} = this.policy;
		return (
			!mayClimb(target) &&
			roots.some(root => target.startsWith(root)) &&
			!reserved.some(root => target.startsWith(root)) &&
			(await this.links.reach(target, true)) === null
		);
	}

	/** Whether every value of a socket is under a /tmp/q-* directory. */
	private async isolated(sockets: Values): Promise<boolean> {
		if (!sockets) return false;
		for (const socket of sockets) {
			if (!(await isIsolatedSocket(socket, this.policy))) return false;
			if (await this.links.reach(socket, true)) return false;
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
		// rm -rf $D deletes nothing when D is empty.
		if (targets.length === 0)
			return this.invocation.dropped.length > 0
				? approve
				: hold(`${what} with no target`);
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
			if (globsThroughLinks(target))
				return hold(
					`${what} of ${source}, a glob that can pass through a link`,
				);
			// rm deletes a link itself, but shred writes over what it leads to.
			const followLast = entersLink(target) || what === 'shred';
			const place = await placeOf(target, this.policy, {followLast});
			if (place.kind === 'hold') return hold(`${what}: ${place.reason}`);
			const link = await this.links.reach(target, followLast);
			if (link)
				return hold(
					`${what} of ${source} through ${link}, which the command may make a link`,
				);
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

	private async finds(
		args: readonly ExpandedWord[],
		chain: number,
	): Promise<ApprovalVerdict> {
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
		// {} is anything under a start, which may be the whole worktree.
		const deletes: string[] = [];
		// -name '*.pyc', but not ! -path './.git/*' or -path ./.git -prune.
		const patterns = args.filter(
			(word, index) =>
				namesAgentConfig(word.spelled) &&
				index >= from + given.length &&
				!/^(?:!|-not)$/.test(spelled[index - 2] ?? '') &&
				spelled[index + 1] !== '-prune',
		);
		for (const {command, inPlace} of findCommands(args)) {
			// A script, such as sh -c's, is read as one below.
			const names = command.map(({spelled}) =>
				/\s/.test(spelled.trim()) ? '' : programName(spelled),
			);
			// Behind any wrapper: -exec nice rm {} +.
			const at = takesText(names[0] ?? '', names)
				? -1
				: names.findIndex(name => DELETES.has(name));
			if (at === -1) {
				const from: Check = inPlace ? this : this.anywhere;
				// {} may be a link, or in any directory under a start.
				const links = names.findIndex(name => makesLinks(name));
				if (links !== -1)
					await this.links.add(
						command
							.slice(links)
							.map(word =>
								word.spelled.includes('{}') ? {...word, values: null} : word,
							),
						from.runsIn,
					);
				for (const found of [
					...starts.map(start => ({at: from, word: start})),
					...patterns.map(pattern => ({at: this.anywhere, word: pattern})),
				]) {
					const verdict = await found.at.program(
						withInput(command, '{}', found.word),
						chain + 1,
					);
					if (verdict.kind === 'hold') return verdict;
				}

				continue;
			}

			deletes.push(names[at]!);
			const others = command
				.slice(at + 1)
				.filter(({spelled}) => spelled !== '{}' && !spelled.startsWith('-'));
			if (others.length === 0) continue;
			const verdict = await this.anywhere.deletes(names[at]!, others);
			if (verdict.kind === 'hold') return verdict;
		}

		const isDelete = spelled.includes('-delete');
		if (!isDelete && deletes.length === 0) return approve;
		if (spelled.some(word => /^-(?:L|H|follow|files0-from)$/.test(word)))
			return hold(
				'a find that deletes and follows links or reads its paths from a file',
			);
		if (patterns[0])
			return hold(
				`a find that deletes ${patterns[0].source}, agent configuration`,
			);
		for (const start of starts) {
			if (isDelete) {
				const verdict = await this.target('find -delete', start);
				if (verdict.kind === 'hold') return verdict;
			}

			const paths = start.values && this.absolute(start.values);
			if (deletes.length > 0 && !(paths && (await this.allInside(paths))))
				return hold(
					`find -exec ${deletes[0]} under ${start.source}, which can't be placed inside the space`,
				);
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
			if (await this.links.reach(target, entersLink(target))) return false;
		}

		return true;
	}

	/** Holds when one of `words` is agent configuration in the checkout. */
	private async writes(
		words: readonly ExpandedWord[],
		what: string,
	): Promise<ApprovalVerdict> {
		const checkout = this.policy.worktree ?? this.policy.mainRoot;
		const roots = [checkout, await resolveReal(checkout, this.policy)];
		for (const {spelled, values, source} of words) {
			const held = hold(`${what} writes ${source}, agent configuration`);
			if (!values) {
				// What follows the last expansion is the path inside what it names.
				if (
					namesAgentConfig(spelled.replace(/^.*[$)}][^/]*\/+/, '')) ||
					(spelled.startsWith('~/') && isOthersConfig(spelled.slice(1)))
				)
					return held;
				continue;
			}

			for (const value of values) {
				if (value === '') continue;
				const targets = this.absolute([value]);
				if (!targets && namesAgentConfig(value)) return held;
				for (const target of targets ?? []) {
					if (this.isUserConfig(target)) return held;
					if (await this.isAgentConfig(target, roots)) return held;
				}
				const placed = this.runsIn?.map(from =>
					value.startsWith('/') ? value : `${from}/${value}`,
				);
				for (const target of placed ?? [value])
					if (await this.linkedToAgentConfig(target, roots, what)) return held;
			}
		}

		return approve;
	}

	/** Where the links a program makes are placed from. */
	private get runsIn(): Values {
		return this.cwd ?? this.links.start;
	}

	/** Whether a link the command makes can lead a write to agent config. */
	private async linkedToAgentConfig(
		target: string,
		roots: readonly string[],
		what: string,
	): Promise<boolean> {
		// A link to a link adds where that one leads.
		const paths = new Set([target]);
		for (const each of paths) {
			if (paths.size > MAX_LINKS) return true;
			for (const link of await this.links.passed(each, true)) {
				const {at, rest, to} = link;
				if (to === null) {
					// As for a write to $X/rest.
					if (rest && namesAgentConfig(rest)) return true;
					continue;
				}

				const led = to.startsWith('/')
					? path.posix.join(to, rest)
					: path.posix.join(path.posix.dirname(at), to, rest);
				if (
					led.startsWith('/')
						? (what !== 'ln' &&
								HOME_CONFIG.test(led) &&
								!this.policy.roots.some(root => led.startsWith(root))) ||
							(await this.isAgentConfig(led, roots))
						: namesAgentConfig(led.replace(/^(?:\.\.\/)+/, ''))
				)
					return true;
				paths.add(led);
			}
		}

		return false;
	}

	/** Whether it is a config file outside the space, not a script that ends so. */
	private isUserConfig(target: string): boolean {
		return (
			isOthersConfig(target) &&
			!this.policy.roots.some(root => target.startsWith(root))
		);
	}

	private async isAgentConfig(
		target: string,
		roots: readonly string[],
	): Promise<boolean> {
		const absolute = path.posix.normalize(target);
		// Through a link such as c -> .claude, the real path is written.
		return [absolute, await resolveReal(absolute, this.policy)].some(where => {
			const relative = roots
				.map(root => below(where, root))
				.find(inside => inside !== null);
			return (
				Boolean(relative) && mayBeAgentConfig(relative!.replace(/\/+$/, ''))
			);
		});
	}
}

/** Settings whose value git runs as a command. */
const GIT_RUNS =
	/^(?:core\.(?:pager|sshcommand|askpass|fsmonitor)|pager\..+|diff\.external|.+\.(?:cmd|textconv|clean|smudge|process|driver|helper))$/i;
/** The subcommands that have rules of their own. */
const GIT_CHECKED =
	/^(?:push|stash|worktree|config|rebase|bisect|submodule|clean|reset)$/;
/** The options that name a program git runs, by subcommand. */
const GIT_PROGRAMS: ReadonlyMap<string, readonly string[]> = new Map([
	['archive', ['--exec']],
	['clone', ['--upload-pack', '-u']],
	['difftool', ['--extcmd', '-x']],
	['fetch', ['--upload-pack']],
	['ls-remote', ['--upload-pack', '--exec']],
	['pull', ['--upload-pack']],
	['push', ['--receive-pack', '--exec']],
]);

/** Whether git deletes or overwrites files that no commit has. */
const discards = ([sub, ...args]: readonly string[]): boolean =>
	(sub === 'clean' &&
		!args.some(word => /^(?:-[dfiqxX]*n\w*|--dr[a-z-]*)$/.test(word))) ||
	(sub === 'reset' && args.some(word => word.startsWith('--ha')));

/** The programs git is told to run: --extcmd=x, -x x, or --ext x. */
function gitPrograms([sub = '', ...args]: readonly string[]): string[] {
	const options = GIT_PROGRAMS.get(sub) ?? [];
	return args.flatMap((word, index) => {
		const [, name = '', value] =
			/^(--[a-z-]+|-[a-z])(?:=?(.+))?$/s.exec(word) ?? [];
		// git takes any start of a long option that only one has.
		return name !== '' &&
			options.some(option =>
				name.length > 2 ? option.startsWith(name) : option === name,
			)
			? [value ?? args[index + 1] ?? '']
			: [];
	});
}

/** The commands git runs from a setting, an alias or rebase's --exec. */
function gitScripts(
	spelled: readonly string[],
	subcommand: readonly string[],
): string[] {
	const [sub = '', ...args] = subcommand;
	const before = spelled.slice(0, spelled.length - subcommand.length);
	const settings =
		sub === 'config'
			? args.map((word, index) => `${args[index - 1] ?? ''}=${word}`)
			: before;
	const kept = settings.flatMap(setting => {
		const [, name, value] = /^([^=]*)=(.*)$/s.exec(setting) ?? [];
		if (!name || !value) return [];
		if (value.startsWith('!')) return [value.slice(1)];
		if (/editor$/i.test(name)) return [edits(value)];
		return GIT_RUNS.test(name) ? [value] : [];
	});
	const attached =
		sub === 'rebase'
			? args.flatMap(
					word => /^(?:--exec=|-[a-z]*x)(.+)$/s.exec(word)?.[1] ?? [],
				)
			: [];
	return [...kept, ...attached, ...gitPrograms(subcommand)];
}

/** An editor as git runs it, on a file that holds text the agent wrote. */
const edits = (editor: string): string => `${editor} /dev/stdin`;

/** The path of a rex server given as unix:///x. */
const rexSocket = (server: string): string => server.replace(/^unix:\/\//, '');

/** The word xargs or parallel puts its input in place of. */
function placeholder(wrappers: readonly string[]): string {
	for (const [index, word] of wrappers.entries()) {
		const given = /^(?:-[0rtpx]*[Ii]|--replace=?)(.*)$/.exec(word)?.[1];
		if (given) return given;
		if (/^-[0rtpx]*I$/.test(word)) return wrappers[index + 1] ?? '{}';
	}

	return '{}';
}

/** `words` with `mark` standing for what a program reads or finds. */
const withInput = (
	words: readonly ExpandedWord[],
	mark: string,
	input = FROM_INPUT,
): ExpandedWord[] =>
	words.map(word => {
		if (word.spelled === mark) return input;
		if (!word.spelled.includes(mark)) return word;
		const spelled = word.spelled.replaceAll(mark, FROM_INPUT.spelled);
		return {...word, spelled, values: null, several: true};
	});

/** What each -exec and -ok runs, and whether where find does: not -execdir. */
function findCommands(
	args: readonly ExpandedWord[],
): Array<{command: ExpandedWord[]; inPlace: boolean}> {
	return args.flatMap((word, index) => {
		if (!/^-(?:exec|ok)(?:dir)?$/.test(word.spelled)) return [];
		const rest = args.slice(index + 1);
		const end = rest.findIndex(({spelled}) => /^[;+]$/.test(spelled));
		return [
			{
				command: end === -1 ? rest : rest.slice(0, end),
				inPlace: !word.spelled.endsWith('dir'),
			},
		];
	});
}

/** Where a file copied into a directory lands. */
function landing(file: ExpandedWord, directory: ExpandedWord): ExpandedWord {
	const into = (left: string, right: string) =>
		`${left}/${path.posix.basename(right)}`;
	return {
		...file,
		spelled: into(directory.spelled, file.spelled),
		values:
			directory.values &&
			file.values &&
			directory.values.flatMap(left =>
				file.values!.map(right => into(left, right)),
			),
	};
}

/** The words that can name a file a program writes. */
function filesWritten(
	name: string,
	args: readonly ExpandedWord[],
): readonly ExpandedWord[] {
	if (DELETES.has(name)) return [];
	if (name === 'find')
		return args.filter((_, index) =>
			/^-f(?:print0?|printf|ls)$/.test(args[index - 1]?.spelled ?? ''),
		);
	const operands = args.filter(({spelled}) => !spelled.startsWith('-'));
	if (WRITES_OPTION.has(name)) {
		const outputs = valuesAfter(
			args,
			name === 'bd' || name === 'less' ? BUNDLED_OUTPUT : OUTPUT,
		);
		if (name !== 'git') return outputs;
		const at = operands.findIndex(({spelled}) =>
			/^(?:mv|checkout|restore)$/.test(spelled),
		);
		if (at === -1) return outputs;
		const files = operands.slice(at + 1);
		return operands[at]!.spelled === 'mv'
			? [...outputs, ...filesWritten('mv', files)]
			: [...outputs, ...files];
	}

	const options = args.flatMap(word => optionValues(word));
	const inPlace = args.some(({spelled}) => WRITES_IN_PLACE.test(spelled));
	if (READERS.has(name) && !inPlace) {
		return [
			// sed 'w file' and awk '{print > "file"}'
			...args
				.filter(({spelled}) => /\s/.test(spelled))
				.flatMap(word => scriptWords(word)),
			...valuesAfter(args, name === 'sort' ? SORT_OUTPUT : /^(?:-o|--output)$/),
			...(name === 'sort' ? options : []),
		];
	}

	if (TAKES_TEXT.has(name) && name !== 'yq') return [];
	if (WRITES_LAST.has(name) || MOVES_FILES.has(name)) {
		// cp -rt dir file, but rsync's t keeps times.
		const into =
			name !== 'rsync' && name !== 'scp'
				? args.findIndex(({spelled}) =>
						/^(?:-[A-Za-z]*t|--t[\w-]*)$/.test(spelled),
					)
				: -1;
		const named = args.find(({spelled}) => /^--t[\w-]*=/.test(spelled));
		const [target] = named
			? optionValues(named)
			: into === -1
				? operands.slice(-1)
				: args.slice(into + 1, into + 2);
		return target
			? [
					target,
					...(MOVES_FILES.has(name) ? operands : []),
					...options,
					...operands
						.filter(operand => operand !== target)
						.map(operand => landing(operand, target)),
				]
			: options;
	}

	if (name === 'tar') {
		// It writes names of its own where it runs.
		return extracts(args) ? [...operands, ...options, HERE] : options;
	}

	return [
		...operands,
		...options,
		...(name === 'patch' ? [HERE] : []),
		...(EDITORS.has(name) ? args.flatMap(word => scriptWords(word)) : []),
	];
}

// env -C dir and the like run the command somewhere else, and systemd-run
// starts it outside the shell's directory.
const MOVES_FIRST =
	/^(?:-\w*C|--(?:chdir|cwd|dir|wd|working-directory)|(?:.*\/)?systemd-run$)/;

/** isAgentConfig for a path whose first part may be a glob, such as .c*. */
function mayBeAgentConfig(relative: string): boolean {
	const [first = '', ...rest] = relative.split('/');
	// A glob matches a leading dot only by naming it.
	if (!/^\..*[*?[]/.test(first)) return isAgentConfig(relative);
	const glob = new Bun.Glob(first);
	return ['.claude', '.codex', '.git', '.mcp.json'].some(
		name => glob.match(name) && isAgentConfig([name, ...rest].join('/')),
	);
}

/** Link makers that are more often only a word: npm version patch. */
const WORDS = new Set(['link', 'patch', 'rename']);

/** Agent configuration in a home directory: ~/.claude/settings.json. */
const HOME_CONFIG =
	/\/(?:\.claude(?:\/settings[^/]*\.json)?|\.codex(?:\/.*)?|\.mcp\.json)$/i;

/** The files there that decide what an agent may do. */
const USER_CONFIG =
	/^[^\n;]*\/(?:\.claude\/settings[^/]*\.json|\.codex\/[^/]*\.(?:json|toml)|\.mcp\.json)$/i;

/** Git's own files in any checkout, but not https://x/.git/config or code. */
const GIT_FILE = /^(?!.*:\/\/)[^\n;()]*\/\.git\/(?!.*\.lock$)./i;

/** Whether a file outside the space decides what an agent or git runs. */
const isOthersConfig = (target: string): boolean =>
	USER_CONFIG.test(target) || GIT_FILE.test(target);

/** The same for a path from a directory that isn't known. */
const namesAgentConfig = (relative: string): boolean =>
	mayBeAgentConfig(relative) || /^settings[\w.*-]*\.json$/.test(relative);

const namesIn = (script: string): string[] =>
	script.split(/[\s;&|()`]+/).map(each => programName(each));

/** What a word may be: $'…' and ${X:-…} are only known as written. */
const mayRead = ({
	source,
	spelled,
	values,
	fromCommand,
}: ExpandedWord): readonly string[] =>
	values ??
	(/\$'|\$\{\w+:?[-=+]/.test(source) && !fromCommand
		? [
				unescaped(source)
					.replaceAll(/\$\{\w+:?[-=+]([^}]*)\}/g, '$1')
					.replaceAll(/^"|"$/g, ''),
			]
		: [spelled]);

/** Whether a program is worth checking wherever an argument names it. */
const runsWhenNamed = (name: string) =>
	DELETES.has(name) ||
	TMUX.has(name) ||
	SHELL.test(name) ||
	[
		'find',
		'gh',
		'git',
		'pappardelle',
		'qkill',
		'rex',
		'rsync',
		'scp',
		'ssh',
	].includes(name) ||
	namesHardStop(name);

function takesText(name: string, spelled: readonly string[]): boolean {
	// mise install helm, npm rm x and docker rm x name no program.
	if (name === 'mise') return !/^(?:x|exec|run|r)$/.test(spelled[1] ?? '');
	if (/^(?:npm|pnpm|yarn|bun|docker|podman)$/.test(name))
		return spelled[1] === 'rm';
	// find() checked what it runs.
	if (name === 'find') return true;
	if (!TAKES_TEXT.has(name)) return false;
	// pappardelle companion run, git bisect run, git submodule foreach and git
	// rebase -x run a command.
	return !(
		['git', 'pappardelle'].includes(name) &&
		spelled.some(word =>
			/^(?:run|foreach|-[a-z]*x|--exec.*|filter-branch)$/.test(word),
		)
	);
}

/** Whether the words are pappardelle …, or bun run source/cli.tsx …. */
function startsPappardelle(words: readonly ExpandedWord[]): boolean {
	const names = words.map(({spelled}) => programName(spelled));
	const program =
		names[0] === 'bun'
			? names.slice(1).find(name => !/^(?:-.*|run)$/.test(name))
			: names[0];
	return program !== undefined && isPappardelle(program);
}

/** Whether a text starts with a known word and the shell can read it. */
const isShellCode = (text: string): boolean =>
	!text.trimStart().startsWith('$') &&
	invocationsOf(text, {cwd: null, tempDir: null}).kind !== 'unreadable';

/** Whether a pattern matches one of `names`. */
function matchesAny(pattern: string, names: readonly string[]): boolean {
	try {
		const expression = new RegExp(pattern);
		return names.some(name => expression.test(name));
	} catch {
		return false;
	}
}

/** Whether the word at `index` is such an option, being turned on. */
function setsUnattached(
	candidates: ReadonlyArray<readonly string[]>,
	index: number,
): boolean {
	if (!candidates[index]!.some(value => ENDS_UNATTACHED.test(value)))
		return false;
	// set -g -t x option on
	const command = candidates.slice(0, index).findLast((values, at, before) => {
		const isTarget = before[at - 1]?.some(value => /^-\w*t$/.test(value));
		return !isTarget && !values.every(value => value.startsWith('-'));
	});
	return (
		Boolean(command?.some(value => SETS_OPTION.test(value))) &&
		!candidates[index + 1]?.every(value => value === 'off')
	);
}

const mayEndCommand = ({values}: ExpandedWord): boolean =>
	!values || values.some(value => value.endsWith(';'));

const STDIN = /^(?:-|\/dev\/(?:stdin|fd\/.*)|\/proc\/.*)$/;
/** The options that take a value, by interpreter. */
const TAKES_VALUE: ReadonlyArray<readonly [program: RegExp, option: RegExp]> = [
	[/sh$/, /^[-+]\w*[oO]$/],
	[/^python/, /^-[WX]$/],
	[/^(?:perl|ruby)$/, /^-I$/],
	[
		/^(?:node|bun|deno)$/,
		/^(?:-r|--(?:input-type|import|require|preload|loader|env-file))$/,
	],
];

/** Whether an interpreter's program is its input or another command's. */
function runsItsInput(
	name: string,
	args: readonly ExpandedWord[],
	fed: boolean,
): boolean {
	if (EDITORS.has(name)) return fed;
	if (fed && runsItsJobs(name, args)) return true;
	if (!RUNS_INPUT.test(name)) return false;
	const shell = SHELL.test(name);
	const takesValue = TAKES_VALUE.find(([program]) => program.test(name))?.[1];
	const spelled = args.map(word => word.spelled);
	if (shell && shellScriptAt([name, ...spelled]) !== null) return false;
	const at = spelled.findIndex(
		(word, index) =>
			!/^[-+]./.test(word) && !takesValue?.test(spelled[index - 1] ?? ''),
	);
	const script = spelled[at];
	// bash $OPTS may be bash -s, which runs its input.
	const options = at === -1 ? spelled : spelled.slice(0, at);
	if (
		fed &&
		(shell || !options.some(word => CODE_OPTION.test(word))) &&
		args.slice(0, at + 1).some(word => mayBeOption(word))
	)
		return true;
	if (script?.startsWith('<(')) return true;
	// /dev/std?n and /dev//stdin are the input too.
	if (script && (STDIN.test(script) || /^\/+(?:\.\/+)*dev\//.test(script)))
		return true;
	return (
		fed && (at === -1 || (shell && options.some(word => /^-\w*s/.test(word))))
	);
}

/** Whether at, batch, crontab or make takes the commands it runs from its input. */
function runsItsJobs(name: string, args: readonly ExpandedWord[]): boolean {
	const spelled = args.map(word => word.spelled);
	if (name === 'at' || name === 'batch')
		return !spelled.some(word => /^-[cdflrV]/.test(word));
	if (name === 'crontab')
		return (
			!spelled.some(word => /^-[lreV]/.test(word)) &&
			spelled.every(
				(word, index) =>
					word.startsWith('-') ||
					/^-u$/.test(spelled[index - 1] ?? '') ||
					STDIN.test(word),
			)
		);
	return (
		/^g?make$/.test(name) &&
		valuesAfter(args, /^(?:-[A-Za-z]*f|--(?:file|makefile)(?:=|$))/).some(
			({spelled}) => STDIN.test(spelled),
		)
	);
}

/** Whether a word that isn't known may be an option, or name the input. */
const mayBeOption = ({spelled, values, several}: ExpandedWord): boolean =>
	// "$DIR/x.sh" is a file.
	(!values && (several || !/\/[\w-]+\.\w+$/.test(spelled))) ||
	(values !== null &&
		values.length > 1 &&
		values.some(value => /^(?:[-+]|$)/.test(value) || STDIN.test(value)));

/** The words of a script in an argument, such as sed's or vim's. */
const scriptWords = (word: ExpandedWord): ExpandedWord[] =>
	word.spelled
		// vim's w!file is a write too.
		.split(/[\s"'{}();|]+|\bw(?:rite)?!/)
		// .* is a pattern there, not a glob.
		.filter(spelled => !/[*?[]/.test(spelled))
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

/**
 * tmux's own options as getopt reads them: what each -S names (-S x, -Sx,
 * -uSx), and the command after them.
 */
function tmuxOptions(args: readonly ExpandedWord[]): {
	sockets: Values[];
	command: ExpandedWord | undefined;
} {
	const sockets: Values[] = [];
	let index = 0;
	for (; index < args.length; index++) {
		const {spelled, values} = args[index]!;
		if (spelled === '--') index++;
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

	return {sockets, command: args[index]};
}
