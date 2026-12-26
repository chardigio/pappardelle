import path from 'node:path';
import {createLogger} from './logger.ts';
import type {CheckoutLookup} from './space-target.ts';

const log = createLogger('envrc');

/** Whether the variable is a setting of Pappardelle's, which idow leaves to this reader. */
export function isOwnSetting(name: string): boolean {
	return name.startsWith('PAPPARDELLE_');
}

/** Where the body of an `if`, a loop, a `case` or a function starts on a line, and where one ends. */
const BODY_STARTS =
	/(?:^|;)\s*(?:then|do)\b|^\s*case\s.*\sin\s*$|(?:^|[)\s])\{\s*$/g;
const BODY_ENDS = /(?:^|;)\s*(?:(?:fi|done|esac)\b|\})/g;
/** An export after another command on its line, such as `[[ … ]] && export A=b`. */
const EXPORT_COMMAND =
	/(?:^|[;&|{]|\b(?:then|do|else)\s)\s*export(\s[^;&|#]*)/g;

/**
 * What the `export NAME=value` lines of an `.envrc` set, each value as bash
 * reads it, or null for a value that takes a shell to read. Other lines, such
 * as direnv's `dotenv` or `use node`, are skipped, except that a Pappardelle
 * setting is null where only a shell can tell whether it is set. A value may
 * use what `env` or a line above it sets; as when it is loaded, `env` wins.
 */
export function parseEnvrc(
	content: string,
	env: NodeJS.ProcessEnv,
): Map<string, string | null> {
	const exported = new Map<string, string | null>();
	const lookup = (name: string) => env[name] ?? exported.get(name) ?? undefined;
	let depth = 0;
	for (const rawLine of content.split('\n')) {
		const line = rawLine.trim();
		if (line.startsWith('#')) continue;
		let unread = line;
		for (;;) {
			const assignment = /^export\s+([A-Za-z_]\w*)=(.*)$/.exec(unread);
			if (!assignment || (depth > 0 && isOwnSetting(assignment[1]!))) break;
			const word = readWord(assignment[2]!, lookup);
			exported.set(assignment[1]!, word?.value ?? null);
			if (!word) break;
			unread = `export${word.rest}`;
		}

		for (const [, assignments] of unread.matchAll(EXPORT_COMMAND))
			for (const [, name] of assignments!.matchAll(/\s(PAPPARDELLE_\w+)(?==)/g))
				exported.set(name!, null);
		// The `then` of an elif starts no further body.
		const starts = line.startsWith('elif')
			? 0
			: [...line.matchAll(BODY_STARTS)].length;
		depth += starts - [...line.matchAll(BODY_ENDS)].length;
		depth = Math.max(0, depth);
	}

	return exported;
}

/** One piece of a word outside double quotes, and one inside them. */
const PIECE =
	/(?<quote>")|'(?<single>[^']*)'|\\(?<escaped>.)|(?<home>(?<=^|:)~(?![^/:\s]))|\$(?:(?<name>[A-Za-z_]\w*)|\{(?<braced>[A-Za-z_]\w*)\})|(?<plain>[^\s$`"'\\;&|<>()~]|(?<!^)~|\$(?![\w{([?!#@*$'"-]))/y;
const QUOTED_PIECE =
	/(?<quote>")|\\(?<escaped>[$`"\\])|\$(?:(?<name>[A-Za-z_]\w*)|\{(?<braced>[A-Za-z_]\w*)\})|(?<plain>[^$`"]|\$(?![\w{([?!#@*$-]))/y;

/**
 * The word `text` starts with, as bash reads the value of an assignment, and
 * the text after it. Null when reading it would run a command, or needs more
 * of the shell than quotes, backslashes, `~` and variables that are set.
 */
function readWord(
	text: string,
	lookup: (name: string) => string | undefined,
): {value: string; rest: string} | null {
	let value = '';
	let quoted = false;
	let at = 0;
	for (;;) {
		const pattern = quoted ? QUOTED_PIECE : PIECE;
		pattern.lastIndex = at;
		const piece = pattern.exec(text)?.groups;
		if (!piece) break;
		at = pattern.lastIndex;
		if (piece['quote']) quoted = !quoted;
		const variable = piece['home']
			? 'HOME'
			: (piece['name'] ?? piece['braced']);
		const read =
			variable === undefined
				? (piece['single'] ?? piece['escaped'] ?? piece['plain'] ?? '')
				: lookup(variable);
		// An unset name may be one the .envrc sets without exporting it.
		if (read === undefined) return null;
		value += read;
	}

	const rest = text.slice(at);
	return !quoted && /^(?:\s|$)/.test(rest) ? {value, rest} : null;
}

export type RepoEnvrc = {
	/** What the files add to the environment. What it already sets stays. */
	added: Record<string, string>;
	/** The variables left unset because their value takes a shell to read. */
	unread: Array<{name: string; file: string}>;
};

/**
 * Reads the `.envrc` of each root, an earlier one winning over a later one,
 * also where its value is left unread. `$PWD` in a file is the directory it is in, as under direnv.
 */
export async function readRepoEnvrc(
	roots: string[],
	env: NodeJS.ProcessEnv,
): Promise<RepoEnvrc> {
	const files = await Promise.all(
		[...new Set(roots)].map(async root => ({
			root,
			file: path.join(root, '.envrc'),
			content: await readEnvrc(path.join(root, '.envrc')),
		})),
	);
	const added: Record<string, string> = {};
	const unread: RepoEnvrc['unread'] = [];
	for (const {root, file, content} of files) {
		const before: NodeJS.ProcessEnv = {...env, ...added, PWD: root};
		for (const [name, value] of parseEnvrc(content, before)) {
			if (before[name] !== undefined) continue;
			if (unread.some(other => other.name === name)) continue;
			if (value === null) unread.push({name, file});
			else added[name] = value;
		}
	}

	return {added, unread};
}

async function readEnvrc(file: string): Promise<string> {
	try {
		return await Bun.file(file).text();
	} catch (e: unknown) {
		// ENOENT is the expected no-.envrc case — silent. Anything else (EACCES
		// after a chmod, EISDIR, EMFILE, etc.) is a warning, since the credentials,
		// database or backend in use may not be the ones the file names.
		if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
			log.warn(`Failed to read ${file}`, e as Error);
		}

		return '';
	}
}

/**
 * Loads the `.envrc` of the checkout the process runs in, then the main
 * checkout's for what is still unset: an untracked `.envrc` isn't in a space's
 * worktree. `mainRoot` can be the one this space's environment names, so it
 * counts only for a command run in that same repo. Called before anything reads
 * the environment, so credentials, the backend and the state settings are the
 * same for every command, even when Pappardelle was started from a shell or
 * tmux server without direnv.
 */
export async function loadRepoEnvrc(
	lookup: CheckoutLookup,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (lookup.kind !== 'checkout') return;
	const {repoName, repoRoot, mainRoot} = lookup.checkout;
	const {added, unread} = await readRepoEnvrc(
		path.basename(mainRoot) === repoName ? [repoRoot, mainRoot] : [repoRoot],
		env,
	);
	Object.assign(env, added);
	reportUnread(unread);
}

/** Lists the variables left unread in the rail, and Pappardelle's own on stderr too. */
export function reportUnread(unread: RepoEnvrc['unread']): void {
	for (const {name, file} of unread) {
		const message = `${file}: ignored ${name}, whose value takes a shell to read. Write the value out, or use only $NAME and ~ in it`;
		// Without one of its own, Pappardelle may be on another database or
		// backend than the file asks for.
		if (isOwnSetting(name)) {
			log.warn(message);
			console.error(message);
		} else {
			log.notice(message);
		}
	}
}
