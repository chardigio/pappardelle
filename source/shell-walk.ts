// Follows a parsed shell command the way the shell runs it, to say which
// commands it can run and what each word, variable and directory can be by
// then. A value is every string it may be, or null where that isn't known.
// Where paths meet (a branch that may not run, a loop, a pipe) the values of
// each are kept, so what is known holds whichever way the command goes.

import path from 'node:path';
import {
	DECLARES,
	parseShell,
	scriptsOf,
	UnreadableShell,
	type Assignment,
	type Redirect,
	type Script,
	type ShellFunction,
	type ShellNode,
	type SimpleCommand,
	type Word,
	type WordPart,
} from './shell-parser.ts';

/** Every string something can be; null when it can be anything. */
export type Values = readonly string[] | null;

/** A word as the shell expands it when the command runs. */
export type ExpandedWord = {
	source: string;
	/**
	 * One string for rules that read a word by name: its value when there is
	 * just one, else as written without quotes, so an expansion that isn't
	 * known still shows its $ or backtick.
	 */
	spelled: string;
	/** Every string it can be; null when it can be anything. */
	values: Values;
	/** Whether some of it comes from a command: $(…), backticks or <(…). */
	fromCommand: boolean;
	/** Whether the shell may make several words of it, or none. */
	several: boolean;
};

export type Invocation = {
	words: readonly ExpandedWord[];
	redirects: ReadonlyArray<{op: string; target: ExpandedWord}>;
	/** Where the shell can be when it runs. */
	cwd: Values;
	/** Whether a pipe, a heredoc or another command is its input. */
	fed: boolean;
};

type WalkOptions = {
	cwd: Values;
	/** Where mktemp makes its files; null when that isn't known. */
	tempDir: string | null;
	/** Whether its own input is a pipe, a heredoc or another command. */
	fed?: boolean;
};

const MAX_VALUES = 64;
const MAX_LOOP_PASSES = 4;
const MAX_CALL_DEPTH = 8;
const MAX_STEPS = 20_000;

type State = {
	/** What the shell has set, where that is known. */
	variables: ReadonlyMap<string, readonly string[]>;
	/** Variables that can no longer be followed: readonly, namerefs. */
	unfollowed: ReadonlySet<string>;
	/** Whether something unread, such as a sourced file, can set any variable. */
	lost: boolean;
	cwd: Values;
};

/** The state after a command that succeeded, and after one that failed. */
type Outcome = {ok: State | null; failed: State | null};

const either = (state: State | null): Outcome => ({ok: state, failed: state});

function union(left: Values, right: Values): Values {
	if (!left || !right) return null;
	const all = [...new Set([...left, ...right])];
	return all.length > MAX_VALUES ? null : all;
}

function join(...states: Array<State | null>): State | null {
	let joined: State | null = null;
	for (const state of states)
		joined = joined && state ? joinTwo(joined, state) : (joined ?? state);
	return joined;
}

function joinTwo(left: State, right: State): State {
	if (left === right) return left;
	const variables = new Map<string, readonly string[]>();
	for (const [name, values] of left.variables) {
		const both = union(values, right.variables.get(name) ?? null);
		if (both) variables.set(name, both);
	}

	return {
		variables,
		unfollowed: new Set([...left.unfollowed, ...right.unfollowed]),
		lost: left.lost || right.lost,
		cwd: union(left.cwd, right.cwd),
	};
}

function same(left: State, right: State): boolean {
	const equal = (one: Values, other: Values) =>
		one === other ||
		(one !== null &&
			other !== null &&
			one.length === other.length &&
			one.every(value => other.includes(value)));
	return (
		left.lost === right.lost &&
		equal(left.cwd, right.cwd) &&
		left.unfollowed.size === right.unfollowed.size &&
		left.variables.size === right.variables.size &&
		[...left.variables].every(([name, values]) =>
			equal(values, right.variables.get(name) ?? null),
		)
	);
}

function assign(state: State, name: string, values: Values): State {
	const variables = new Map(state.variables);
	if (values && !state.lost && !state.unfollowed.has(name))
		variables.set(name, values);
	else variables.delete(name);
	return {...state, variables};
}

function forget(state: State, names: Iterable<string>): State {
	let left = state;
	for (const name of names) left = assign(left, name, null);
	return left;
}

const loseAll = (state: State): State => ({
	...state,
	variables: new Map(),
	lost: true,
	cwd: null,
});

/**
 * Every word that flat lists such as {a,b,} make of a bare word, or null for a
 * range, a nested list or more than `most` words.
 */
export function expandBraces(text: string, most: number): string[] | null {
	const open = text.indexOf('{');
	const close = text.indexOf('}');
	if (open === -1) return close === -1 ? [text] : null;
	if (close < open) return null;
	const options = text.slice(open + 1, close).split(',');
	if (options.length < 2 || options.some(option => option.includes('{')))
		return null;
	const rest = expandBraces(text.slice(close + 1), most);
	if (!rest || rest.length * options.length > most) return null;
	return options.flatMap(option =>
		rest.map(tail => text.slice(0, open) + option + tail),
	);
}

// Characters a bare word may hold and still be read here. Anything else
// ([ ] classes, ~, zsh glob operators) isn't followed.
export const PLAIN_BARE = /^[\w./@%+=:,*?{}-]*$/;

// Builtins that set the variables named in their arguments. The zsh ones
// come with its modules.
const SETS_ARGUMENTS = new Set([
	'read',
	'mapfile',
	'readarray',
	'unset',
	'getopts',
	'let',
	'vared',
	'zparseopts',
	'zstyle',
	'zformat',
	'strftime',
	'sysread',
	'zstat',
	'zselect',
	'integer',
	'float',
	'private',
]);
/** Builtins that set a variable only through the option given. */
const SETS_BY_OPTION = new Map([
	['printf', /^-v/],
	['print', /^-\w*v/],
	['wait', /^-\w*p/],
	['set', /^[-+]A/],
	['compgen', /^-V/],
	['stat', /^-[AH]/],
]);
/** Words before a command that leave it the shell's own to run. */
const PRECOMMANDS = new Set([
	'command',
	'builtin',
	'noglob',
	'nocorrect',
	'-',
	'exec',
]);
const MOVES = new Set(['cd', 'chdir', 'pushd', 'popd']);
// Shell options that change neither what a word expands to beyond what is
// followed here nor which variables are set.
const PLAIN_OPTIONS = new Set([
	'allexport',
	'errexit',
	'errtrace',
	'functrace',
	'noclobber',
	'nounset',
	'pipefail',
	'verbose',
	'xtrace',
	'extglob',
	'failglob',
	'globstar',
	'inherit_errexit',
	'lastpipe',
	'nullglob',
	'shwordsplit',
]);
const isText = (word: Word) => word.parts.every(part => part.kind === 'text');

const textOf = (word: Word): string | null =>
	isText(word)
		? word.parts.map(part => (part.kind === 'text' ? part.text : '')).join('')
		: null;

/** Whether a redirect gives a command input that isn't a file. */
const feeds = ({op, target}: Redirect): boolean =>
	op.includes('<') &&
	(!op.endsWith('<') ||
		op.includes('<<') ||
		target.parts.some(part => part.kind === 'process'));

/** The commands and loops directly inside a node, and the words it expands. */
function insideOf(node: ShellNode): {nodes: ShellNode[]; words: Word[]} {
	const of = (...scripts: Script[]) =>
		scripts.flatMap(script => script.map(statement => statement.node));
	const targets = (redirects: readonly Redirect[]) =>
		redirects.map(({target}) => target);
	switch (node.kind) {
		case 'simple': {
			return {
				nodes: [],
				words: [
					...node.assignments.map(({value}) => value),
					...node.words,
					...targets(node.redirects),
				],
			};
		}

		case 'pipeline': {
			return {nodes: node.nodes, words: []};
		}

		case 'and':
		case 'or': {
			return {nodes: [node.left, node.right], words: []};
		}

		case 'not': {
			return {nodes: [node.node], words: []};
		}

		case 'subshell':
		case 'group': {
			return {nodes: of(node.script), words: []};
		}

		case 'redirected': {
			return {nodes: [node.node], words: targets(node.redirects)};
		}

		case 'if': {
			return {
				nodes: of(node.condition, node.body, node.otherwise),
				words: [],
			};
		}

		case 'loop': {
			return {nodes: of(node.condition, node.body), words: []};
		}

		case 'for': {
			return {nodes: of(node.body), words: node.words ?? []};
		}

		case 'case': {
			return {
				nodes: of(...node.branches.map(({body}) => body)),
				words: [
					node.subject,
					...node.branches.flatMap(({patterns}) => patterns),
				],
			};
		}

		case 'test': {
			return {nodes: [], words: node.words};
		}

		case 'function': {
			return {nodes: [node.body], words: []};
		}
	}
}

/** The variables expanding `words` sets, as ${D:=x} and $((D = 1)) do. */
const setByExpanding = (words: readonly Word[]): string[] =>
	words.flatMap(({parts}) =>
		parts.flatMap(part => (part.kind === 'opaque' ? part.sets : [])),
	);

/** What a function can change in the shell that calls it. */
type Changes = {
	names: Set<string>;
	/** Whether something unread can set any variable. */
	all: boolean;
	moves: boolean;
};

function changesIn(node: ShellNode, before?: Changes): Changes {
	const changes = before ?? {names: new Set(), all: false, moves: false};
	const {nodes, words} = insideOf(node);
	const set = [...setByExpanding(words)];
	if (node.kind === 'for') set.push(node.name);
	if (node.kind === 'simple') {
		set.push(...node.assignments.map(({name}) => name));
		const texts = node.words.map(word => textOf(word));
		const at = texts.findIndex(word => !PRECOMMANDS.has(word ?? ''));
		const program = texts[at] ?? '';
		const byBuiltin = setByBuiltin(program, texts.slice(at + 1));
		set.push(...(byBuiltin ?? []));
		const unread = ['eval', 'source', '.'].includes(program);
		changes.all ||= unread || byBuiltin === null;
		changes.moves ||= unread || MOVES.has(program);
	}

	for (const name of set) changes.names.add(name);
	for (const inner of nodes) changesIn(inner, changes);
	return changes;
}

/**
 * The variables a builtin sets by the names in its arguments, null `args`
 * being words that aren't known. Null when it can set any variable.
 */
function setByBuiltin(
	program: string,
	args: ReadonlyArray<string | null>,
): string[] | null {
	const option = SETS_BY_OPTION.get(program);
	const declares = DECLARES.has(program);
	if (
		!SETS_ARGUMENTS.has(program) &&
		!declares &&
		!(option && args.some(arg => arg !== null && option.test(arg)))
	)
		return [];
	const names = args.flatMap(arg =>
		arg === null
			? [null]
			: // -vNAME, NAME=value, and let's NAME+=1.
				(/^(?:-v)?([A-Za-z_]\w*)/.exec(arg)?.slice(1, 2) ?? []),
	);
	// printf -v D "$x" and read D < "$x" name what they set.
	const known = names.filter(name => name !== null);
	const mayNameAny = option
		? args[args.findIndex(arg => arg !== null && option.test(arg)) + 1] === null
		: names.length > known.length;
	return mayNameAny ? null : known;
}

/** How the last $(…) of an assignment ended, where that decides the path. */
type Ended = 'ok' | 'failed' | 'either';

class Walker {
	readonly invocations: Invocation[] = [];
	readonly functions = new Map<string, ShellFunction[]>();
	private readonly called = new Set<string>();
	/** The traps set in this shell, each in every state it can run in. */
	private traps = new Map<string, State>();
	/** Whether a pipe or a heredoc is the input of what runs. */
	private fed = false;
	/** An IFS other than the shell's own splits a value anywhere. */
	private readonly splitsAnywhere: boolean;
	private readonly mentionsCdpath: boolean;
	private readonly mentionsTmpdir: boolean;
	/** The states a break or continue leaves the loop with. */
	private breaks: State[] | null = null;
	/** The states a return leaves the function with. */
	private returns: State[] | null = null;
	private calls = 0;
	private steps = 0;

	constructor(
		command: string,
		private readonly options: WalkOptions,
	) {
		this.fed = options.fed ?? false;
		this.splitsAnywhere = /\bIFS\b/.test(command);
		this.mentionsCdpath = /\bcdpath\b/i.test(command);
		this.mentionsTmpdir = /\bTMPDIR\b/.test(command);
	}

	walk(script: Script) {
		for (const {node} of script) this.collect(node);

		const start: State = {
			variables: new Map(),
			unfollowed: new Set(),
			lost: false,
			cwd: this.options.cwd,
		};
		this.isolated(() => this.script(script, start));
		// One that is never called may still run some other way, such as from a
		// hook, so its body is read with nothing known.
		for (const [name, definitions] of this.functions)
			if (!this.called.has(name))
				for (const {body} of definitions)
					this.isolated(() =>
						this.inCall(() => this.node(body, loseAll(start))),
					);
	}

	/** The functions a script defines, however deep. */
	private collect(node: ShellNode) {
		if (node.kind === 'function')
			this.functions.set(node.name, [
				...(this.functions.get(node.name) ?? []),
				node,
			]);
		for (const inner of insideOf(node).nodes) this.collect(inner);
	}

	private script(script: Script, state: State | null): Outcome {
		let outcome: Outcome = {ok: state, failed: null};
		for (const {node, background} of script) {
			const before = join(outcome.ok, outcome.failed);
			const after = this.node(node, before);
			// In the background it changes nothing here, but zsh and bash differ
			// on enough of these that its changes count as ones that may happen.
			outcome = background
				? {ok: join(before, after.ok, after.failed), failed: null}
				: after;
		}

		return outcome;
	}

	private node(node: ShellNode, reached: State | null): Outcome {
		if (++this.steps > MAX_STEPS)
			throw new UnreadableShell('too many ways it can run');
		// Code after an exit doesn't run; what it says is still checked.
		const state = reached ?? loseAll(EMPTY);
		const outcome = this.reachable(node, state);
		if (!reached) return either(null);
		for (const [script, set] of this.traps)
			this.traps.set(script, join(set, outcome.ok, outcome.failed)!);
		return outcome;
	}

	private reachable(node: ShellNode, state: State): Outcome {
		switch (node.kind) {
			case 'simple': {
				return this.simple(node, state);
			}

			case 'pipeline': {
				let after: State | null = state;
				for (const [index, each] of node.nodes.entries()) {
					const outcome = this.isolated(() => {
						this.fed ||= index > 0;
						return this.node(each, state);
					});
					// zsh runs the last command in the shell itself.
					after = join(after, outcome.ok, outcome.failed);
				}

				return either(after);
			}

			case 'and': {
				const left = this.node(node.left, state);
				const right = this.node(node.right, left.ok);
				return {ok: right.ok, failed: join(left.failed, right.failed)};
			}

			case 'or': {
				const left = this.node(node.left, state);
				const right = this.node(node.right, left.failed);
				return {ok: join(left.ok, right.ok), failed: right.failed};
			}

			case 'not': {
				const {ok, failed} = this.node(node.node, state);
				return {ok: failed, failed: ok};
			}

			case 'group': {
				return this.script(node.script, state);
			}

			case 'subshell': {
				this.isolated(() => this.script(node.script, state));
				return either(state);
			}

			case 'redirected': {
				const before = this.redirects(node.redirects, state);
				const {fed} = this;
				this.fed ||= node.redirects.some(redirect => feeds(redirect));
				const outcome = this.node(node.node, before);
				this.fed = fed;
				return outcome;
			}

			case 'if': {
				const condition = this.script(node.condition, state);
				const then = this.script(node.body, condition.ok);
				const otherwise = this.script(node.otherwise, condition.failed);
				return {
					ok: join(then.ok, otherwise.ok),
					failed: join(then.failed, otherwise.failed),
				};
			}

			case 'loop': {
				return this.repeated(state, head => {
					const condition = this.script(node.condition, head);
					const [runs, ends] = node.until
						? [condition.failed, condition.ok]
						: [condition.ok, condition.failed];
					const body = this.script(node.body, runs);
					return {next: join(body.ok, body.failed), done: ends};
				});
			}

			case 'for': {
				const words = node.words?.map(word => this.expand(word, state));
				if (node.words) this.expansions(node.words, state);
				const values =
					words?.reduce<Values>(
						(all, word) => union(all, literalValues(word)),
						[],
					) ?? null;
				const before = forget(state, setByExpanding(node.words ?? []));
				return this.repeated(before, head => {
					const body = this.script(node.body, assign(head, node.name, values));
					return {next: join(body.ok, body.failed), done: head};
				});
			}

			case 'case': {
				this.expansions([node.subject], state);
				let after = forget(state, setByExpanding([node.subject]));
				const before = after;
				let falls: State | null = null;
				for (const {patterns, body, continues} of node.branches) {
					this.expansions(patterns, before);
					const outcome = this.script(body, join(before, falls));
					const ended = join(outcome.ok, outcome.failed);
					falls = continues ? join(ended, before) : null;
					after = join(after, ended) ?? after;
				}

				return either(after);
			}

			case 'test': {
				this.expansions(node.words, state);
				return either(forget(state, setByExpanding(node.words)));
			}

			case 'function': {
				// It can be called at any point from here.
				const changes = changesIn(node.body);
				const after = changes.all
					? loseAll(state)
					: forget(state, changes.names);
				return {
					ok: changes.moves ? {...after, cwd: null} : after,
					failed: null,
				};
			}
		}
	}

	/** Runs a loop until another pass changes nothing. */
	private repeated(
		start: State,
		pass: (head: State) => {next: State | null; done: State | null},
	): Outcome {
		const outer = this.breaks;
		const breaks: State[] = [];
		this.breaks = breaks;
		let head = start;
		let done: State | null = null;
		for (let index = 0; ; index++) {
			const traps = this.traps.size;
			const result = pass(head);
			done = join(result.done, ...breaks);
			const next = join(head, result.next, ...breaks)!;
			// A trap set in one pass can run in any state of the next.
			if (same(next, head) && this.traps.size === traps) break;
			head = index < MAX_LOOP_PASSES ? next : loseAll(next);
		}

		this.breaks = outer;
		return either(done);
	}

	/**
	 * Runs in a shell of its own, which a break or return can't leave, with its
	 * own traps, and then reads those.
	 */
	private isolated(run: () => Outcome): Outcome {
		const {breaks, returns, traps, fed} = this;
		this.breaks = null;
		this.returns = null;
		this.traps = new Map();
		const outcome = run();
		for (const [script, state] of this.traps)
			this.isolated(() => this.script(parseShell(script), state));
		this.breaks = breaks;
		this.returns = returns;
		this.traps = traps;
		this.fed = fed;
		return outcome;
	}

	private inCall(run: () => Outcome): Outcome {
		if (++this.calls > MAX_CALL_DEPTH)
			throw new UnreadableShell('a function that calls itself');
		const {breaks, returns} = this;
		const returned: State[] = [];
		this.breaks = null;
		this.returns = returned;
		const {ok, failed} = run();
		this.breaks = breaks;
		this.returns = returns;
		this.calls--;
		return {
			ok: join(ok, ...returned),
			failed: join(failed, ...returned),
		};
	}

	/** Reads the commands that expanding `words` runs. */
	private expansions(words: readonly Word[], state: State) {
		for (const part of words.flatMap(({parts}) => parts))
			for (const script of scriptsOf(part))
				this.isolated(() => {
					this.fed ||= part.kind === 'process';
					return this.script(script, state);
				});
	}

	private redirects(redirects: readonly Redirect[], state: State): State {
		const targets = redirects.map(({target}) => target);
		const bodies = redirects.map(({body}) => ({
			source: '',
			parts: body,
		}));
		this.expansions([...targets, ...bodies], state);
		const after = forget(state, setByExpanding([...targets, ...bodies]));
		if (redirects.length > 0)
			this.invocations.push({
				words: [],
				redirects: redirects.map(({op, target}) => ({
					op,
					target: this.expand(target, after),
				})),
				cwd: state.cwd,
				fed: false,
			});
		return after;
	}

	private simple(node: SimpleCommand, start: State): Outcome {
		const values = node.assignments.map(({value}) => value);
		this.expansions([...values, ...node.words], start);
		const state = this.redirects(
			node.redirects,
			forget(start, setByExpanding([...values, ...node.words])),
		);
		if (node.words.length === 0) return this.assignments(node, state);

		const words = node.words.map(word => this.expand(word, state));
		this.invocations.push({
			words,
			// redirects() recorded them.
			redirects: [],
			cwd: state.cwd,
			fed: this.fed || node.redirects.some(redirect => feeds(redirect)),
		});
		// D=x f sets D for f, and in some shells after it.
		const inner = this.assignAll(node, state);
		const names = node.assignments.map(({name}) => name);
		const outcome = this.shellsOwn(node.words, words, inner, names.length > 0);
		return names.length === 0
			? outcome
			: {
					ok: outcome.ok && forget(outcome.ok, names),
					failed: outcome.failed && forget(outcome.failed, names),
				};
	}

	private assignAll(
		{assignments}: SimpleCommand,
		state: State,
		substitution?: Ended,
	): State {
		let after = state;
		for (const each of assignments)
			after = assign(
				after,
				each.name,
				this.assigned(each, after, substitution),
			);
		return after;
	}

	/** A command made only of assignments, which the shell keeps. */
	private assignments(node: SimpleCommand, state: State): Outcome {
		const runs = node.assignments.filter(({value}) =>
			value.parts.some(part => scriptsOf(part).length > 0),
		);
		const after = (substitution: Ended) =>
			this.assignAll(node, state, substitution);
		// It fails only when the last $(…) in it does.
		if (runs.length === 0)
			return {
				ok: after('either'),
				failed: node.redirects.length > 0 ? state : null,
			};
		if (runs.length === 1) return {ok: after('ok'), failed: after('failed')};
		return either(after('either'));
	}

	private assigned(
		{partial, value}: Assignment,
		state: State,
		substitution: Ended = 'either',
	): Values {
		return partial
			? null
			: this.expand(value, state, {assigns: true, substitution}).values;
	}

	/** What a function, or a builtin that changes the shell, leaves behind. */
	private shellsOwn(
		written: readonly Word[],
		words: readonly ExpandedWord[],
		state: State,
		prefixed: boolean,
	): Outcome {
		let at = 0;
		while (
			PRECOMMANDS.has(words[at]?.spelled ?? '') ||
			(at > 0 && /^-[-pal]+$/.test(words[at]?.spelled ?? ''))
		)
			at++;
		const program = words[at]?.spelled ?? '';
		const args = words.slice(at + 1);
		const argWords = written.slice(at + 1);
		const texts = args.map(({values}) =>
			values?.length === 1 ? values[0]! : null,
		);

		const definitions = this.functions.get(program);
		if (definitions && at === 0) {
			this.called.add(program);
			let after = either(state);
			for (const {body} of definitions) {
				const outcome = this.inCall(() => this.node(body, state));
				after = {
					ok: join(after.ok, outcome.ok),
					failed: join(after.failed, outcome.failed),
				};
			}

			return after;
		}

		switch (program) {
			case 'cd':
			case 'chdir': {
				const cwd = prefixed ? null : this.moved(argWords, state.cwd);
				return {ok: {...state, cwd}, failed: state};
			}

			case 'pushd':
			case 'popd': {
				return either({...state, cwd: null});
			}

			case 'exit': {
				return either(null);
			}

			case 'return': {
				// Outside a function bash reports an error and goes on.
				if (!this.returns) return either(state);
				this.returns.push(state);
				return either(null);
			}

			case 'break':
			case 'continue': {
				if (!this.breaks) return either(state);
				this.breaks.push(state);
				return either(null);
			}

			case 'eval': {
				const script = args.map(arg => scriptIn(arg));
				if (script.includes(null) || texts.includes(null))
					throw new UnreadableShell("an eval of words that aren't known");
				return this.script(parseShell(script.join(' ')), state);
			}

			case 'source':
			case '.': {
				return either(loseAll(state));
			}

			case 'trap': {
				this.trap(args, state);
				return either(state);
			}

			case 'alias':
			case 'hash':
			case 'enable':
			case 'disable': {
				// These change what a later word runs.
				if (
					args.some(({spelled}) => /=|^-p/.test(spelled)) ||
					program.endsWith('able')
				)
					throw new UnreadableShell(
						`${program} changes what a later word runs`,
					);
				return either(state);
			}

			case 'setopt':
			case 'unsetopt':
			case 'shopt':
			case 'emulate':
			case 'set': {
				if (!keepsMeaning(program, texts)) return either(loseAll(state));
				break;
			}

			default:
		}

		if (DECLARES.has(program))
			return either(this.declared(program, argWords, state));
		const set = setByBuiltin(program, texts);
		return either(set ? forget(state, set) : loseAll(state));
	}

	private declared(
		program: string,
		args: readonly Word[],
		start: State,
	): State {
		// -x and -g leave a plain variable. -n makes one stand for another,
		// -i, -l and -u change what is stored, and -r keeps what is there.
		const options = args.filter(({source}) => /^[-+]/.test(source));
		const plain = options.every(({source}) => /^-[xgp]+$/.test(source));
		if (
			options.some(
				({source}) => !/^[-+]\w+$/.test(source) || source.includes('n'),
			)
		)
			return loseAll(start);
		let state = start;
		for (const word of args) {
			if (options.includes(word)) continue;
			const [first, ...rest] = word.parts;
			const assigns =
				first?.kind === 'text' && !first.quoted
					? /^([A-Za-z_]\w*)=(.*)$/s.exec(first.text)
					: null;
			const name = assigns?.[1] ?? textOf(word)?.match(/^[A-Za-z_]\w*/)?.[0];
			// export $(…) can set anything.
			if (!name) return loseAll(state);
			if (!plain || program === 'readonly')
				state = {...state, unfollowed: new Set([...state.unfollowed, name])};
			if (assigns) {
				const value: Word = {
					...word,
					parts: [{kind: 'text', text: assigns[2]!, quoted: false}, ...rest],
				};
				state = assign(
					state,
					name,
					this.assigned({name, partial: false, value}, state),
				);
			} else if (
				program !== 'export' ||
				textOf(word) !== name ||
				state.unfollowed.has(name)
			) {
				state = assign(state, name, null);
			}
		}

		return state;
	}

	/** Where `cd` goes, when that is a path written out in full. */
	private moved(args: readonly Word[], cwd: Values): Values {
		const target = args.length === 1 ? textOf(args[0]!) : null;
		if (
			!target ||
			this.mentionsCdpath ||
			!PLAIN_BARE.test(
				args[0]!.source.replaceAll(/["']/g, '').replaceAll(' ', ''),
			) ||
			/[*?{}]/.test(target) ||
			target.startsWith('-') ||
			target.split('/').includes('..')
		)
			return null;
		if (target.startsWith('/')) return [path.posix.normalize(target)];
		return cwd?.map(from => path.posix.join(from, target)) ?? null;
	}

	/** Keeps the command a trap runs, to read once its shell ends. */
	private trap(args: readonly ExpandedWord[], state: State) {
		const [first, ...signals] =
			args[0]?.spelled === '--' ? args.slice(1) : args;
		if (!first || first.spelled.startsWith('-') || signals.length === 0) return;
		const script = scriptIn(first);
		if (script === null)
			throw new UnreadableShell("a trap on words that aren't known");
		this.traps.set(script, join(this.traps.get(script) ?? null, state)!);
	}

	private expand(
		word: Word,
		state: State,
		{
			assigns = false,
			substitution = 'either',
		}: {assigns?: boolean; substitution?: Ended} = {},
	): ExpandedWord {
		let values: Values = [''];
		let spelled = '';
		let several = false;
		const append = (more: Values) => {
			if (values && more && values.length * more.length <= MAX_VALUES)
				values = values.flatMap(value => more.map(each => value + each));
			else values = null;
		};

		for (const [index, part] of word.parts.entries()) {
			switch (part.kind) {
				case 'text': {
					const plain = part.quoted || PLAIN_BARE.test(part.text);
					// =rm is the path of rm in zsh.
					const zshPath =
						index === 0 &&
						!part.quoted &&
						!assigns &&
						part.text.startsWith('=');
					append(
						!plain || zshPath
							? null
							: part.quoted || assigns
								? [part.text]
								: expandBraces(part.text, MAX_VALUES),
					);
					several ||= !part.quoted && /[{*?[]/.test(part.text);
					spelled += part.text;
					break;
				}

				case 'parameter': {
					const known = this.parameter(part, state, assigns);
					append(known);
					several ||= !part.quoted && !known;
					spelled += known?.length === 1 ? known[0]! : `$${part.name}`;
					break;
				}

				case 'substitution': {
					const made = this.made(part, state, substitution);
					append(made);
					several ||= !part.quoted && !made;
					spelled += '$(…)';
					break;
				}

				case 'process': {
					append(null);
					spelled += '<(…)';
					break;
				}

				case 'opaque': {
					append(null);
					several = true;
					spelled += '${…}';
				}
			}
		}

		return {
			source: word.source,
			spelled,
			values: values && [...new Set<string>(values)],
			fromCommand: word.parts.some(
				part => part.kind === 'substitution' || part.kind === 'process',
			),
			several,
		};
	}

	private parameter(
		{name, quoted}: Extract<WordPart, {kind: 'parameter'}>,
		state: State,
		assigns: boolean,
	): Values {
		const values = state.variables.get(name) ?? null;
		if (!values || this.splitsAnywhere) return null;
		// bash splits an unquoted value on whitespace; zsh doesn't.
		return !quoted && !assigns && values.some(value => /\s/.test(value))
			? null
			: values;
	}

	/** The path a $(mktemp …) prints: one just made, or nothing if it failed. */
	private made(
		{script}: Extract<WordPart, {kind: 'substitution'}>,
		state: State,
		substitution: Ended,
	): Values {
		const [only, ...more] = script;
		if (
			!only ||
			more.length > 0 ||
			only.background ||
			only.node.kind !== 'simple'
		)
			return null;
		const {assignments, words, redirects} = only.node;
		if (
			assignments.length > 0 ||
			words.some(word => !isText(word)) ||
			textOf(words[0]!) !== 'mktemp' ||
			this.functions.has('mktemp') ||
			redirects.some(({op}) => op !== '>' && op !== '>&') ||
			redirects.some(
				({target}) => !['/dev/null', '1', '2'].includes(target.source),
			)
		)
			return null;
		const paths = this.tempPaths(
			words.slice(1).map(word => this.expand(word, state)),
			state,
		);
		if (!paths) return null;
		if (substitution === 'ok') return paths;
		return substitution === 'failed' ? [''] : [...paths, ''];
	}

	private tempPaths(args: readonly ExpandedWord[], state: State): Values {
		let directory: string | null = null;
		let inTemp = false;
		let template: string | null = null;
		for (let index = 0; index < args.length; index++) {
			const [arg = null] = args[index]!.values ?? [];
			if (arg === null) return null;
			if (/^(?:-[dqu]+|--(?:directory|quiet|dry-run))$/.test(arg)) continue;
			if (arg === '-t' || arg === '--tmpdir') {
				inTemp = true;
			} else if (arg === '-p') {
				directory = args[++index]?.values?.[0] ?? null;
				if (!directory) return null;
			} else if (arg.startsWith('--tmpdir=')) {
				directory = arg.slice('--tmpdir='.length);
			} else if (arg.startsWith('-') || template !== null) {
				return null;
			} else {
				template = arg;
			}
		}

		if (template !== null && !inTemp && directory === null) return [template];
		if (template?.includes('/')) return null;
		const temps =
			directory === null
				? (state.variables.get('TMPDIR') ??
					(this.mentionsTmpdir || this.options.tempDir === null
						? null
						: [this.options.tempDir]))
				: [directory];
		return (
			temps?.map(temp => path.posix.join(temp, template ?? 'tmp.XXXXXXXXXX')) ??
			null
		);
	}
}

const EMPTY: State = {
	variables: new Map(),
	unfollowed: new Set(),
	lost: false,
	cwd: null,
};

/** A loop word's values, unless a glob makes them file names. */
const literalValues = ({values}: ExpandedWord): Values =>
	values?.some(value => /[*?[]/.test(value)) ? null : values;

/**
 * A word another shell reads as a command, or null when a command makes part
 * of it. A variable that isn't known stays a $NAME.
 */
export function scriptIn({
	values,
	spelled,
	fromCommand,
}: ExpandedWord): string | null {
	if (fromCommand) return null;
	return values?.length === 1 ? values[0]! : spelled;
}

function keepsMeaning(program: string, args: ReadonlyArray<string | null>) {
	if (program === 'emulate') return false;
	if (program !== 'set')
		return args.every(
			arg =>
				arg !== null &&
				(/^-[squ]+$/.test(arg) ||
					PLAIN_OPTIONS.has(arg.toLowerCase().replaceAll('_', '')) ||
					PLAIN_OPTIONS.has(arg)),
		);
	// Past -- or a first word, they are the positional parameters.
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '--') return true;
		if (arg === null) return index > 0;
		if (!/^[-+]/.test(arg!)) return true;
		if (!/^[-+][aefhuvxCETo]+$/.test(arg!)) return false;
		if (arg!.includes('o') && !PLAIN_OPTIONS.has(args[++index] ?? ''))
			return false;
	}

	return true;
}

export type Reading =
	| {kind: 'read'; invocations: readonly Invocation[]}
	| {kind: 'unreadable'; reason: string};

/**
 * Every command the shell can run for `command`, more than once where it can
 * run in more than one state, or why it can't be followed.
 */
export function invocationsOf(command: string, options: WalkOptions): Reading {
	try {
		const walker = new Walker(command, options);
		walker.walk(parseShell(command));
		return {kind: 'read', invocations: walker.invocations};
	} catch (error) {
		if (error instanceof UnreadableShell)
			return {kind: 'unreadable', reason: error.message};
		// Nested or chained past the stack.
		if (error instanceof RangeError)
			return {kind: 'unreadable', reason: 'too deep to follow'};
		throw error;
	}
}
