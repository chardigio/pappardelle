import {isSuperviseVerb} from './supervise-args.ts';

export const CLI_HELP = `
  Usage
    $ pappardelle [--profile <name>] [--yes] [prompt]
    $ pappardelle --resume <prompt or issue-key>
    $ pappardelle --parent <space-key> <issue-key>
    $ pappardelle highlight <issue-key> [--focus]
    $ pappardelle send <issue-key> [text]
    $ pappardelle close <issue-key> [--yes]
    $ pappardelle station-chef [issue-key]
    $ pappardelle promote [issue-key]
    $ pappardelle reparent <issue-key>... (--parent <key> | --detach)
    $ pappardelle send <issue-key> --keys <key>...
    $ pappardelle spaces [--json]
    $ pappardelle space get [issue-key] [--json] [--field <name>]... [--agent-profile <name>]
    $ pappardelle space list [--json]
    $ pappardelle agent-profile list [--json]
    $ pappardelle agent-profile flags <partner>
    $ pappardelle config check [--json]
    $ pappardelle partner add <name> --layer local|project --description=<text> ...
    $ pappardelle partner remove <name>
    $ pappardelle partner dry-run <name> <automation>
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
    station-chef [key]  Mark a space a station chef; with no key, the space this
                     runs in. See pappardelle station-chef --help
    promote [key]    Make a space's issue an epic in the tracker and the space
                     a station chef. See pappardelle promote --help
    reparent <key>... (--parent <key> | --detach)
                     Move spaces under another parent, adopt spaces under
                     one, or detach them. See pappardelle reparent --help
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
    config check     Whether the config loads, and each config file's state
                     (--json). Exits 1 when it is invalid
    partner add|remove|dry-run
                     Add, replace or remove a partner agent under agents:,
                     or run one of its automations without sending what it
                     prints. See pappardelle partner --help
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
    --parent <key>      Open the issue as a child space of this space: its
                        branch starts from the parent's, and the parent alone
                        answers its prompts. The issue must be a child of the
                        parent's issue in the tracker. A space names only
                        itself. Under a partner agent, any issue key or a
                        description opens, from the default branch
    --station-chef         Mark the space a station chef, whose agent coordinates
                        its issue through child spaces. An epic first opened
                        in sous-chef mode is one without it
    --resume            Skip the initialization prompt when opening a space
    --no-resume         Enable the initialization prompt for an existing space
    --wait              After opening a space, wait up to 60s for its agent to
                        start; exit 3 if it isn't confirmed
    --select            After opening a space, select it in the running TUI
                        once the TUI lists it
    --no-layout         Don't set up tmux pane layout (run standalone)
    --workspace         Outer workspace root when linking a nested repository
    --restart-tuis      After update, restart running TUIs without asking
    --no-restart-tuis   After update, leave running TUIs alone and print a hint
    --yes               Skip the confirmation for close, restart --hard, or
                        filing a new issue from a description
    --                  Take every word after it as the prompt, even one that
                        names a command

  Examples
    $ pappardelle              # Run with tmux layout
    $ pappardelle --no-layout  # Run standalone (list only)
    $ pappardelle "fix auth bug"  # Confirm, then file a new issue and open a space
    $ pappardelle --yes "fix auth bug"  # File a new issue without asking
    $ pappardelle --profile mobile "fix auth bug"  # Select the mobile profile
    $ pappardelle --resume STA-313  # Reopen without an initialization prompt
    $ pappardelle --agent-profile codex STA-313  # Open STA-313 on codex from now on
    $ pappardelle --resume --wait STA-313  # Reopen, then wait for its agent
    $ pappardelle --select STA-313  # Open STA-313 and select it in the running TUI
    $ pappardelle --parent STA-313 STA-314  # Open STA-314 as a child space of STA-313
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

export const SPACE_USAGE = `Usage: pappardelle space get [issue-key] [--json] [--field <name>]... [--agent-profile <name>]
       pappardelle space list [--json]`;

export const SPACE_HELP = `
	Usage
	  $ pappardelle space get [issue-key] [--json] [--field <name>]... [--agent-profile <name>]
	  $ pappardelle space list [--json]

	space get prints what Pappardelle knows about a space, from its stores:
	repo, key, phase (starting, open, closing or closed), parent, role (sous-chef,
	station-chef, child or worker), launchPrompt, title, worktreePath, branch,
	profile, agentSessions, tmux (socket, socketFlag, agentSession,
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
	  --agent-profile <name>
	                  Write launchPrompt for this agent profile, the one an
	                  open is about to launch, instead of the space's own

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

export const CONFIG_USAGE = 'Usage: pappardelle config check [--json]';

export const CONFIG_HELP = `
	Usage
	  $ pappardelle config check [--json]

	check: whether the config loads. Prints each config file (home, project,
	local) as present, missing or unreadable, then the config's validation
	errors, or that it is valid, then the keys Pappardelle doesn't know and
	ignores: fix those, they are usually misspelled. Exits 1 when the config is
	invalid; an unknown key doesn't make it so. Outside a repo it checks what
	the home file alone can get wrong.

	Options
	  --json  {config: valid|missing|invalid, errors,
	           layers: [{label, path, state, unknownKeys}]}
`;

export const PARTNER_USAGE =
	'Usage: pappardelle partner add <name> --layer local|project --description=<text> [--agent-profile=<name>] [--emoji=<e>] [--initialization-command=<text> | --attach-socket=<s> --attach-session=<s> [--attach-tmux=<path>] [--attach-resize]]\n       pappardelle partner remove <name>\n       pappardelle partner dry-run <name> <automation> [--for=<duration>]';

/** How long `partner dry-run` runs a long-lived automation without `--for`: an agent can't press Ctrl-C. */
export const DRY_RUN_SECONDS = 30;

export const PARTNER_HELP = `
	Usage
	  $ pappardelle partner add <name> --layer local|project --description=<text> [options]
	  $ pappardelle partner remove <name>
	  $ pappardelle partner dry-run <name> <automation> [--for=<duration>]

	add: writes the partner's whole entry under agents: in the main checkout's
	.pappardelle.local.yml (local) or .pappardelle.yml (project), replacing one
	of that name there, whose automations stay, as does its instructions_file
	unless it becomes an attach partner. Refused when another config file
	defines the name, or when the config would not load; nothing is written
	then. A running TUI starts a new launched partner at once, and starts one
	fresh when its initialization_command changes.

	remove: takes the partner out of the main checkout's config files. A
	running TUI closes it, or keeps it until its last child space closes.
	Added back after it closed, it starts fresh.

	dry-run: runs one of the partner's automations once, from the main
	checkout, and prints what would be sent to the partner; nothing is sent.
	The script really runs, so what it does elsewhere happens; its state
	folder is a copy, and its variables come from this shell, not the TUI's.
	A long-lived one is stopped after ${DRY_RUN_SECONDS}s, or --for. Exits 1 when the script
	fails.

	Options (add)
	  --layer                   local or project
	  --description             its role, one line, at most 120 characters
	  --agent-profile           the agent profile it launches on
	  --emoji                   shown left of its status icon
	  --initialization-command  its first prompt, run on its first launch only
	  --attach-socket           an attach partner's tmux -L name, or -S path
	  --attach-session          an attach partner's tmux session
	  --attach-tmux             the tmux binary that runs that server
	  --attach-resize           let the viewer size the session's window

	Pass text as --flag=value so a value starting with - stays a value.
`;

export const AGENT_PROFILE_USAGE =
	'Usage: pappardelle agent-profile list [--json]\n       pappardelle agent-profile flags <partner>';

export const AGENT_PROFILE_HELP = `
	Usage
	  $ pappardelle agent-profile list [--json]
	  $ pappardelle agent-profile flags <partner>

	list: the agent profiles a space can be opened on, one name per line: the
	built-in claude and every entry under agent_profiles: in the merged config.
	Pass one to pappardelle --agent-profile <name> to open a space on it.

	flags: the launch flags of a partner agent's agent_profile, on one line:
	its args, then its model, effort and mode, quoted for a shell. An empty
	line when the partner names no agent_profile. Pappardelle never starts an
	attach partner, so the program that starts it reads its flags here.

	Options
	  --json  Print [{name, sources}], sources being the config files that
	          define the profile, highest priority first ([] for the built-in
	          claude)

	Exit codes
	  0  Printed
	  1  flags: no such partner agent
	  2  Usage
	  3  The config could not be read
`;

const flagTypes = {
	profile: 'string',
	'agent-profile': 'string',
	parent: 'string',
	'station-chef': 'boolean',
	resume: 'boolean',
	wait: 'boolean',
	select: 'boolean',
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
	help: 'boolean',
	version: 'boolean',
	// Only `send` uses keys, and it reads them from its raw argv. Anywhere
	// else the flag is accepted and does nothing.
	keys: 'strings',
} as const satisfies Record<
	string,
	'string' | 'strings' | 'boolean' | 'number'
>;

type Flag = keyof typeof flagTypes;
type CamelCase<S extends string> = S extends `${infer Head}-${infer Tail}`
	? `${Head}${Capitalize<CamelCase<Tail>>}`
	: S;
type FlagValues = {
	string: string;
	strings: string[];
	boolean: boolean;
	number: number;
};

export type CliFlags = {
	[F in Flag as CamelCase<F>]?: FlagValues[(typeof flagTypes)[F]];
} & {layout: boolean; help: boolean; version: boolean};

export type Cli = {
	input: string[];
	/** The first word of the input, unless it came after `--`, where every word is a prompt's. */
	command: string | undefined;
	flags: CliFlags;
};

/** A command line Pappardelle can't run: print the message and exit 2. */
export class CliUsageError extends Error {
	constructor(problem: string) {
		super(`${problem}\nRun pappardelle --help for usage`);
	}
}

const negativeNumber = /^-(\d+(\.\d+)?|\.\d+)$/;

const unquoted = (value: string) =>
	value.length > 1 &&
	(value.startsWith('"') || value.startsWith("'")) &&
	value.endsWith(value[0]!)
		? value.slice(1, -1)
		: value;

const camelCase = (flag: string) =>
	flag.replaceAll(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

function flagSpelled(
	spelling: string,
): {flag: Flag; negated: boolean} | undefined {
	if (spelling === '-h') return {flag: 'help', negated: false};
	if (!spelling.startsWith('--')) return undefined;
	const name = spelling.slice(2);
	if (Object.hasOwn(flagTypes, name))
		return {flag: name as Flag, negated: false};
	const positive = name.slice('no-'.length);
	return name.startsWith('no-') &&
		Object.hasOwn(flagTypes, positive) &&
		flagTypes[positive as Flag] === 'boolean'
		? {flag: positive as Flag, negated: true}
		: undefined;
}

// Pappardelle's flags are the spellings --help shows, wherever they appear
// among the words. Any other flag-shaped word is a typo before the first word
// of the input, and text after it: a prompt such as `fix the -x flag` is the
// user's words. A boolean flag takes no value, so `--yes false` leaves
// `false` to the prompt.
export function parseCli(argv: readonly string[] = process.argv.slice(2)): Cli {
	// `send` reads its key and text from raw argv (parseSendArgs).
	const args = argv[0] === 'send' ? ['send'] : [...argv];
	const input: string[] = [];
	let promptOnly = false;
	const flags: Record<string, unknown> = {};
	const repeated = new Set<Flag>();
	const negated = new Set<Flag>();

	const set = (flag: Flag, value: unknown) => {
		const key = camelCase(flag);
		const previous = flags[key];
		// yargs-parser reads a number flag given again as 1 as a count, so
		// `--turns 5 --turns 1` is 6 turns.
		if (value === 1 && typeof previous === 'number') {
			flags[key] = previous + 1;
			return;
		}

		// `--help` twice can only ask for help.
		if (previous !== undefined && flag !== 'help') repeated.add(flag);
		flags[key] = value;
	};

	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === '--') {
			promptOnly = input.length === 0;
			input.push(...args.slice(index + 1));
			break;
		}

		if (!arg.startsWith('-') || arg === '-') {
			input.push(arg);
			continue;
		}

		const spelling = arg.split('=', 1)[0]!;
		// `-h` takes no value, so `-h=` is no spelling of it.
		const spelled =
			arg.startsWith('--') || spelling === arg
				? flagSpelled(spelling)
				: undefined;
		const takesText =
			spelled !== undefined && flagTypes[spelled.flag] === 'string';
		// A word with whitespace in it was quoted as text, unless the whitespace
		// is in a string flag's value: `--profile="Mobile App"`.
		if (/\s/.test(arg) && !takesText) {
			input.push(arg);
			continue;
		}

		if (!spelled) {
			if (input.length === 0)
				throw new CliUsageError(
					`Unknown flag ${flagSpelled(spelling) ? arg : spelling}`,
				);
			input.push(arg);
			continue;
		}

		const inline =
			spelling === arg ? undefined : arg.slice(spelling.length + 1);
		const type = flagTypes[spelled.flag];
		if (type === 'boolean') {
			if (spelled.negated) negated.add(spelled.flag);
			set(
				spelled.flag,
				!spelled.negated && (inline === undefined || inline === 'true'),
			);
			continue;
		}

		let raw = inline === undefined ? undefined : unquoted(inline);
		const next = args[index + 1];
		if (
			raw === undefined &&
			next !== undefined &&
			(!next.startsWith('-') || negativeNumber.test(next))
		) {
			raw = next;
			index++;
		}

		if (type === 'strings') {
			const key = camelCase(spelled.flag);
			flags[key] = [
				...((flags[key] as string[] | undefined) ?? []),
				...(raw === undefined ? [] : [raw]),
			];
			continue;
		}

		set(
			spelled.flag,
			type === 'number'
				? raw === undefined
					? undefined
					: Number(raw)
				: (raw ?? ''),
		);
	}

	const once = (Object.keys(flagTypes) as Flag[]).find(flag =>
		repeated.has(flag),
	);
	if (once !== undefined) {
		const no = negated.has(once);
		throw new CliUsageError(
			no && args.includes(`--${once}`)
				? `--${once} and --no-${once} can't be combined.`
				: `The flag --${no ? 'no-' : ''}${once} can only be set once.`,
		);
	}

	const command = promptOnly ? undefined : input[0];
	return {
		input,
		command,
		flags: {
			...(flags as Partial<CliFlags>),
			layout: (flags['layout'] as boolean | undefined) ?? true,
			// A --help after `send` is text for the agent.
			help: command !== 'send' && flags['help'] === true,
			version: args.length === 1 && args[0] === '--version',
		},
	};
}

export const STATION_CHEF_USAGE = 'pappardelle station-chef [issue-key]';
export const PROMOTE_USAGE = 'pappardelle promote [issue-key]';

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
	'station-chef': {
		usage: STATION_CHEF_USAGE,
		flags: [],
		help: `
	Usage
	  $ ${STATION_CHEF_USAGE}

	Marks a space a station chef, whose agent coordinates its issue through child
	spaces: from then on its agent opens on the station-chef skill at every
	launch. With no key it marks the space it runs in. A space marks only
	itself; the chef and the sous-chef mark any. The main checkout and a child
	space can't be one.
`,
	},
	promote: {
		usage: PROMOTE_USAGE,
		flags: [],
		help: `
	Usage
	  $ ${PROMOTE_USAGE}

	Makes a space's issue an epic in the tracker, then marks the space a
	station chef, as pappardelle station-chef does. With no key it promotes
	the space it runs in. Jira takes the Epic type through acli; Linear has
	no epic type, so there only the space is marked. A space promotes only
	itself; the chef and the sous-chef promote any. The main checkout and a
	child space can't be one: detach a child first with pappardelle reparent.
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
	Records the Python that python3 runs in ~/.pappardelle/hook-python, so the
	hooks start without a version manager's shim.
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

export function unexpectedSubcommandArgs({command, input}: Cli): string | null {
	if ((command !== 'restart' && command !== 'update') || input.length <= 1) {
		return null;
	}

	return `Unknown command pappardelle ${input.join(' ')}\nUsage: ${subcommands[command].usage}`;
}

const FIRST_WORD_COMMANDS: ReadonlySet<string> = new Set([
	...Object.keys(subcommands).map(name => name.split(' ', 1)[0]!),
	'space',
	'agent-profile',
	'config',
	'partner',
	'companion',
]);

/**
 * Why a command line with a flag before its command is refused. These commands
 * are found, and their flags checked, by the first word, so with a flag there
 * they would run unchecked or open a space on the words as a prompt.
 */
export function flagsBeforeCommand(
	argv: readonly string[],
	{command}: Cli,
): string | null {
	if (command === undefined || command === argv[0]) return null;
	if (!FIRST_WORD_COMMANDS.has(command) && !isSuperviseVerb(command))
		return null;
	return `Flags go after ${command}: pappardelle ${command} ...\nTo open a space on a prompt that starts with ${command}, quote the whole prompt.`;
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
