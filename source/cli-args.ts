import {parseArgs} from 'node:util';

export const CLI_HELP = `
  Usage
    $ pappardelle [--profile <name>] [--yes] [prompt]
    $ pappardelle --resume <prompt or issue-key>
    $ pappardelle highlight <issue-key> [--focus]
    $ pappardelle send <issue-key> [text]
    $ pappardelle close <issue-key> [--yes]
    $ pappardelle send <issue-key> --keys <key>...
    $ pappardelle spaces [--json]
    $ pappardelle space get [issue-key] [--json] [--field <name>]...
    $ pappardelle space list [--json]
    $ pappardelle agent-profile list [--json]
    $ pappardelle read <issue-key> [--turns N] [--json]
    $ pappardelle companion <command...>
    $ pappardelle update [--restart-tuis | --no-restart-tuis]
    $ pappardelle restart [--hard [--yes]]
    $ pappardelle plugin install

  Description
    Interactive TUI for managing pappardelle workspaces.
    Displays worktree spaces in an fzf-style list with agent and
    companion panes for the selected space.

    If a prompt is provided, creates a new session directly without
    entering the interactive TUI. Prompts that are not an issue key or
    Linear URL ask before filing a new issue (pass --yes non-interactively).
    Existing workspaces resume automatically when opened by issue key.

  Commands
    highlight <key>  Select a row in the running TUI by issue key. With
                     --focus, also focus that space's agent pane
    link-pr <url>    Record a verified PR/MR for the current workspace
    send <key> [text]
                     Submit text as a prompt to the space's agent session.
                     Everything after the key is sent as is, flags
                     included. Reads stdin when no text is given
    close <key>      Close a space, same as x in the TUI
    send <key> --keys <key>
                     Press keys (tmux key names such as Escape, S-Tab, C-c,
                     M-Enter, C-Left, F5, PageUp, or one character) in the
                     space's agent, in order, without submitting anything.
                     Repeat --keys for several
    spaces           List open spaces with status, title, PR and branch
                     summary (--json for the full record)
    space get [key]  What a space is: its phase, title, worktree, branch,
                     profile, tmux sessions and panes, PR and status. With
                     no key, the space this runs in. See pappardelle space --help
    space list       The main space and every open space, as space get
    agent-profile list
                     The agent profiles a space can be opened on with
                     --agent-profile (--json with the files defining each)
    read <key>       Print the last turns of a space's conversation
                     (--turns N, default 5; --json)
    screen|state|wait|answer <key>
                     Watch another space's agent and answer its prompts.
                     See pappardelle state --help
    queue|schedule|schedules|unschedule
                     Wake another space's agent later with an OS timer
    tui panes|focus-log
                     Diagnostics for the running TUIs' panes
    companion        Run, type into, read, resize and close panes in a
                     space's companion. See pappardelle companion --help
    mcp              Serve these commands as MCP tools over stdio. Agents
                     start this
    mcp install      Add that server to Codex, OpenCode, Antigravity and Pi.
                     install.sh runs this
    update           Update Pappardelle to the latest release (same as U)
    restart          Restart this repo's TUI in place
    restart --hard   End every agent session, then restart every TUI
    plugin install   Install the plugin (skills, hooks and MCP tools) from this
                     install into Claude Code, Codex and agy. install.sh runs this

  Controls
    j/k or arrows  Navigate between spaces
    Enter          Focus the agent pane
    s / Option+s   Jump to the sous-chef (main space's agent)
    n              New space (create worktree + issue)
    x / Del        Close space
    o              Open workspace (apps, links, etc.)
    d              Open IDE
    /              Search spaces
    U              Update Pappardelle to the latest release
    ?              All keys
    q/Ctrl+C       Quit

  Options
    --profile <name>    Use a configured profile instead of automatic selection
    --agent-profile <name>
                        Launch the space's agent on this agent profile,
                        which the space keeps. Not applied to an agent
                        already running
    --resume            Skip the initialization prompt when opening a space
    --no-resume         Enable the initialization prompt for an existing space
    --wait              After opening a space, wait up to 60s for its agent to
                        start; exit 3 if it isn't confirmed
    --no-layout         Don't set up tmux pane layout (run standalone)
    --workspace         Outer workspace root when linking a nested repository
    --restart-tuis      After update, restart running TUIs without asking
    --no-restart-tuis   After update, leave running TUIs alone and print a hint
    --yes               Skip the confirmation for close, restart --hard, or
                        filing a new issue from a description

  Examples
    $ pappardelle              # Run with tmux layout
    $ pappardelle --no-layout  # Run standalone (list only)
    $ pappardelle "fix auth bug"  # Confirm, then file a new issue and open a space
    $ pappardelle --yes "fix auth bug"  # File a new issue without asking
    $ pappardelle --profile mobile "fix auth bug"  # Select the mobile profile
    $ pappardelle --resume STA-313  # Reopen without an initialization prompt
    $ pappardelle --agent-profile codex STA-313  # Open STA-313 on codex from now on
    $ pappardelle --resume --wait STA-313  # Reopen, then wait for its agent
    $ pappardelle highlight STA-313  # Highlight row in running TUI
    $ pappardelle highlight main --focus  # Jump to the sous-chef's agent pane
    $ pappardelle send 313 "fix the failing tests"  # Prompt STA-313's agent
    $ pappardelle send 313 --keys Escape  # Interrupt STA-313's agent
    $ pappardelle close STA-313 --yes  # Close STA-313 without asking
    $ pappardelle companion hunk diff --watch  # Show a diff in this space's companion
    $ pappardelle update       # Update, then ask before restarting running TUIs
    $ pappardelle restart      # Restart this repo's TUI in place
    $ pappardelle restart --hard  # End agent sessions, restart every TUI
`;

export const SPACE_USAGE = `Usage: pappardelle space get [issue-key] [--json] [--field <name>]...
       pappardelle space list [--json]`;

export const SPACE_HELP = `
	Usage
	  $ pappardelle space get [issue-key] [--json] [--field <name>]...
	  $ pappardelle space list [--json]

	space get prints what Pappardelle knows about a space, from its stores:
	repo, key, phase (starting, open, closing or closed), title, worktreePath,
	branch, profile, agentSessions, tmux (socket, socketFlag, agentSession,
	companionSession, agentTarget, companionTarget), panes (agent, companion),
	prNumber, prLinks, pipeline, unresolvedCommentCount, status and
	runtimeUnavailable (why the runtime could not be asked, else null). With no
	key it answers for the space it runs in: PAPPARDELLE_SPACE, else the
	worktree or main checkout that holds the working directory.

	space list prints the main space, then every open space in the rail's order.

	Options
	  --json          Print the record as JSON
	  --field <name>  Print one field, such as profile or tmux.agentTarget: a
	                  string bare, an object as JSON, nothing for null. Repeat
	                  for several, printed as one JSON object keyed by name

	Exit codes
	  0  Printed
	  1  No such space, or not in a space and no key given
	  2  Usage
	  3  A state store could not be read. space list still prints the
	     spaces it could read and names each one it could not
	  4  The terminal runtime could not be asked about the agent. For a
	     registered space the record is still printed, its status the hook's
	     last record and runtimeUnavailable saying why; for a key the
	     registry lacks, nothing is printed, since only the runtime can tell
	     whether that space is starting
`;

export const AGENT_PROFILE_USAGE =
	'Usage: pappardelle agent-profile list [--json]';

export const AGENT_PROFILE_HELP = `
	Usage
	  $ pappardelle agent-profile list [--json]

	Lists the agent profiles a space can be opened on, one name per line: the
	built-in claude and every entry under agent_profiles: in the merged config.
	Pass one to pappardelle --agent-profile <name> to open a space on it.

	Options
	  --json  Print [{name, sources}], sources being the config files that
	          define the profile, highest priority first ([] for the built-in
	          claude)

	Exit codes
	  0  Printed
	  2  Usage
	  3  The config could not be read
`;

const flagTypes = {
	profile: 'string',
	'agent-profile': 'string',
	resume: 'boolean',
	wait: 'boolean',
	workspace: 'string',
	layout: 'boolean',
	// Unset unless passed: `update` asks on a TTY only when neither
	// --restart-tuis nor --no-restart-tuis was.
	'restart-tuis': 'boolean',
	hard: 'boolean',
	yes: 'boolean',
	'teardown-only': 'boolean',
	focus: 'boolean',
	json: 'boolean',
	turns: 'number',
} as const satisfies Record<string, 'string' | 'boolean' | 'number'>;

type Flag = keyof typeof flagTypes;
type CamelCase<S extends string> = S extends `${infer Head}-${infer Tail}`
	? `${Head}${Capitalize<CamelCase<Tail>>}`
	: S;
type FlagValues = {string: string; boolean: boolean; number: number};

export type CliFlags = {
	[F in Flag as CamelCase<F>]?: FlagValues[(typeof flagTypes)[F]];
} & {layout: boolean; help: boolean; version: boolean};

export type Cli = {input: string[]; flags: CliFlags};

/** A command line Pappardelle can't run: print the message and exit 2. */
export class CliUsageError extends Error {
	constructor(problem: string) {
		super(`${problem}\nRun pappardelle --help for usage`);
	}
}

const negativeNumber = /^-(\d+(\.\d+)?|\.\d+)$/;
const dashesOnly = /^-{3,}(=|$)/;

const coercesToNumber = (value: string) =>
	/^0x[\da-f]+$/i.test(value) ||
	(!/^0[^.]/.test(value) && /^-?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/.test(value));

const unquoted = (value: string) =>
	value.length > 1 &&
	(value.startsWith('"') || value.startsWith("'")) &&
	value.endsWith(value[0]!)
		? value.slice(1, -1)
		: value;

const longTakesNext = (next: string) =>
	!next.startsWith('-') || negativeNumber.test(next);
const shortTakesNext = (next: string) =>
	!/^--?[^-]/.test(next) || negativeNumber.test(next);
const dottedTakesNext = (next: string) => !next.startsWith('-');

const camelCase = (flag: string) =>
	flag.replaceAll(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

const flagNamed = (name: string): Flag | undefined =>
	[name, name.replaceAll(/[A-Z]/g, c => `-${c.toLowerCase()}`)].find(
		(spelling): spelling is Flag => Object.hasOwn(flagTypes, spelling),
	);

const helpAndVersion = new Set(['help', 'h', 'version']);

// Pappardelle's own flags, by any spelling it reads them by.
const isOwnFlag = (arg: string) => {
	const name = arg.replace(/^--?/, '').split('=', 1)[0]!;
	if (!arg.startsWith('--')) return [...name].every(letter => letter === 'h');
	return [name, name.replace(/^no-/, '')].some(
		spelling =>
			flagNamed(spelling) !== undefined || helpAndVersion.has(spelling),
	);
};

// These are the rules meow (yargs-parser) parsed by, so commands people and
// scripts already type mean the same: flags go anywhere among the words, a
// flag Pappardelle doesn't know is ignored but takes the word after it as its
// value, `--no-<flag>` turns a boolean off, and a negative number is a word.
export function parseCli(argv: readonly string[] = process.argv.slice(2)): Cli {
	// `send` reads its key and text from raw argv (parseSendArgs).
	const args = argv[0] === 'send' ? ['send'] : [...argv];
	const {tokens} = parseArgs({
		args,
		strict: false,
		allowPositionals: true,
		tokens: true,
	});
	const input: string[] = [];
	const known: Record<string, unknown> = {};
	const unknown = new Map<string, unknown>();
	const repeated = new Set<Flag>();
	const read = new Set<number>();

	const set = (name: string, raw: string | boolean | undefined) => {
		const flag = flagNamed(name);
		if (flag === undefined) {
			unknown.set(
				name,
				unknown.has(name) ||
					(typeof raw === 'string' && coercesToNumber(raw) ? Number(raw) : raw),
			);
			return;
		}

		const type = flagTypes[flag];
		const key = camelCase(flag);
		const previous = known[key];
		const value =
			type === 'boolean'
				? raw === true || raw === 'true'
				: type === 'number' && raw !== undefined
					? Number(raw)
					: raw;
		// yargs-parser reads a number flag given again as 1 as a count, so
		// `--turns 5 --turns 1` is 6 turns.
		if (value === 1 && typeof previous === 'number') {
			known[key] = previous + 1;
			return;
		}

		if (type !== 'boolean' && previous !== undefined) repeated.add(flag);
		known[key] = value;
	};

	const valueAfter = (
		name: string,
		index: number,
		takesNext: (next: string) => boolean,
	) => {
		const flag = flagNamed(name);
		const type = flag && flagTypes[flag];
		const next = args[index + 1];
		if (type === 'boolean') {
			if (next !== 'true' && next !== 'false') return true;
			read.add(index + 1);
			return next;
		}

		if (next !== undefined && takesNext(next)) {
			read.add(index + 1);
			return next;
		}

		return type === 'string' ? '' : type === 'number' ? undefined : true;
	};

	const readShortGroup = (arg: string, index: number) => {
		read.add(index);
		for (let at = 1; at < arg.length - 1; at++) {
			const letter = arg[at]!;
			const rest = arg.slice(at + 1);
			const following = at < arg.length - 2 ? arg[at + 1] : undefined;
			if (following === '=') {
				set(letter, arg.slice(at + 2));
				return;
			}

			if (
				rest !== '-' &&
				((/[A-Za-z]/.test(letter) && /^-?\d+(\.\d*)?(e-?\d+)?$/.test(rest)) ||
					(following !== undefined && /\W/.test(following)))
			) {
				set(letter, rest);
				return;
			}

			set(letter, rest === '-' ? rest : true);
		}

		const last = arg.at(-1)!;
		if (last !== '-') set(last, valueAfter(last, index, shortTakesNext));
	};

	for (const token of tokens) {
		if (read.has(token.index) || token.kind === 'option-terminator') continue;
		if (token.kind === 'positional') {
			input.push(token.value);
			continue;
		}

		const arg = args[token.index]!;
		// A word with whitespace in it was quoted as text. Any other flag-shaped
		// word that isn't Pappardelle's is a typo before the first word of the
		// input, and text after it: a prompt such as `fix the -x flag` is the
		// user's words.
		const isText =
			/\s/.test(arg) ||
			negativeNumber.test(arg) ||
			dashesOnly.test(arg) ||
			(input.length > 0 && !isOwnFlag(arg));
		if (isText) {
			input.push(arg);
			read.add(token.index);
		} else if (!isOwnFlag(arg)) {
			throw new CliUsageError(`Unknown flag ${arg.split('=', 1)[0]}`);
		} else if (/^-.\..+=/.test(arg)) {
			read.add(token.index);
			const [, name, value] = /^-([^=]+)=([\s\S]*)$/.exec(arg) ?? [];
			if (name !== undefined) set(name, value);
		} else if (/^-.\..+/.test(arg)) {
			read.add(token.index);
			const name = arg.slice(1);
			set(name, valueAfter(name, token.index, dottedTakesNext));
		} else if (!token.rawName.startsWith('--')) {
			readShortGroup(arg, token.index);
		} else if (token.inlineValue) {
			set(token.name, unquoted(token.value!));
		} else if (token.name.startsWith('no-')) {
			set(token.name.slice(3), false);
		} else {
			set(token.name, valueAfter(token.name, token.index, longTakesNext));
		}
	}

	const once = (Object.keys(flagTypes) as Flag[]).find(flag =>
		repeated.has(flag),
	);
	if (once !== undefined) {
		throw new CliUsageError(
			`The flag --${camelCase(once)} can only be set once.`,
		);
	}

	return {
		input,
		flags: {
			...(known as Partial<CliFlags>),
			layout: (known['layout'] as boolean | undefined) ?? true,
			// A --help after `send` is text for the agent.
			help:
				input[0] !== 'send' && Boolean(unknown.get('help') || unknown.get('h')),
			version: args.length === 1 && args[0] === '--version',
		},
	};
}

const subcommands = {
	close: {
		usage: 'pappardelle close <issue-key> [--yes]',
		// --teardown-only is internal: a self-close hands the session kill to a
		// detached copy of itself, because the kill ends the calling process.
		flags: ['--yes', '--teardown-only'],
		help: `
	Usage
	  $ pappardelle close <issue-key> [--yes]

	Closes a space, same as x in the TUI: runs its pre_workspace_deinit
	hooks, ends its agent and companion sessions, and removes it from the
	list. The worktree stays on disk. A running TUI drops the row within
	10 seconds. On a terminal it asks first.

	Options
	  --yes  Skip the confirmation. Required when not run from a terminal
`,
	},
	restart: {
		usage: 'pappardelle restart [--hard [--yes]]',
		flags: ['--hard', '--yes'],
		help: `
	Usage
	  $ pappardelle restart [--hard [--yes]]

	Restarts this repo's TUI in its tmux pane on the build that ran this
	command, then waits for it to report ready. Your terminal stays attached,
	and agent and companion sessions keep running. Exits non-zero when the
	TUI is not confirmed on that build.

	Options
	  --hard  End every agent and companion session, then restart every TUI
	  --yes   Skip --hard's confirmation
`,
	},
	update: {
		usage: 'pappardelle update [--restart-tuis | --no-restart-tuis]',
		flags: ['--restart-tuis', '--no-restart-tuis'],
		help: `
	Usage
	  $ pappardelle update [--restart-tuis | --no-restart-tuis]

	Installs the latest release (same as U in the TUI). Running TUIs stay on
	the old build until they restart; on a terminal it asks first.

	Options
	  --restart-tuis      Restart running TUIs without asking. Exits non-zero
	                      when one is not confirmed running afterwards
	  --no-restart-tuis   Leave running TUIs alone and print a hint
`,
	},
	mcp: {
		usage: 'pappardelle mcp [install]',
		flags: [],
		help: `
	Usage
	  $ pappardelle mcp
	  $ pappardelle mcp install

	mcp serves Pappardelle's commands as MCP tools over stdio, for the session
	that started it. Agents start this, so you shouldn't need to. Outside a repo
	with a .pappardelle.yml it serves no tools.

	mcp install adds that server to each of Codex, OpenCode, Antigravity and Pi
	that is installed, and auto-approves its companion tools where the agent asks
	first. install.sh runs this. Claude Code gets both from the plugin.
`,
	},
	'plugin install': {
		usage: 'pappardelle plugin install',
		flags: [],
		help: `
	Usage
	  $ pappardelle plugin install

	Installs the Pappardelle plugin (skills, hooks and MCP tools) from this
	install into Claude Code, Codex and agy, skipping any that isn't installed.
	  Claude Code: points pappardelle-marketplace at the install; it loads the
	    plugin in place, so a new install takes effect after /reload-plugins.
	    Removes the hooks older installs merged into ~/.claude/settings.json.
	  Codex: installs the plugin's skills, and points the session hook in
	    ~/.codex/hooks.json at the install.
	  agy: links ~/.gemini/config/plugins/pappardelle to the install. Restart
	    open agy sessions to load it (agy has no /reload-plugins).
	Files it changes are backed up to <file>.pappardelle.bak first.
`,
	},
} as const;

// The prompt is read from raw argv because parseCli would pull anything
// flag-shaped out of it.
// Only --keys and --force right after the key are flags, so a prompt that
// mentions them later on is still sent as text.
export function parseSendArgs(argv: readonly string[]): {
	key?: string;
	text: string;
	keys: string[];
	force: boolean;
} {
	const [key, ...rest] = argv.slice(argv.indexOf('send') + 1);
	if (key === undefined || key.startsWith('-'))
		return {text: '', keys: [], force: false};
	const keys: string[] = [];
	let force = false;
	for (;;) {
		if (rest[0] === '--force') {
			rest.shift();
			force = true;
		} else if (rest[0] === '--keys' || rest[0]?.startsWith('--keys=')) {
			const flag = rest.shift()!;
			const value = flag === '--keys' ? rest.shift() : flag.slice(7);
			if (value) keys.push(value);
		} else {
			break;
		}
	}

	// A --force typed after the text is still the flag; text that really ends
	// in --force goes on stdin. One inside the text is text.
	const trailing = rest.length > 1 && rest.at(-1) === '--force';
	return {
		key,
		text: (trailing ? rest.slice(0, -1) : rest).join(' '),
		keys,
		force: force || trailing,
	};
}

export function unexpectedSubcommandArgs(
	input: readonly string[],
): string | null {
	const name = input[0];
	if ((name !== 'restart' && name !== 'update') || input.length <= 1) {
		return null;
	}

	return `Unknown command pappardelle ${input.join(' ')}\nUsage: ${subcommands[name].usage}`;
}

export type SubcommandGate =
	| {action: 'run'}
	| {action: 'help'; text: string}
	| {action: 'reject'; message: string};

// `close`, `restart` and `update` act on live spaces or TUIs and `plugin
// install` rewrites Claude Code settings, so a flag they don't know must stop
// them. parseCli ignores flags it doesn't know and answers --help with the
// top-level help.
export function subcommandGate(argv: readonly string[]): SubcommandGate {
	// Any other `plugin ...` is a typo, not a prompt, and as a prompt it would
	// create a workspace.
	const name = argv[0] === 'plugin' ? 'plugin install' : argv[0];
	if (name === undefined || !Object.hasOwn(subcommands, name)) {
		return {action: 'run'};
	}

	const {usage, flags, help} = subcommands[name as keyof typeof subcommands];
	const given = argv.filter(arg => arg.startsWith('-'));
	if (given.some(arg => arg === '--help' || arg === '-h')) {
		return {action: 'help', text: help};
	}

	if (
		name === 'plugin install' &&
		argv.filter(arg => !arg.startsWith('-')).join(' ') !== 'plugin install'
	) {
		return {
			action: 'reject',
			message: `Unknown command pappardelle ${argv.join(' ')}\nUsage: ${usage}`,
		};
	}

	if (
		name === 'mcp' &&
		!['mcp', 'mcp install'].includes(
			argv.filter(arg => !arg.startsWith('-')).join(' '),
		)
	) {
		return {
			action: 'reject',
			message: `Unknown command pappardelle ${argv.join(' ')}\nUsage: ${usage}`,
		};
	}

	const unknown = given.find(
		arg => !(flags as readonly string[]).includes(arg),
	);
	if (unknown !== undefined) {
		return {
			action: 'reject',
			message: `Unknown flag ${unknown} for pappardelle ${name}\nUsage: ${usage}\nRun pappardelle ${name} --help for details`,
		};
	}

	if (given.includes('--restart-tuis') && given.includes('--no-restart-tuis')) {
		return {
			action: 'reject',
			message: `--restart-tuis and --no-restart-tuis can't be combined\nUsage: ${usage}`,
		};
	}

	return {action: 'run'};
}
