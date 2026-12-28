// What awk, sed and sqlite3 run and write from the script they are given:
// awk's system() and pipes, sed's e and w, sqlite3's .shell. A script file
// isn't read, as python x.py isn't.

import {valuesAfter} from './approve-links.ts';
import type {ExpandedWord} from './shell-walk.ts';

export type ScriptActions = {
	/** The commands it runs, with a $NAME for each part that isn't known. */
	runs: string[];
	/** The files it writes. */
	writes: string[];
	/** Whether all of the script could be read. */
	read: boolean;
};

/** A command that comes from what the program reads. */
const FROM_INPUT = '$input';

type ScriptReader = (args: readonly ExpandedWord[]) => ScriptActions;

const valuesOf = ({values, spelled}: ExpandedWord): readonly string[] =>
	values ?? [spelled];

/** The scripts that several -e make, one for each value a word can have. */
function together(words: readonly ExpandedWord[]): string[] {
	const each = words.map(word => valuesOf(word));
	return Array.from(
		{length: Math.max(0, ...each.map(values => values.length))},
		(_, index) =>
			each.map(values => values[index % values.length] ?? '').join('\n'),
	);
}

type ScriptOptions = {
	/** The options that give the script, and those that name a file of it. */
	script: RegExp;
	file: RegExp;
	/** The other options whose value is a word of its own. */
	takesValue: RegExp;
	/** `known`: whether no variable is left in the script. */
	read: (script: string, known: boolean) => ScriptActions;
};

/** Reads the scripts a program is given by option or as its first operand. */
const readerOf =
	(options: ScriptOptions): ScriptReader =>
	args => {
		const words = scriptWords(args, options);
		const known = words.every(({values}) => values);
		const scripts = together(words).map(script => options.read(script, known));
		return {
			runs: scripts.flatMap(({runs}) => runs),
			writes: scripts.flatMap(({writes}) => writes),
			// A variable may hold what makes it one that can be read.
			read: !known || scripts.every(({read}) => read),
		};
	};

const readAwk = readerOf({
	script: /^(?:-e|--source(?:=|$))/,
	file: /^(?:-[fE]|--(?:file|exec)(?:=|$))/,
	takesValue: /^(?:-[Filv]|--(?:assign|field-separator|include|load))$/,
	read: awkActions,
});
const readSed = readerOf({
	script: /^(?:-[EnrsuzB]*e|--e[a-z]*(?:=|$))/,
	file: /^(?:-[EnrsuzB]*f|--fi[a-z]*(?:=|$))/,
	takesValue: /^(?:-[Ensruz]*l|--l[a-z-]*)$/,
	read: sedActions,
});
/** sqlite3 runs .shell and .system, which it lets be shortened. */
const readSqlite: ScriptReader = args => ({
	runs: args
		.flatMap(word => valuesOf(word))
		.flatMap(value => /^\.(?:sh|sy)\w*\s+(.+)$/s.exec(value)?.slice(1) ?? []),
	writes: [],
	read: true,
});

/** What the scripts in a program's arguments run and write, by program. */
export const SCRIPT_READERS: ReadonlyMap<string, ScriptReader> = new Map([
	['awk', readAwk],
	['gawk', readAwk],
	['mawk', readAwk],
	['sed', readSed],
	['gsed', readSed],
	['sqlite3', readSqlite],
]);

/** The words of the script: each -e, or else the first operand. */
function scriptWords(
	args: readonly ExpandedWord[],
	{script, file, takesValue}: ScriptOptions,
): readonly ExpandedWord[] {
	const given = valuesAfter(args, script);
	if (given.length > 0 || args.some(({spelled}) => file.test(spelled)))
		return given;
	const first = args.find(({spelled}, index) => {
		const before = args[index - 1]?.spelled ?? '';
		// macOS takes the suffix of -i as a word: sed -i '' p x.
		const isSuffix = /^-\w*i$/i.test(before) && /^(?:\.\w+)?$/.test(spelled);
		return !/^-./.test(spelled) && !isSuffix && !takesValue.test(before);
	});
	return first ? [first] : [];
}

type AwkToken = {text: string; string?: string};

const AWK_REGEX = /\/(?:[^/\\\n[]|\\.|\[(?:\\.|[^\]\\\n])*\])*\//y;
const AWK_TOKEN =
	/#[^\n]*|"((?:[^"\\]|\\.)*)"|[A-Za-z_]\w*|\d[\w.]*|\|\||\|&|&&|\s*\n|[^\S\n]+|./sy;
/** What an operand ends with, after which a / divides, unless it's a word. */
const AWK_OPERAND =
	/^(?!(?:case|do|else|in|print|printf|return)$).*[\w)\]$"]$/s;

function awkTokens(script: string): AwkToken[] {
	const tokens: AwkToken[] = [];
	for (let at = 0; at < script.length; ) {
		const before = tokens.at(-1)?.text ?? '';
		const token =
			script[at] === '/' && !AWK_OPERAND.test(before) ? AWK_REGEX : AWK_TOKEN;
		token.lastIndex = at;
		AWK_TOKEN.lastIndex = at;
		const [text, string] = token.exec(script) ?? AWK_TOKEN.exec(script)!;
		at += text.length;
		if (string !== undefined) tokens.push({text, string: awkString(string)});
		else if (text.includes('\n') || !/^[\s#]/.test(text))
			tokens.push({text: text.trim() || '\n'});
	}

	return tokens;
}

const awkString = (written: string): string =>
	written.replaceAll(
		/\\(?:([0-7]{1,3})|x([\da-fA-F]{1,2})|(.))/gs,
		(_, octal?: string, hex?: string, char?: string) => {
			if (char) return {n: '\n', t: '\t'}[char] ?? char;
			return String.fromCodePoint(
				Number.parseInt(octal ?? hex!, octal ? 8 : 16),
			);
		},
	);

/** An expression as a shell command: "date -d " $1 is date -d $input. */
function awkCommand(tokens: readonly AwkToken[]): string {
	let command = '';
	for (const {text, string} of tokens) {
		if (string !== undefined) command += string;
		else if (!/^[()]$/.test(text) && !command.endsWith(FROM_INPUT))
			command += FROM_INPUT;
	}

	return command;
}

/** The commands it can be, when it is a variable: c = "date"; c | getline. */
function awkCommands(
	expression: readonly AwkToken[],
	tokens: readonly AwkToken[],
): string[] {
	const [name, ...more] = expression.filter(({text}) => !/^[()]$/.test(text));
	const set =
		more.length === 0 && name?.string === undefined
			? tokens.flatMap(({text}, index) =>
					text === name?.text &&
					tokens[index + 1]?.text === '=' &&
					tokens[index + 2]?.text !== '='
						? [awkCommand(awkExpression(tokens.slice(index + 2)))]
						: [],
				)
			: [];
	return set.length > 0 ? set : [awkCommand(expression)];
}

const AWK_ENDS = /^(?:[;{}\n,!]|&&|\|\||\|&?)$/;

/** The tokens of an expression, up to what ends it. */
function awkExpression(tokens: readonly AwkToken[]): readonly AwkToken[] {
	let depth = 0;
	const end = tokens.findIndex(({text}) => {
		if (/^[([]$/.test(text)) depth++;
		else if (/^[)\]]$/.test(text)) depth--;
		return depth < 0 || (depth === 0 && AWK_ENDS.test(text));
	});
	return end === -1 ? tokens : tokens.slice(0, end);
}

const MIRRORED: Readonly<Record<string, string>> = {
	'(': ')',
	')': '(',
	'[': ']',
	']': '[',
};

/** The tokens of the expression that ends where these do. */
const awkExpressionBefore = (tokens: readonly AwkToken[]): AwkToken[] =>
	awkExpression(
		tokens
			.toReversed()
			.map(token => ({...token, text: MIRRORED[token.text] ?? token.text})),
	).toReversed();

function awkActions(script: string): ScriptActions {
	const tokens = awkTokens(script);
	const runs = tokens.flatMap(({text}, index) => {
		if (!/^(?:system|\|&?)$/.test(text)) return [];
		const rest = tokens.slice(index + 1);
		const next = rest[0]?.text;
		if (text === 'system')
			return next === '('
				? awkCommands(awkExpression(rest.slice(1)), tokens)
				: [];
		return awkCommands(
			next === 'getline'
				? awkExpressionBefore(tokens.slice(0, index))
				: awkExpression(rest),
			tokens,
		);
	});
	// The gate looks for print > "file" in the words of any script.
	return {runs, writes: [], read: true};
}

/** [^/] and [[:space:]/], where a / ends no pattern. */
const SED_BRACKETS = /\[\^?\]?(?:\[:\w+:\]|[^\]\n])*\]/y;

function sedActions(script: string, known: boolean): ScriptActions {
	const runs: string[] = [];
	const writes: string[] = [];
	let at = 0;
	const take = (pattern: string): RegExpExecArray | null => {
		const sticky = new RegExp(pattern, 'sy');
		sticky.lastIndex = at;
		const found = sticky.exec(script);
		if (found) at = sticky.lastIndex;
		return found;
	};

	/** Goes past the next `delimiter`, or says there is none. */
	const upTo = (delimiter: string, {brackets}: {brackets: boolean}) => {
		while (at < script.length) {
			SED_BRACKETS.lastIndex = at;
			if (script[at] === delimiter) {
				at++;
				return true;
			}

			if (script[at] === '\\') at += 2;
			else if (brackets && SED_BRACKETS.test(script))
				at = SED_BRACKETS.lastIndex;
			else at++;
		}

		return false;
	};

	const address = () => {
		// "$end,\$p" and "1,$((n-1))p"
		if (!known && take(String.raw`\\\$|\$(?:\w+|\{[^}]*\}|\(+[^)]*\)+)`))
			return true;
		if (take(String.raw`\d+(?:~\d+)?|\$|[+~]\d+`)) return true;
		const pattern = take(String.raw`/|\\([^\n\\])`);
		return (
			!pattern ||
			(upTo(pattern[1] ?? '/', {brackets: true}) && take('[IM]*') !== null)
		);
	};

	const unread = {runs, writes, read: false};
	for (;;) {
		take(String.raw`[\s;}]*`);
		if (at >= script.length) return {runs, writes, read: true};
		if (!address()) return unread;
		if (take(String.raw`\s*,\s*`) && !address()) return unread;
		take(String.raw`[\s!]*`);
		const command = script[at++] ?? '';
		if (command === '{') continue;
		if (/[sy]/.test(command)) {
			const delimiter = script[at++] ?? '\n';
			if (
				!upTo(delimiter, {brackets: command === 's'}) ||
				!upTo(delimiter, {brackets: false})
			)
				return unread;
			const [, flags = '', file] = take(
				String.raw`([egIiMmp\d]*)(?:w[^\S\n]*([^\n]*))?`,
			)!;
			if (flags.includes('e')) runs.push(FROM_INPUT);
			if (file) writes.push(file);
		} else if (/[eWw]/.test(command)) {
			const rest = take(String.raw`[^\S\n]*([^\n]*)`)![1]!;
			if (command === 'e') runs.push(rest || FROM_INPUT);
			else writes.push(rest);
		} else if (/[aci]/.test(command)) {
			take(String.raw`(?:\\.|[^\\\n])*`);
		} else if (/[#rRv]/.test(command)) {
			take(String.raw`[^\n]*`);
		} else if (/[:btT]/.test(command)) {
			take('[^\\n;}]*');
		} else if (/[lLqQ]/.test(command)) {
			take(String.raw`\s*\d*`);
		} else if (!/[=dDgGhHnNpPxzF]/.test(command)) {
			return unread;
		}

		if (!take(String.raw`[^\S\n]*(?=[\n;}#]|$)`)) return unread;
	}
}
