// Reads a shell command into a tree. It knows the grammar bash and zsh share
// and throws UnreadableShell for the rest (a syntax only one of them has, an
// unclosed quote, a heredoc with no end), so a caller never acts on a guess.

export class UnreadableShell extends Error {
	constructor(
		message: string,
		/** Whether bash and zsh would both refuse it too. */
		readonly invalid = false,
	) {
		super(message);
	}
}

/** A piece of a word. `quoted`: the shell neither splits nor globs it. */
export type WordPart =
	| {kind: 'text'; text: string; quoted: boolean}
	/** $D or ${D}, and no other form of it. */
	| {kind: 'parameter'; name: string; quoted: boolean}
	/** $(…) or backticks. */
	| {kind: 'substitution'; script: Script; quoted: boolean}
	/** <(…) or >(…). */
	| {kind: 'process'; script: Script}
	/**
	 * An expansion whose value isn't followed, such as ${D%/} or $((n + 1)),
	 * with the commands it runs and the variables it sets.
	 */
	| {kind: 'opaque'; scripts: Script[]; sets: string[]};

export type Word = {
	/** The word as written. */
	source: string;
	parts: WordPart[];
};

export type Assignment = {
	name: string;
	/** NAME+=value or NAME[i]=value, which keep some of the old value. */
	partial: boolean;
	value: Word;
};

export type Redirect = {
	op: string;
	/** The number in front of it: 2 in 2>x. */
	descriptor: string;
	target: Word;
	/** What a heredoc feeds in: the expansions of an unquoted one. */
	body: WordPart[];
	/** A heredoc's body as written. */
	text?: string;
};

export type SimpleCommand = {
	kind: 'simple';
	assignments: Assignment[];
	words: Word[];
	redirects: Redirect[];
};

type CaseBranch = {
	patterns: Word[];
	body: Script;
	/** ;& and ;;& can go on to the next branch. */
	continues: boolean;
};

export type ShellNode =
	| SimpleCommand
	| {kind: 'pipeline'; nodes: ShellNode[]}
	| {kind: 'and' | 'or'; left: ShellNode; right: ShellNode}
	| {kind: 'not'; node: ShellNode}
	| {kind: 'subshell' | 'group'; script: Script}
	| {kind: 'redirected'; node: ShellNode; redirects: Redirect[]}
	| {kind: 'if'; condition: Script; body: Script; otherwise: Script}
	| {kind: 'loop'; until: boolean; condition: Script; body: Script}
	/** Null `words`: the positional parameters, or what a person picks. */
	| {kind: 'for'; name: string; words: Word[] | null; body: Script}
	| {kind: 'case'; subject: Word; branches: CaseBranch[]}
	/** [[ … ]] and (( … )): the words in it, for what they expand. */
	| {kind: 'test'; words: Word[]}
	| ShellFunction;

export type ShellFunction = {
	kind: 'function';
	name: string;
	body: ShellNode;
};

type Statement = {node: ShellNode; background: boolean};
export type Script = Statement[];

const NAME = /[A-Za-z_]\w*/y;
const ASSIGNS = /([A-Za-z_]\w*)(\[[^\]$`"'\s]*\])?(\+?)=/y;
const FUNCTION_HEAD = /([A-Za-z_][\w:.-]*)[ \t]*\([ \t]*\)/y;
const RESERVED = /(?:[{}!]|\[\[|[a-z]+)(?=[\s;&|()<>]|$)/y;
const REDIRECT =
	/(?:\d*(?:<<<|<<-|<<|<>|<&|<|>>\||>>|>\||>&\||>&|>)|&>>\||&>>|&>\||&>)/y;
const SPECIAL_PARAMETER = /[\d@*#?$!-]/;
const ENDS_WORD = new Set([
	' ',
	'\t',
	'\n',
	'\r',
	';',
	'&',
	'|',
	'(',
	')',
	'<',
	'>',
]);
/** Builtins whose arguments may be array assignments. */
export const DECLARES = new Set([
	'declare',
	'typeset',
	'local',
	'export',
	'readonly',
]);
/** Words that only make sense after another. */
const ENDS_BLOCK = new Set(['else', 'elif', 'fi', 'do', 'done', 'esac']);
/** Words that start a syntax of one shell: coproc is bash's, the rest zsh's. */
const MISPLACED = new Set([
	'in',
	'then',
	'}',
	'coproc',
	'foreach',
	'end',
	'repeat',
]);
const MAX_DEPTH = 40;

/** Whether text runs a command where the shell reads it as a number: 'a[$(x)]'. */
export function runsSubscript(text: string): boolean {
	for (const {index} of text.matchAll(/\w\[/g)) {
		let depth = 0;
		let end = index + 1;
		for (; end < text.length && text[end] !== '\n'; end++) {
			if (text[end] === '[') depth++;
			if (text[end] === ']' && --depth === 0) break;
		}

		if (/\$\(|`[^`]+`|\$\{[^}\n]*@P/.test(text.slice(index, end))) return true;
	}

	return false;
}

/** An assignment with a \\⏎ before its =: D\\⏎=x, D+\\⏎=x. */
const SPLIT_NAME = /^[A-Za-z_][^=\s]*\\\n(?:[^=\s]|\\\n)*=/;
/** A NAME[ that a word starts with, or an element's [. */
const SUBSCRIPT = /^(?:[A-Za-z_]\w*)?\[/;

type PendingHeredoc = {
	redirect: Redirect;
	delimiter: string;
	quoted: boolean;
	stripsTabs: boolean;
};

class Parser {
	private at = 0;
	private depth: number;
	private heredocs: PendingHeredoc[] = [];
	/** Whether it is inside a $(…). */
	private substituted = false;
	/** Whether an outer line still waits for its heredoc bodies. */
	private outerWaits = false;

	constructor(
		private readonly source: string,
		depth = 0,
	) {
		this.depth = depth;
	}

	parseAll(): Script {
		const script = this.script([]);
		if (this.at < this.source.length) this.unexpected();
		if (this.heredocs.length > 0) this.fail('a heredoc that never ends');
		return script;
	}

	/** The expansions in a heredoc's body, where quotes are plain text. */
	parseBody(): WordPart[] {
		const parts: WordPart[] = [];
		while (this.at < this.source.length) this.quotedPart(parts);
		return parts;
	}

	private get char(): string {
		return this.source[this.at] ?? '';
	}

	/** For a syntax that isn't known, which one of the shells may accept. */
	private fail(why: string): never {
		throw new UnreadableShell(why);
	}

	/** For what neither shell accepts. */
	private refuse(why: string): never {
		throw new UnreadableShell(why, true);
	}

	private unexpected(): never {
		if (this.char === '') this.fail('an unfinished command');
		const why = `an unexpected ${this.char === '\n' ? 'line break' : this.char}`;
		// zsh knows &| and &!, and globs with (.
		const before = this.source[this.at - 1] ?? '';
		if (/[|&)\n]/.test(this.char) && !/[&|]/.test(before)) this.refuse(why);
		this.fail(why);
	}

	private looking(text: string): boolean {
		return this.source.startsWith(text, this.at);
	}

	private matches(pattern: RegExp): boolean {
		return this.match(pattern) !== null;
	}

	/** `pattern`, which must be sticky, where it is now. */
	private match(pattern: RegExp): RegExpExecArray | null {
		pattern.lastIndex = this.at;
		return pattern.exec(this.source);
	}

	private nested<T>(read: () => T): T {
		if (++this.depth > MAX_DEPTH) this.fail('too many levels of nesting');
		const result = read();
		this.depth--;
		return result;
	}

	private newline() {
		this.at++;
		if (this.outerWaits) this.fail('a heredoc around a line break');
		for (const heredoc of this.heredocs.splice(0)) this.heredocBody(heredoc);
	}

	private heredocBody(heredoc: PendingHeredoc) {
		const start = this.at;
		// The lines before this one that a backslash joins to it.
		let joined: string | null = null;
		while (this.at < this.source.length) {
			const lineStart = this.at;
			const lineEnd = this.source.indexOf('\n', lineStart);
			const end = lineEnd === -1 ? this.source.length : lineEnd;
			const line = this.source.slice(lineStart, end);
			this.at = lineEnd === -1 ? end : end + 1;
			const candidate = heredoc.stripsTabs ? line.replace(/^\t+/, '') : line;
			if (
				joined !== null &&
				[line, joined + line].some(
					text => text.replaceAll(/\s/g, '') === heredoc.delimiter,
				)
			)
				this.fail('a heredoc whose end line is joined to another');
			if (candidate === heredoc.delimiter) {
				const text = this.source.slice(start, lineStart);
				heredoc.redirect.text = text;
				if (!heredoc.quoted) heredoc.redirect.body = this.expansionsIn(text);
				return;
			}

			// An indented end line ends nothing, so what follows is still text.
			if (line.trim() === heredoc.delimiter)
				this.fail('a heredoc whose end line is indented');
			joined =
				!heredoc.quoted && /(?<!\\)(?:\\\\)*\\$/.test(line)
					? (joined ?? '') + line.slice(0, -1)
					: null;
		}

		this.fail('a heredoc that never ends');
	}

	/** An error in a heredoc's body may not stop the shell at the lines after. */
	private expansionsIn(body: string): WordPart[] {
		try {
			return new Parser(body, this.depth + 1).parseBody();
		} catch (error) {
			if (error instanceof UnreadableShell) this.fail(error.message);
			throw error;
		}
	}

	/** Past spaces and line continuations. */
	private blanks() {
		for (;;) {
			if (this.char === ' ' || this.char === '\t') this.at++;
			else if (this.looking('\\\n')) this.at += 2;
			else break;
		}
	}

	private comment() {
		if (this.char !== '#') return;
		const end = this.source.indexOf('\n', this.at);
		this.at = end === -1 ? this.source.length : end;
	}

	/** Past spaces, comments and line breaks. */
	private lines() {
		for (;;) {
			this.blanks();
			this.comment();
			if (this.char !== '\n') return;
			this.newline();
		}
	}

	private reserved(): string | null {
		return this.match(RESERVED)?.[0] ?? null;
	}

	private expect(word: string) {
		this.lines();
		if (this.at >= this.source.length && word !== '}')
			this.refuse(`a command with no ${word}`);
		// zsh has short forms of if and the loops without them.
		if (this.reserved() !== word) this.fail(`no ${word} where one belongs`);
		this.at += word.length;
	}

	/** Statements up to one of `ends`, a ) or the end. */
	private script(ends: readonly string[]): Script {
		return this.nested(() => {
			const statements: Script = [];
			for (;;) {
				this.lines();
				const reserved = this.reserved();
				if (
					this.at >= this.source.length ||
					this.char === ')' ||
					(reserved !== null && ends.includes(reserved)) ||
					(ends.includes('esac') && this.caseEnd())
				)
					return statements;
				const node = this.andOr();
				this.blanks();
				this.comment();
				let background = false;
				if (this.char === '&') {
					this.at++;
					background = true;
				} else if (this.char === ';' && !this.caseEnd()) {
					this.at++;
				} else if (
					this.char !== '\n' &&
					this.char !== ')' &&
					this.at < this.source.length &&
					!(ends.includes('esac') && this.caseEnd())
				) {
					this.unexpected();
				}

				statements.push({node, background});
			}
		});
	}

	/** Statements that must be there, up to `ends`, which stays unread. */
	private block(...ends: string[]): Script {
		const script = this.script(ends);
		if (script.length === 0) {
			if (this.at >= this.source.length) this.refuse('an unfinished block');
			this.fail('an empty block');
		}

		return script;
	}

	private caseEnd(): string | null {
		return this.match(/;;&|;;|;&|;\|/y)?.[0] ?? null;
	}

	private andOr(): ShellNode {
		let left = this.pipeline();
		for (;;) {
			this.blanks();
			const kind = this.looking('&&')
				? 'and'
				: this.looking('||')
					? 'or'
					: null;
			if (!kind) return left;
			this.at += 2;
			this.lines();
			left = {kind, left, right: this.pipeline()};
		}
	}

	private pipeline(): ShellNode {
		const reserved = this.reserved();
		if (reserved === '!') {
			this.at++;
			this.blanks();
			return {kind: 'not', node: this.pipeline()};
		}

		if (reserved === 'time') {
			this.at += 'time'.length;
			this.blanks();
			const option = this.match(/-p(?=\s)/y);
			if (option) this.at += option[0].length;
			this.blanks();
			// bash skips a -- here, and other shells run it.
			if (this.char === '-') this.fail('an option of time');
			return this.pipeline();
		}

		const nodes = [this.command()];
		for (;;) {
			this.blanks();
			if (this.char !== '|' || this.looking('||')) break;
			this.at += this.looking('|&') ? 2 : 1;
			this.lines();
			nodes.push(this.command());
		}

		return nodes.length === 1 ? nodes[0]! : {kind: 'pipeline', nodes};
	}

	private command(): ShellNode {
		const compound = this.compound();
		if (!compound) return this.functionByName() ?? this.simple();
		const redirects: Redirect[] = [];
		for (;;) {
			this.blanks();
			const redirect = this.redirect();
			if (!redirect) break;
			redirects.push(redirect);
		}

		return redirects.length === 0
			? compound
			: {kind: 'redirected', node: compound, redirects};
	}

	private compound(): ShellNode | null {
		if (this.char === '(') {
			if (this.looking('((')) {
				this.at += 2;
				return {kind: 'test', words: [this.arithmetic()]};
			}

			this.at++;
			const script = this.block();
			this.closeParen();
			return {kind: 'subshell', script};
		}

		const reserved = this.reserved();
		if (reserved === null) return null;
		const past = () => {
			this.at += reserved.length;
		};

		switch (reserved) {
			case '{': {
				past();
				const script = this.block('}');
				this.expect('}');
				return {kind: 'group', script};
			}

			case '[[': {
				past();
				return this.test();
			}

			case 'if': {
				past();
				return this.conditional();
			}

			case 'while':
			case 'until': {
				past();
				const condition = this.block('do');
				return {
					kind: 'loop',
					until: reserved === 'until',
					condition,
					body: this.loopBody(),
				};
			}

			case 'for':
			case 'select': {
				past();
				return this.forLoop(reserved === 'select');
			}

			case 'case': {
				past();
				return this.caseOf();
			}

			case 'function': {
				past();
				this.blanks();
				const name = this.match(/[A-Za-z_][\w:.-]*(?:[ \t]*\([ \t]*\))?/y)?.[0];
				if (!name) this.fail('a function with no name');
				this.at += name.length;
				return this.functionBody(name.replace(/[ \t]*\(.*$/, ''));
			}

			default: {
				if (ENDS_BLOCK.has(reserved)) this.refuse(`an unexpected ${reserved}`);
				if (MISPLACED.has(reserved)) this.fail(`an unexpected ${reserved}`);
				return null;
			}
		}
	}

	private closeParen() {
		if (this.char !== ')') this.refuse('a ( that never closes');
		this.at++;
	}

	private loopBody(): Script {
		this.expect('do');
		const body = this.block('done');
		this.expect('done');
		return body;
	}

	/** Past `if` or `elif`, through the `fi`. */
	private conditional(): ShellNode {
		const condition = this.block('then');
		this.expect('then');
		const body = this.block('elif', 'else', 'fi');
		let otherwise: Script = [];
		if (this.reserved() === 'elif') {
			this.expect('elif');
			return {
				kind: 'if',
				condition,
				body,
				otherwise: [
					{node: this.nested(() => this.conditional()), background: false},
				],
			};
		}

		if (this.reserved() === 'else') {
			this.expect('else');
			otherwise = this.block('fi');
		}

		this.expect('fi');
		return {kind: 'if', condition, body, otherwise};
	}

	private forLoop(selects: boolean): ShellNode {
		this.blanks();
		if (!selects && this.looking('((')) {
			this.at += 2;
			const node: ShellNode = {kind: 'test', words: [this.arithmetic()]};
			this.blanks();
			if (this.char === ';') this.at++;
			return {
				kind: 'loop',
				until: false,
				condition: [{node, background: false}],
				body: this.loopBody(),
			};
		}

		const name = this.match(NAME)?.[0];
		if (!name) this.fail('a loop with no variable');
		this.at += name.length;
		this.lines();
		let words: Word[] | null = null;
		if (this.reserved() === 'in') {
			this.at += 'in'.length;
			words = [];
			for (;;) {
				this.blanks();
				this.comment();
				if (this.char === ';' || this.char === '\n') break;
				words.push(this.word());
			}
		}

		if (this.char === ';') this.at++;
		// What a person picks isn't known, and an answer off the list is empty.
		return {
			kind: 'for',
			name,
			words: selects ? null : words,
			body: this.loopBody(),
		};
	}

	private caseOf(): ShellNode {
		// The bash of macOS ends the $( at the ) of a pattern.
		if (this.substituted) this.fail('a case inside $(…)');
		this.blanks();
		const subject = this.word();
		this.expect('in');
		const branches: CaseBranch[] = [];
		for (;;) {
			this.lines();
			if (this.reserved() === 'esac') break;
			if (this.char === '(') this.at++;
			const patterns: Word[] = [];
			for (;;) {
				this.blanks();
				patterns.push(this.word());
				this.blanks();
				if (this.char !== '|') break;
				this.at++;
			}

			this.closeParen();
			const body = this.script(['esac']);
			const end = this.caseEnd();
			if (end) this.at += end.length;
			else if (this.reserved() !== 'esac')
				this.refuse('a case that never ends');
			branches.push({patterns, body, continues: end !== null && end !== ';;'});
		}

		this.expect('esac');
		return {kind: 'case', subject, branches};
	}

	private test(): ShellNode {
		const words: Word[] = [];
		for (;;) {
			// A # is text in a regex such as ^(#|$), and a comment elsewhere.
			if (this.char === '#' && !/\s/.test(this.source[this.at - 1]!))
				this.fail('a # inside [[ ]]');
			this.lines();
			if (this.at >= this.source.length) this.refuse('a [[ that never closes');
			if (this.matches(/\]\](?=[\s;&|()<>]|$)/y)) {
				this.at += 2;
				return {kind: 'test', words};
			}

			if (this.matches(/[<>]\(/y)) this.fail('a <(…) inside [[ ]]');
			if (/[()<>|&]/.test(this.char)) this.at++;
			else words.push(this.word());
		}
	}

	private functionByName(): ShellNode | null {
		const head = this.match(FUNCTION_HEAD);
		if (!head) return null;
		this.at += head[0].length;
		return this.functionBody(head[1]!);
	}

	private functionBody(name: string): ShellNode {
		this.lines();
		const body = this.nested(() => this.compound());
		if (!body) this.fail('a function with no body');
		return {
			kind: 'function',
			name,
			body,
		};
	}

	private simple(): ShellNode {
		const command: SimpleCommand = {
			kind: 'simple',
			assignments: [],
			words: [],
			redirects: [],
		};
		const {assignments, words, redirects} = command;
		for (;;) {
			this.blanks();
			this.comment();
			const redirect = this.redirect();
			if (redirect) {
				redirects.push(redirect);
				continue;
			}

			if (
				this.at >= this.source.length ||
				(ENDS_WORD.has(this.char) && !this.matches(/[<>]\(/y))
			)
				break;
			const assigns = this.match(ASSIGNS);
			if (assigns && words.length === 0) {
				this.at += assigns[0].length;
				assignments.push({
					name: assigns[1]!,
					partial: Boolean(assigns[2] ?? assigns[3]),
					value: this.char === '(' ? this.array() : this.value(),
				});
			} else if (
				assigns &&
				DECLARES.has(words[0]!.source) &&
				this.source[this.at + assigns[0].length] === '('
			) {
				const start = this.at;
				this.at += assigns[0].length;
				const array = this.array();
				words.push({
					source: this.source.slice(start, this.at),
					parts: [
						{kind: 'text', text: assigns[0], quoted: false},
						...array.parts,
					],
				});
			} else {
				const word = this.word();
				// bash reads on to the ] of a[ #], and joins D\⏎=x.
				if (words.length === 0 || DECLARES.has(words[0]!.source)) {
					this.closesSubscript(word);
					if (SPLIT_NAME.test(word.source))
						this.fail('a name split by a line break');
				}

				words.push(word);
			}
		}

		if (assignments.length + words.length + redirects.length === 0)
			this.unexpected();
		return command;
	}

	private closesSubscript({source}: Word) {
		const count = (mark: string) => source.split(mark).length;
		if (
			SUBSCRIPT.test(source) &&
			source !== '[' &&
			source !== '[[' &&
			count('[') > count(']')
		)
			this.fail('a subscript with a space in it');
	}

	private redirect(): Redirect | null {
		const match = this.match(REDIRECT);
		if (!match) return null;
		const [descriptor] = /^\d*/.exec(match[0])!;
		const op = match[0].slice(descriptor.length);
		if (op.endsWith('>>|')) this.fail('a >>| redirect');
		// <(…) is a word of its own.
		if (
			(op === '<' || op === '>') &&
			this.source[this.at + match[0].length] === '('
		)
			return null;
		this.at += match[0].length;
		this.blanks();
		// zsh's >! overwrites the file after it.
		if (this.char === '!') this.fail('a >! redirect');
		const target = this.word();
		const redirect: Redirect = {op, descriptor, target, body: []};
		if (op === '<<' || op === '<<-') {
			if (target.parts.some(part => part.kind !== 'text'))
				this.fail('a heredoc with an expansion in its delimiter');
			const texts = target.parts.filter(part => part.kind === 'text');
			this.heredocs.push({
				redirect,
				delimiter: texts.map(({text}) => text).join(''),
				quoted: texts.some(({quoted}) => quoted),
				stripsTabs: op === '<<-',
			});
		}

		return redirect;
	}

	/** (a b c), past NAME=. Its elements aren't followed. */
	private array(): Word {
		const start = this.at;
		this.at++;
		const words: Word[] = [];
		for (;;) {
			this.lines();
			if (this.char === ')') break;
			if (this.at >= this.source.length) this.refuse('a ( that never closes');
			const word = this.word();
			this.closesSubscript(word);
			words.push(word);
		}

		this.at++;
		// a=(x)# goes on with the same word in bash.
		if (!/^[\s;&|)]?$/.test(this.char))
			this.fail('an array with more after its )');
		return {
			source: this.source.slice(start, this.at),
			parts: [opaque(words.flatMap(({parts}) => parts))],
		};
	}

	/** What follows NAME=, which may be nothing. */
	private value(): Word {
		return this.at >= this.source.length ||
			(ENDS_WORD.has(this.char) && !this.matches(/[<>]\(/y))
			? {source: '', parts: []}
			: this.word();
	}

	private word(): Word {
		const start = this.at;
		const parts: WordPart[] = [];
		while (this.at < this.source.length) {
			const {char} = this;
			if (this.matches(/[<>]\(/y)) {
				this.at += 2;
				parts.push({kind: 'process', script: this.substitution()});
				continue;
			}

			if (ENDS_WORD.has(char)) break;
			switch (char) {
				case '\\': {
					if (this.at + 1 >= this.source.length)
						this.fail('a backslash with nothing after it');
					if (!this.looking('\\\n'))
						addText(parts, this.source[this.at + 1]!, true);
					this.at += 2;
					break;
				}

				case "'": {
					addText(parts, this.singleQuoted(), true);
					break;
				}

				case '"': {
					this.at++;
					addText(parts, '', true);
					while (this.char !== '"') this.quotedPart(parts);
					this.at++;
					break;
				}

				case '$': {
					this.dollar(parts, false);
					break;
				}

				case '`': {
					parts.push(this.backticks(false));
					break;
				}

				default: {
					addText(parts, char, false);
					this.at++;
				}
			}
		}

		if (this.at === start) this.unexpected();
		const [only, ...more] = parts;
		// zsh ends a group at a bare }, so { a } always { b } runs b.
		if (
			more.length === 0 &&
			only?.kind === 'text' &&
			!only.quoted &&
			/^[{}]$/.test(only.text)
		)
			this.fail(`a ${only.text} that may start or end a block`);
		return {
			source: this.source.slice(start, this.at),
			parts,
		};
	}

	private singleQuoted(): string {
		const end = this.source.indexOf("'", this.at + 1);
		if (end === -1) this.refuse('a quote that never closes');
		const text = this.source.slice(this.at + 1, end);
		if (this.heredocs.length > 0 && text.includes('\n'))
			this.fail('a heredoc around a line break');
		this.at = end + 1;
		return text;
	}

	/** One piece of a double-quoted string or a heredoc body. */
	private quotedPart(parts: WordPart[]) {
		const {char} = this;
		if (char === '\n' && this.heredocs.length > 0)
			this.fail('a heredoc around a line break');
		switch (char) {
			case '': {
				return this.refuse('a quote that never closes');
			}

			case '$': {
				this.dollar(parts, true);
				break;
			}

			case '`': {
				parts.push(this.backticks(true));
				break;
			}

			case '\\': {
				const next = this.source[this.at + 1] ?? '';
				if (/[$`"\\]/.test(next)) addText(parts, next, true);
				else if (next !== '\n') addText(parts, `\\${next}`, true);
				this.at += 2;
				break;
			}

			default: {
				addText(parts, char, true);
				this.at++;
			}
		}
	}

	/** The script up to the ) of a $( or <( just read. */
	private substitution(): Script {
		const outer = {heredocs: this.heredocs, waits: this.outerWaits};
		this.outerWaits ||= this.heredocs.length > 0;
		this.heredocs = [];
		const {substituted} = this;
		this.substituted = true;
		const script = this.script([]);
		this.substituted = substituted;
		if (this.heredocs.length > 0) this.fail('a heredoc that never ends');
		this.closeParen();
		this.heredocs = outer.heredocs;
		this.outerWaits = outer.waits;
		return script;
	}

	private backticks(quoted: boolean): WordPart {
		let text = '';
		for (this.at++; this.char !== '`'; this.at++) {
			if (this.char === '') this.refuse('a backtick that never closes');
			const next = this.source[this.at + 1] ?? '';
			if (
				this.char === '\\' &&
				(/[$`\\]/.test(next) || (quoted && next === '"'))
			)
				this.at++;
			text += this.char;
		}

		this.at++;
		return {
			kind: 'substitution',
			script: new Parser(text, this.depth + 1).parseAll(),
			quoted,
		};
	}

	private dollar(parts: WordPart[], quoted: boolean) {
		this.at++;
		this.unbroken();
		const {char} = this;
		if (this.looking('((')) {
			this.at += 2;
			parts.push(...this.arithmetic().parts);
			return;
		}

		if (char === '(') {
			this.at++;
			parts.push({kind: 'substitution', script: this.substitution(), quoted});
			return;
		}

		if (char === '{') {
			parts.push(this.braced(quoted));
			return;
		}

		if (char === '[') this.fail('a $[ expansion');
		if (char === "'" && !quoted) {
			// Its escapes can spell any character.
			for (this.at++; this.char !== "'"; this.at++) {
				if (this.char === '\\') this.at++;
				if (this.char === '') this.refuse('a quote that never closes');
			}

			this.at++;
			parts.push(opaque([]));
		} else if (SPECIAL_PARAMETER.test(char)) {
			this.at++;
			parts.push(opaque([]));
		} else {
			const name = this.match(NAME)?.[0];
			if (!name) {
				// $"…" is a quoted string, and a $ before anything else is itself.
				if (char !== '"' || quoted) addText(parts, '$', true);
				return;
			}

			this.at += name.length;
			this.unbroken();
			// zsh reads $D[1] and $D:h as part of the expansion.
			parts.push(
				this.char === '[' || this.matches(/:[a-zA-Z&]/y)
					? opaque([])
					: {kind: 'parameter', name, quoted},
			);
		}
	}

	/** bash joins the lines around a backslash before it reads an expansion. */
	private unbroken() {
		if (this.looking('\\\n')) this.fail('an expansion split by a line break');
	}

	private braced(quoted: boolean): WordPart {
		const start = this.at + 1;
		const inner: WordPart[] = [];
		this.at = start;
		if (/[\s|]/.test(this.char)) this.fail('a ${ …; } substitution');
		while (this.char !== '}') {
			if (this.char === '') this.refuse('a ${ that never closes');
			this.unbroken();
			if (!quoted && this.looking("$'")) {
				this.dollar(inner, false);
			} else if (this.char === "'") {
				// Whether this is a quote depends on the operator and the shell.
				if (quoted) this.fail('a quote inside a quoted ${…}');
				this.singleQuoted();
			} else if (this.char === '"') {
				this.at++;
				while (this.char !== '"') this.quotedPart(inner);
				this.at++;
			} else if (!quoted && this.matches(/[<>=]\(/y)) {
				this.fail('a process substitution inside ${…}');
			} else {
				this.quotedPart(inner);
			}
		}

		const text = this.source.slice(start, this.at);
		this.at++;
		if (runsSubscript(text)) this.fail('a subscript that runs a command');
		if (/^[A-Za-z_]\w*$/.test(text))
			return {kind: 'parameter', name: text, quoted};
		// ${x@P} and ${(e)x} run what x holds; ${!x:=v} sets what x names.
		if (text.endsWith('@P') || text.startsWith('(') || /^!.*=/.test(text))
			this.fail('an expansion that evaluates a variable');
		const part = opaque(inner);
		if (/^\W*[A-Za-z_]\w*\[[^\]]*\[.*\]:{0,2}=/s.test(text))
			this.fail('a subscript in the subscript of what it sets');
		const sets = /^\W*([A-Za-z_]\w*)(?:\[[^\]]*\])?:{0,2}=/.exec(text)?.[1];
		return sets ? {...part, sets: [...part.sets, sets]} : part;
	}

	/** Past ((, through the )) that closes it. */
	private arithmetic(): Word {
		const start = this.at;
		const inner: WordPart[] = [];
		let depth = 1;
		while (depth > 0) {
			switch (this.char) {
				case '': {
					return this.fail('a (( that never closes');
				}

				// bash looks for the )) outside quotes, and zsh may not.
				case '"':
				case "'": {
					return this.fail('a quote inside ((');
				}

				// The ; of for ((i = 0; i < 3; i++)).
				case ';': {
					this.at++;
					break;
				}

				case '(': {
					depth++;
					this.at++;
					break;
				}

				case ')': {
					depth--;
					this.at++;
					break;
				}

				default: {
					this.unbroken();
					this.quotedPart(inner);
				}
			}
		}

		// $((a) | (b)) runs commands.
		if (this.char !== ')') this.fail('a (( that may be two subshells');
		this.at++;

		const source = this.source.slice(start, this.at - 2);
		const part = opaque(inner);
		const sets = [
			...source.matchAll(
				/([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*(?:(?:[-+*/%&|^]|<<|>>)?=(?!=)|\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)/g,
			),
		].map(match => (match[1] ?? match[2])!);
		return {
			source,
			parts: [{...part, sets: [...part.sets, ...sets]}],
		};
	}
}

/** One part that stands for `parts` where their value isn't followed. */
function opaque(
	parts: readonly WordPart[],
): Extract<WordPart, {kind: 'opaque'}> {
	return {
		kind: 'opaque',
		scripts: parts.flatMap(part => scriptsOf(part)),
		sets: parts.flatMap(part => (part.kind === 'opaque' ? part.sets : [])),
	};
}

/** The commands a part of a word runs. */
export function scriptsOf(part: WordPart): Script[] {
	switch (part.kind) {
		case 'text':
		case 'parameter': {
			return [];
		}

		case 'substitution':
		case 'process': {
			return [part.script];
		}

		case 'opaque': {
			return part.scripts;
		}
	}
}

function addText(parts: WordPart[], text: string, quoted: boolean) {
	const last = parts.at(-1);
	if (last?.kind === 'text' && last.quoted === quoted) last.text += text;
	else parts.push({kind: 'text', text, quoted});
}

/** Throws UnreadableShell for a syntax it doesn't know. */
export const parseShell = (command: string): Script =>
	new Parser(command).parseAll();

/** Whether a shell could run it at all, known syntax or not. */
export function couldRun(command: string): boolean {
	try {
		parseShell(command);
		return true;
	} catch (error) {
		return !(error instanceof UnreadableShell && error.invalid);
	}
}
