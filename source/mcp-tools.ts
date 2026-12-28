// The tools `pappardelle mcp` serves. Each maps its JSON input onto a CLI call,
// so the CLI keeps owning validation and behavior. Text goes on stdin rather
// than in argv so that text starting with "-" isn't read as a flag.
//
// `update` and `restart --hard` stay CLI-only: one replaces the install and the
// other ends every session, so both should take a deliberate command.

import {z} from 'zod';
import {KEY_NAMES_HINT, parseAgentKeys} from './agent-keys.ts';
import {PANE_NAME_PATTERN, PANE_NAME_RULE} from './companion-splits.ts';
import {MAX_WAIT_SECONDS} from './supervise-args.ts';
import {WATCH_TARGETS, type WatchTarget} from './space-watch.ts';

export type CliCall = {args: string[]; stdin?: string; cwd?: string};
export type ToolContext = {sender?: string};

export type McpTool = {
	name: string;
	description: string;
	readOnly: boolean;
	destructive: boolean;
	inputSchema: z.ZodRawShape;
	toCli: (input: Record<string, unknown>, context?: ToolContext) => CliCall;
	/** Offered only to the sous-chef: the main checkout's agent in sous-chef mode. */
	audience?: 'sous-chef';
};

function defineTool<Shape extends z.ZodRawShape>(tool: {
	name: string;
	description: string;
	readOnly?: boolean;
	destructive?: boolean;
	audience?: 'sous-chef';
	inputSchema: Shape;
	toCli: (input: z.infer<z.ZodObject<Shape>>, context?: ToolContext) => CliCall;
}): McpTool {
	return {
		readOnly: false,
		destructive: false,
		...tool,
		toCli: tool.toCli as McpTool['toCli'],
	};
}

// One word per flag, so a value that starts with a dash stays a value.
function flags(values: Record<string, string | number | undefined>): string[] {
	return Object.entries(values).flatMap(([name, value]) =>
		value === undefined ? [] : [`--${name}=${value}`],
	);
}

const space = z
	.string()
	.optional()
	.describe('Space key, such as STA-696. Defaults to your own space');
const paneName = z
	.string()
	.regex(PANE_NAME_PATTERN, `Pane names are ${PANE_NAME_RULE}`);
const pane = paneName
	.optional()
	.describe('Pane name. Defaults to main, the pane the companion starts with');
const splitSize = z
	.string()
	.describe(
		'Cells along the split (40), or a share of the companion column (30%). Counts the whole framed pane',
	);
const key = z
	.string()
	.describe(
		"Space key, such as STA-696 or @STA-696. main is the main checkout, and a partner agent's name (trotbot) is its key. A bare number takes the team prefix",
	);
const keyNames = z
	.array(z.string())
	.min(1)
	.superRefine((names, context) => {
		const parsed = parseAgentKeys(names);
		if (parsed.kind === 'invalid') {
			context.addIssue({
				code: 'custom',
				message: `Unknown key ${JSON.stringify(parsed.name)}; ${parsed.hint}`,
			});
		}
	});
const agentKeys = keyNames.describe(`${KEY_NAMES_HINT}, pressed in order`);

/**
 * Approved without a prompt on every agent: the companion tools because an
 * agent changes its companion constantly to show its work, the supervision
 * tools because watching other spaces means calling them in a loop,
 * space_message because agents coordinate through it and every message
 * arrives tagged with its sender, agent_profiles_list because it only
 * reads the config, and space_open and space_close because a space that runs
 * a station opens and closes its child spaces as the work goes, with nobody
 * at its prompt, and space_station_chef because it changes only how the space's
 * own agent launches. space_reparent and space_promote also write the tracker
 * (an issue's parent, an issue's type) and change which space supervises
 * another; they are approved for the same reason as space_open, since a
 * station is rearranged as the work goes. companion_run,
 * companion_type and companion_press_keys can run any shell line in a pane,
 * so this gives an agent Bash's power without a Bash prompt; the companion
 * workflow was judged worth that. space_answer stays safe unprompted because
 * it approves only what stays inside the space (approve-policy.ts, then
 * approve-classifier.ts), holds the rest for the chef, and has no override —
 * except for plan-approval prompts (permission.kind === 'plan_approval'),
 * which the sous-chef relays only on the chef's word.
 * space_hold_resolve is left out: approving a hold is the chef's decision, so
 * outside bypass mode its prompt is where the chef makes it.
 */
export const AUTO_APPROVED_TOOLS = [
	'companion_run',
	'companion_type',
	'companion_press_keys',
	'companion_read',
	'companion_resize',
	'companion_close',
	'companion_list',
	'companion_width',
	'space_get',
	'space_send',
	'space_message',
	'space_screen',
	'space_state',
	'space_question_tabs',
	'space_wait',
	'space_watch',
	'space_answer',
	'space_relay',
	'space_holds',
	'space_queue',
	'space_schedule',
	'space_schedules',
	'space_unschedule',
	'space_open',
	'space_station_chef',
	'space_reparent',
	'space_promote',
	'agent_profiles_list',
	'config_check',
	'space_close',
	'tui_panes',
	'tui_focus_log',
] as const;

export function watchCall({
	keys = [],
	until = [],
	since,
	timeout,
}: {
	keys?: string[];
	until?: WatchTarget[];
	since?: string;
	timeout?: number;
}): CliCall {
	return {
		args: [
			'watch',
			...until.flatMap(state => ['--until', state]),
			...flags({since, timeout}),
			'--json',
			...(keys.length > 0 ? ['--', ...keys] : []),
		],
	};
}

export const MCP_TOOLS: readonly McpTool[] = [
	defineTool({
		name: 'companion_run',
		description:
			"Run a command in a pane of a space's companion, replacing what runs there. An existing pane restarts with the new command, so running again with the same name doesn't add a pane. A missing pane is split off main, and the TUI shows it in a framed pane of its own. Check companion_list and companion_read first and reuse a pane that already shows what you need; add a split only when none does. Use a named split for an app, dev server or test watcher so the user can watch it start. The result says whether the TUI is showing it or when it will",
		inputSchema: {
			command: z
				.string()
				.describe('Shell line to run. Pipes and redirects work'),
			pane,
			split: z
				.enum(['right', 'down'])
				.optional()
				.describe(
					'Side of main a new pane with a size goes on. Defaults to down. Under tmux, panes with no size share the column with main as a grid of even cells, whichever side they name',
				),
			size: splitSize.optional(),
			space,
		},
		toCli: ({command, pane, split, size, space}) => ({
			args: [
				'companion',
				'run',
				...flags({pane, split, size, space}),
				'--',
				command,
			],
		}),
	}),
	defineTool({
		name: 'companion_type',
		description:
			'Type text into the program running in a companion pane, then press Enter',
		inputSchema: {
			text: z.string().min(1),
			enter: z
				.boolean()
				.optional()
				.describe(
					'Press Enter after the text. Defaults to true; false works only under the tmux backend',
				),
			pane,
			space,
		},
		toCli: ({text, enter, pane, space}) => ({
			args: [
				'companion',
				'keys',
				...flags({pane, space}),
				...(enter === false ? ['--no-enter'] : []),
			],
			stdin: text,
		}),
	}),
	defineTool({
		name: 'companion_press_keys',
		description:
			'Press keys in the program running in a companion pane, with no Enter after them',
		inputSchema: {keys: agentKeys, pane, space},
		toCli: ({keys, pane, space}) => ({
			args: [
				'companion',
				'keys',
				...flags({pane, space}),
				...keys.flatMap(name => ['--keys', name]),
			],
		}),
	}),
	defineTool({
		name: 'companion_read',
		description:
			'Read the last lines a companion pane is showing: what the user sees, not evidence that your work runs',
		readOnly: true,
		inputSchema: {
			lines: z
				.number()
				.int()
				.positive()
				.optional()
				.describe('How many lines. Defaults to 50'),
			pane,
			space,
		},
		toCli: ({lines, pane, space}) => ({
			args: ['companion', 'read', ...flags({lines, pane, space})],
		}),
	}),
	defineTool({
		name: 'companion_resize',
		description:
			"Resize a companion split along the way it was split: its width for right, its height for down. The size is kept for that split, which then sits beside main on its side instead of in the grid that splits with no size share under tmux. main's width is the companion column; set it with companion_width",
		inputSchema: {
			pane: paneName.describe('Pane name'),
			size: splitSize,
			space,
		},
		toCli: ({pane, size, space}) => ({
			args: ['companion', 'resize', pane, ...flags({size, space})],
		}),
	}),
	defineTool({
		name: 'companion_close',
		description:
			"Close a companion split and its framed pane in the TUI. main can't be closed; run something else in it",
		destructive: true,
		inputSchema: {pane: paneName.describe('Pane name'), space},
		toCli: ({pane, space}) => ({
			args: ['companion', 'close', pane, ...flags({space})],
		}),
	}),
	defineTool({
		name: 'companion_list',
		description:
			"List a space's companion panes: name, command, size in cells, which way and how big each split was asked for, and whether the TUI is showing it (unknown where the backend cannot tell)",
		readOnly: true,
		inputSchema: {space},
		toCli: ({space}) => ({
			args: ['companion', 'list', '--json', ...flags({space})],
		}),
	}),
	defineTool({
		name: 'companion_width',
		description:
			"Set a space's companion column width in the TUI. It applies while that space is selected and survives a TUI restart. The result says whether the TUI applied it (it may clamp it to fit) or when it will. tmux backend only: under herdr and herdr-app the window sets the width",
		inputSchema: {
			width: z
				.string()
				.describe('Columns (80), a share of the window (40%), or reset'),
			space,
		},
		toCli: ({width, space}) => ({
			args: ['companion', 'width', ...flags({space}), width],
		}),
	}),
	defineTool({
		name: 'spaces_list',
		description:
			"List every open space: agent status, minutes since the last update, issue title, PR, commits ahead and diff size against the base branch, pipeline, unresolved comments, recap. partners lists the partner agents apart from the spaces: permanent agents beside the main checkout's, with no issue, worktree or PR, each with its role, status, whether it is running, its last exchange and its automations: their schedule, when a scheduled one last started, whether a long-lived one runs, and why one is failing. The space tools take a partner's name as its key",
		readOnly: true,
		inputSchema: {},
		toCli: () => ({args: ['spaces', '--json']}),
	}),
	defineTool({
		name: 'space_get',
		description:
			'What Pappardelle knows about a space: phase, issue title, worktree path, branch, profile, recorded agent session ids, tmux socket, session names and targets, pane ids, PR, pipeline and status. Use it rather than building session names or paths from the key. all lists the main space and every open space',
		readOnly: true,
		inputSchema: {
			space,
			field: z
				.string()
				.optional()
				.describe(
					'One field to return, such as profile, tmux.agentTarget or status.status',
				),
			all: z
				.boolean()
				.optional()
				.describe('Every space instead of one. Takes no space or field'),
		},
		toCli({space, field, all}) {
			if (all) {
				if (space !== undefined || field !== undefined)
					throw new Error(
						'all lists every space, so it takes no space or field',
					);
				return {args: ['space', 'list', '--json']};
			}

			return {
				args: [
					'space',
					'get',
					'--json',
					...flags({field}),
					...(space === undefined ? [] : ['--', space]),
				],
			};
		},
	}),
	defineTool({
		name: 'space_read',
		description:
			"Read the last turns of a space's conversation. A turn is a user prompt and the assistant text that answered it",
		readOnly: true,
		inputSchema: {
			key,
			turns: z
				.number()
				.int()
				.positive()
				.optional()
				.describe('How many turns. Defaults to 5'),
		},
		toCli: ({key, turns}) => ({
			args: ['read', key, ...flags({turns}), '--json'],
		}),
	}),
	defineTool({
		name: 'space_highlight',
		description: 'Select a space in the TUI',
		inputSchema: {
			key,
			focus: z
				.boolean()
				.optional()
				.describe(
					"Also make the space's agent pane the active pane in the Pappardelle window, as Enter does in the rail",
				),
		},
		toCli: ({key, focus}) => ({
			args: ['highlight', key, ...(focus ? ['--focus'] : [])],
		}),
	}),
	defineTool({
		name: 'space_send',
		description:
			"Type a prompt into a space's agent TUI as if the user did: clears the input line, types the text literally, presses Enter. Slash commands are prompts. For a message from you to another agent, use space_message (or SendMessage between Claude spaces). Fails with No active session when the agent's session isn't running: reopen with space_open (resume and wait) first. Fails when the agent's input box isn't on screen: a person may have a dialog such as /model open, so leave it to them and retry later. Fails with Not submitted when the text reached the input box but didn't send: it is still there, so look at space_screen before sending again, since a resend would see it as a draft. Fails with Not confirmed when the text was pasted but not seen in the input box: look at space_screen before sending again, since it may be there or already sent",
		inputSchema: {
			key,
			text: z.string().min(1),
			force: z
				.boolean()
				.optional()
				.describe(
					"Send even though the agent's input box has text in it, which sending clears. Without it, a draft fails the send so a person's typing isn't thrown away",
				),
		},
		toCli: ({key, text, force}) => ({
			args: ['send', key, ...(force ? ['--force'] : [])],
			stdin: text,
		}),
	}),
	defineTool({
		name: 'space_message',
		description:
			"Message another space's agent, or the sous-chef in main. It arrives as [from @<your space>] <text> with a hint to reply the same way, through the receiving agent's own channel where it has one (codex queue, OpenCode's API, agy's inbox) and typed into its input box otherwise. Answer a [from @<key>] message with space_message to that key, only when there is something to say. A refusal (a draft, a prompt or dialog up, no agent running) delivers nothing: carry on, and retry once after space_wait with until idle, or in a few minutes when its input box isn't on screen, since that space already reads idle",
		inputSchema: {
			key,
			text: z.string().min(1),
		},
		toCli({key, text}, context) {
			const sender = context?.sender;
			if (!sender)
				throw new Error(
					'space_message needs to know which space is sending, and this session is in none',
				);
			return {args: ['message', key, '--from', sender], stdin: text};
		},
	}),
	defineTool({
		name: 'space_press_keys',
		description:
			"Press keys in a space's agent TUI, without clearing or submitting anything. In Claude Code and agy, Escape interrupts the turn and S-Tab cycles the mode (agy vim insert mode and idle banners are handled automatically); in Claude Code, C-c clears the input and twice in a row exits",
		inputSchema: {key, keys: agentKeys},
		toCli: ({key, keys}) => ({
			args: ['send', key, ...keys.flatMap(name => ['--keys', name])],
		}),
	}),
	defineTool({
		name: 'space_screen',
		description:
			"Read a space's agent screen as the user sees it, with scrollback, or its companion pane's",
		readOnly: true,
		inputSchema: {
			key,
			companion: z
				.boolean()
				.optional()
				.describe('Read the companion instead of the agent'),
			pane: z
				.string()
				.optional()
				.describe('Companion pane name, with companion. Defaults to main'),
			lines: z
				.number()
				.int()
				.positive()
				.optional()
				.describe('Lines of scrollback. Defaults to 60'),
		},
		toCli: ({key, companion, pane, lines}) => ({
			args: [
				'screen',
				key,
				...(companion ? ['--companion'] : []),
				...flags({pane, lines}),
			],
		}),
	}),
	defineTool({
		name: 'space_state',
		description:
			"What a space's agent is doing: working, permission (a tool prompt, with the command, the subagent that asked and the numbered options), question (a question dialog), auth, dialog (a Codex or agy dialog such as folder trust, artifact review, settings or Models & Quota; a person answers it), usage_limit (with the reset time), draft (text sitting in the input box), idle, exited or no_session, plus any deferredSchedules waiting to retry",
		readOnly: true,
		inputSchema: {key},
		toCli: ({key}) => ({args: ['state', key, '--json']}),
	}),
	defineTool({
		name: 'space_question_tabs',
		description:
			"Read every question of a multi-question AskUserQuestion dialog in a space, in tab order. It presses Left to the first tab, Right through the rest and back to the step the dialog showed, so it ends where it started. `question.step` is that step: the 0-based tab `space_answer` answers next, or `review`. Refuses while the dialog's free-text row is open for typing, or if an answer or another tab read is already running on the same space",
		inputSchema: {key},
		toCli: ({key}) => ({args: ['state', key, '--tabs', '--json']}),
	}),
	defineTool({
		name: 'space_wait',
		description:
			"Wait until a space's agent reaches a state, instead of checking it over and over. Returns its state and screen tail, or timedOut with the state as it is then: call it again to keep waiting. A space with no agent session or an exited agent returns at once with state no_session or exited",
		readOnly: true,
		inputSchema: {
			key,
			until: z
				.enum(['working', 'idle', 'blocked', 'ready', 'changed'])
				.describe(
					'blocked: a prompt, question, login, dialog or usage limit. ready: anything but working. changed: any state other than the current one',
				),
			timeout_seconds: z
				.number()
				.int()
				.positive()
				.max(MAX_WAIT_SECONDS)
				.optional()
				.describe(
					'Defaults to 50, under the 60 seconds Codex gives a tool call. Raise it only if your client allows longer',
				),
		},
		toCli: ({key, until, timeout_seconds: timeout}) => ({
			args: ['wait', key, '--until', until, '--json', ...flags({timeout})],
		}),
	}),
	defineTool({
		name: 'space_watch',
		description:
			"Wait for any of several spaces to change state, for a supervising loop: call it, handle what it returns with space_answer or space_message, then call it again with the cursor it returned. Returns result changed with each space's old and new state and, for one waiting on a person, its prompt, question or dialog (plus any deferredSchedules; a long command is cut to its first lines, space_state shows it whole); or result timed_out. Without since, spaces already in an until state return at once; with it, only what changed after that cursor, so nothing that happened while you were handling another space is missed",
		readOnly: true,
		inputSchema: {
			keys: z
				.array(z.string())
				.optional()
				.describe(
					'Spaces to watch. Defaults to your station: your open child spaces, or for the main checkout every space with no open parent and every running partner agent',
				),
			until: z
				.array(z.enum(WATCH_TARGETS as [WatchTarget, ...WatchTarget[]]))
				.optional()
				.describe(
					'Return only for these states, and for a space that closes or whose agent exits. blocked is any state waiting on a person: permission, question, auth, dialog or usage_limit. Without until, any change returns',
				),
			since: z
				.string()
				.optional()
				.describe('The cursor the previous space_watch returned'),
			timeout_seconds: z
				.number()
				.int()
				.positive()
				.max(MAX_WAIT_SECONDS)
				.optional()
				.describe(
					'Defaults to 50, under the 60 seconds Codex gives a tool call. Raise it only if your client allows longer',
				),
		},
		toCli: ({keys, until, since, timeout_seconds: timeout}) =>
			watchCall({keys, until, since, timeout}),
	}),
	defineTool({
		name: 'space_answer',
		description:
			"Answer a permission prompt or question in a space's agent: an option number, several options on a multi-select question (ticked, then confirmed with Submit or Next), typed text into a question's free-text row, or keys. Each step is checked on screen, and an answer the agent didn't take fails rather than reporting success. On Codex and OpenCode, whose prompts space_state reads from their own API, the answer goes through that API, and a multi-question dialog takes one call with answers for every question. Elsewhere a multi-question dialog takes one call per question in sequence, waiting for each result to succeed before making the next call (never in parallel to the same space; concurrent calls to one space are refused, and a failure can leave the dialog on the same tab so re-read space_state before advancing), then option 1 on its review step to submit. Approving once goes through when the call stays inside the space: its worktree, the temp directories, isolated tmux sockets and local git. File edits, writes and reads are judged by their path; commands and other tools also pass a model check that holds anything sending secrets off the machine or reaching outside the space. Hard stops (deploys, cloud CLIs, publishes, sudo, deletes outside the space, pushes to main, agent config) and a no from the check are held: the prompt is declined, the agent is told to carry on, and the hold waits in space_holds for the user. Say each hold in one line. Choosing \"Yes, and don't ask again\" on a tool prompt is an error; choose the plain Yes. On a plan-approval prompt (permission.kind === 'plan_approval'), any Yes option is relayed directly without the tool classifier — ask the chef before answering, and use Escape plus space_send to request changes",
		inputSchema: {
			key,
			option: z
				.number()
				.int()
				.positive()
				.optional()
				.describe('The number of the option to choose'),
			options: z
				.array(z.number().int().positive())
				.min(1)
				.optional()
				.describe(
					'On a multi-select question, every option to tick; the others are unticked',
				),
			text: z
				.string()
				.min(1)
				.optional()
				.describe(
					"Typed into a single-select question's free-text row (Type something) and submitted",
				),
			answers: z
				.array(
					z.object({
						options: z.array(z.number().int().positive()).optional(),
						text: z.string().min(1).optional(),
					}),
				)
				.min(1)
				.optional()
				.describe(
					"Every question's answer at once, in order, on a Codex or OpenCode dialog (state says when its prompt is read from that agent): each the numbers of its options as that question lists them, and/or text for its free-text answer",
				),
			keys: keyNames
				.optional()
				.describe(
					`${KEY_NAMES_HINT}, instead of an option. On a permission prompt only Escape, which declines`,
				),
		},
		toCli: ({key, option, options, text, answers, keys}) => ({
			args: [
				'answer',
				key,
				...[
					...(option === undefined ? [] : [option]),
					...(options ?? []),
				].flatMap(number => ['--option', String(number)]),
				// Joined, so an answer that starts with a dash stays the value.
				...(text === undefined ? [] : [`--text=${text}`]),
				...(answers === undefined
					? []
					: [`--answers=${JSON.stringify(answers)}`]),
				...(keys ?? []).flatMap(name => ['--keys', name]),
			],
		}),
	}),
	defineTool({
		name: 'space_relay',
		description:
			"Before you ask the user about other spaces' questions or permission prompts in your own question dialog, record which spaces you are relaying: call it with every space key the dialog will hold, right before asking. Each space gets a header; use it as that question's header. If the user ends every one of them in its own space instead, Pappardelle dismisses your dialog and tells you what happened in each. Answering a relayed space whose prompt already ended there fails and says what happened, so drop that relay rather than answer again",
		inputSchema: {
			keys: z
				.array(z.string())
				.min(1)
				.describe('Every space your question dialog holds a question for'),
		},
		toCli: ({keys}) => ({args: ['relay', ...keys]}),
	}),
	defineTool({
		name: 'space_holds',
		description:
			'List the prompts space_answer held for the user: id, space, the call, and why. all includes ones already approved, dismissed or used',
		readOnly: true,
		inputSchema: {
			key: key.optional(),
			all: z.boolean().optional().describe('Include resolved holds'),
		},
		toCli: ({key, all}) => ({
			args: [
				'holds',
				...(key ? [key] : []),
				...(all ? ['--all'] : []),
				'--json',
			],
		}),
	}),
	defineTool({
		name: 'space_hold_resolve',
		description:
			"Approve or dismiss a hold, only on the user's word. Approving lets the agent's retry of that exact prompt through once; tell the agent to retry it. A space can't approve its own hold",
		inputSchema: {
			id: z.string().describe('The hold id space_holds shows'),
			resolution: z.enum(['approve', 'dismiss']),
		},
		toCli: ({id, resolution}) => ({args: ['holds', resolution, id]}),
	}),
	defineTool({
		name: 'space_queue',
		description:
			"Hold a message for a space's next scheduled send, in place of what the schedule would send. Used once",
		inputSchema: {key, text: z.string().min(1)},
		toCli: ({key, text}) => ({args: ['queue', key], stdin: text}),
	}),
	defineTool({
		name: 'space_schedule',
		description:
			"Wake a space's agent later with an OS timer, which runs even when this session and the TUI don't: at (send message at a time), after_limit (send message, default continue, once its usage limit resets), or keep_going (every interval: continue after a limit, and the nudge when the agent sits idle two checks in a row; never over a draft). Dismisses Codex's model-switch offer and agy's Models & Quota panel before sending; deferred one-shot jobs retry automatically",
		inputSchema: {
			key,
			kind: z.enum(['at', 'after_limit', 'keep_going']),
			at: z
				.string()
				.optional()
				.describe('For at: an ISO time, or HH:MM for its next occurrence'),
			message: z.string().optional().describe('For at and after_limit'),
			every: z
				.string()
				.optional()
				.describe('For keep_going: how often to check, such as 10m'),
			nudge: z.string().optional().describe('For keep_going'),
			until: z
				.string()
				.optional()
				.describe('For keep_going: when to stop, as an ISO time or HH:MM'),
		},
		toCli: ({key, kind, at, message, every, nudge, until}) => ({
			args: [
				'schedule',
				key,
				...(kind === 'at'
					? flags({at, message})
					: kind === 'after_limit'
						? ['--after-limit', ...flags({message})]
						: ['--keep-going', ...flags({every, nudge, until})]),
			],
		}),
	}),
	defineTool({
		name: 'space_schedules',
		description:
			'List scheduled wake-ups (including deferred retry count and reason), for one space or all',
		readOnly: true,
		inputSchema: {key: key.optional()},
		toCli: ({key}) => ({args: ['schedules', ...(key ? [key] : [])]}),
	}),
	defineTool({
		name: 'space_unschedule',
		description: 'Cancel a scheduled wake-up by the id space_schedules shows',
		inputSchema: {id: z.string()},
		toCli: ({id}) => ({args: ['unschedule', id]}),
	}),
	defineTool({
		name: 'space_open',
		description:
			"Open a space, or reopen one whose session is gone, and save it on the board. An issue key opens or resumes that issue. A description files a new issue, and the output names its key: never rerun one, since a rerun files a duplicate. With parent, the issue opens as a child space: its branch starts from the parent's, or from the default branch under a partner agent, and the parent alone answers its prompts. A failure means the open was refused, or setup or registration failed; if setup finished, the worktree may exist without showing on the board. A partner agent's name starts that partner if Pappardelle launches it, and files nothing; a partner on its own tmux server is never started here",
		inputSchema: {
			input: z
				.string()
				.describe(
					'Issue key, bare issue number, issue URL, or a description of the work',
				),
			resume: z
				.boolean()
				.optional()
				.describe(
					'true skips the initialization prompt for any input, false sends it even for an existing space. By default only an existing worktree opened by key skips it',
				),
			profile: z
				.string()
				.optional()
				.describe(
					"The profile's key in .pappardelle.yml, not its display name",
				),
			agent_profile: z
				.string()
				.optional()
				.describe(
					"An agent profile name from agent_profiles_list. The space keeps it for later launches; without it an existing space resumes on the agent profile it last ran, and a new station chef opens on station_chef.agent_profile. Not applied when the space's agent is already running",
				),
			wait: z
				.boolean()
				.optional()
				.describe(
					"Wait up to 60s for the space's agent to start, and fail if it isn't confirmed. Set it before space_send to a space you just reopened: a failed launch leaves a shell in the pane, which would run the text as a command. Confirmations come from Claude hooks or native OSC program status (Codex, OpenCode, agy, Pi); agents without either never confirm",
				),
			select: z
				.boolean()
				.optional()
				.describe(
					"Select the space in the user's running TUI once it lists it, moving their selection off what they were looking at. Only when the user asked to see the space; by default it opens without changing the selection",
				),
			parent: z
				.string()
				.optional()
				.describe(
					"The space to open this one under as its child space: your own key, since a space opens children only under itself (the sous-chef may name any space). input must be the key of an issue that is a child of the parent's issue in the tracker. A partner agent has no issue, so under one input is any issue key or a description. A space already open, or another's child, is moved with space_reparent instead",
				),
			station_chef: z
				.boolean()
				.optional()
				.describe(
					'Mark the space a station chef, whose agent coordinates its issue through child spaces. An epic first opened in sous-chef mode is one without it',
				),
		},
		toCli: ({
			input,
			resume,
			profile,
			agent_profile,
			wait,
			select,
			parent,
			station_chef,
		}) => ({
			args: [
				...flags({
					profile,
					'agent-profile': agent_profile,
					parent: parent?.trim() || undefined,
				}),
				...(station_chef ? ['--station-chef'] : []),
				...(resume === undefined ? [] : [resume ? '--resume' : '--no-resume']),
				...(wait ? ['--wait'] : []),
				...(select ? ['--select'] : []),
				'--yes',
				'--',
				input,
			],
		}),
	}),
	defineTool({
		name: 'space_station_chef',
		description:
			"Mark a space a station chef, whose agent coordinates its issue through child spaces: from then on its agent opens on the /station-chef flow at every launch. Marks your own space unless key names another, which only the sous-chef may. The main checkout and a child space can't be one",
		inputSchema: {key: key.optional()},
		toCli: ({key}) => ({args: ['station-chef', ...(key ? [key] : [])]}),
	}),
	defineTool({
		name: 'space_reparent',
		description:
			"Move spaces between stations: under parent, a space or a partner agent, whether each is another's child now or has no parent (it is adopted), or with detach, out from under its parent. Under a space, each issue's tracker parent is set to the parent's issue first; Jira can't take a parent this way, so set it in Jira by hand and call this again. The chef, the sous-chef and any space that runs a station may move any space. Stations stay one level deep: a parent is never a child, and a space with children never becomes one. An adopted station chef stops being one. Branches are never rewritten: a moved space is told when its branch carries commits its new base lacks, and rebasing it is its own call. The moved spaces and the supervisors they left and joined are told",
		inputSchema: {
			keys: z.array(z.string()).min(1).describe('The spaces to move'),
			parent: z
				.string()
				.optional()
				.describe('The space or partner agent to move them under'),
			detach: z
				.boolean()
				.optional()
				.describe('Leave them with no parent, answered by the sous-chef'),
		},
		toCli({keys, parent, detach}) {
			const named = parent?.trim() || undefined;
			if ((named === undefined) === !detach)
				throw new Error('space_reparent takes either parent or detach');
			return {
				args: [
					'reparent',
					...(named === undefined ? ['--detach'] : [`--parent=${named}`]),
					'--',
					...keys,
				],
			};
		},
	}),
	defineTool({
		name: 'space_promote',
		description:
			"Promote a space to a station chef: its issue is made an epic in the tracker (Linear has no epic type, so there only the space is marked), then the space is marked as space_station_chef marks it. Promotes your own space unless key names another, which only the sous-chef may. A child space can't be promoted until space_reparent detaches it. Message a promoted space other than your own to run /station-chef",
		inputSchema: {key: key.optional()},
		toCli: ({key}) => ({args: ['promote', ...(key ? [key] : [])]}),
	}),
	defineTool({
		name: 'agent_profiles_list',
		description:
			"The agent profiles a space can be opened on, for space_open's agent_profile, each with the config files that define it",
		readOnly: true,
		inputSchema: {},
		toCli: () => ({args: ['agent-profile', 'list', '--json']}),
	}),
	defineTool({
		name: 'config_check',
		description:
			"Whether Pappardelle's config loads: each config file (home, project, local) as present, missing or unreadable, the config's validation errors, and each file's unknownKeys, which Pappardelle ignores: fix them, they are usually misspelled. Call it after editing a config file",
		readOnly: true,
		inputSchema: {},
		toCli: () => ({args: ['config', 'check', '--json']}),
	}),
	defineTool({
		name: 'partner_add',
		description:
			"Add a partner agent under agents:, or replace one of that name, in the main checkout's local or project config file. Agree every field with the chef first. Refused when another config file defines the name, or when the config would not load. A running TUI starts a new launched partner at once. A changed initialization_command drops its conversation, so its next start runs the new first prompt; a running one restarts fresh at once. A replaced entry keeps its automations, and its instructions_file unless it becomes an attach partner; both are written by hand. Then call config_check",
		audience: 'sous-chef',
		inputSchema: {
			name: z
				.string()
				.describe(
					'Lowercase letters, digits, - or _, starting with a letter; not main',
				),
			layer: z
				.enum(['local', 'project'])
				.describe(
					'local: .pappardelle.local.yml, personal. project: .pappardelle.yml, shared with the team',
				),
			description: z
				.string()
				.describe(
					'Its role, one line of at most 120 characters. The sous-chef routes work by it and the partner reads it as its role',
				),
			agent_profile: z
				.string()
				.optional()
				.describe(
					'An agent profile from agent_profiles_list; default: the top-level agent_profile',
				),
			initialization_command: z
				.string()
				.optional()
				.describe(
					'Its first prompt, one line, sent on its first launch only. Not for an attach partner',
				),
			emoji: z.string().optional().describe('Shown left of its status icon'),
			attach: z
				.object({
					socket: z
						.string()
						.describe('The tmux -L name, or a socket path for -S'),
					session: z.string(),
					tmux: z
						.string()
						.optional()
						.describe('The tmux binary that runs that server'),
					resize: z
						.boolean()
						.optional()
						.describe("Let the viewer size the session's window"),
				})
				.optional()
				.describe(
					'For a session something else keeps running on its own tmux server; Pappardelle only shows it',
				),
		},
		toCli: ({
			name,
			layer,
			description,
			agent_profile,
			initialization_command,
			emoji,
			attach,
		}) => ({
			args: [
				'partner',
				'add',
				`--layer=${layer}`,
				`--description=${description}`,
				...(agent_profile === undefined
					? []
					: [`--agent-profile=${agent_profile}`]),
				...(initialization_command === undefined
					? []
					: [`--initialization-command=${initialization_command}`]),
				...(emoji === undefined ? [] : [`--emoji=${emoji}`]),
				...(attach
					? [
							`--attach-socket=${attach.socket}`,
							`--attach-session=${attach.session}`,
							...(attach.tmux === undefined
								? []
								: [`--attach-tmux=${attach.tmux}`]),
							...(attach.resize ? ['--attach-resize'] : []),
						]
					: []),
				'--',
				name,
			],
		}),
	}),
	defineTool({
		name: 'partner_remove',
		description:
			"Take a partner agent out of agents: in the main checkout's config files, on the chef's word: first tell the chef whether it has open child spaces (spaces_list). A running TUI closes it, or keeps it until its last child space closes. Its conversation goes with it: added back later, it starts fresh. One defined only in the home config is refused",
		destructive: true,
		audience: 'sous-chef',
		inputSchema: {name: z.string().describe("The partner's name")},
		toCli: ({name}) => ({args: ['partner', 'remove', '--', name]}),
	}),
	defineTool({
		name: 'space_close',
		description:
			"Close a space like x in the TUI: runs its deinit hooks, ends its agent and companion sessions, removes it from the board. The worktree stays unless a hook removes it, and the issue's state doesn't change. Closing your own space ends this session, so say so and wait for the go first. Partner agents are never closed",
		destructive: true,
		inputSchema: {key},
		toCli: ({key}) => ({args: ['close', key, '--yes']}),
	}),
	defineTool({
		name: 'link_pr',
		description:
			"Record an existing GitHub PR or GitLab MR for this workspace, so the rail's status follows its published branch. Call it after creating or reusing a PR/MR, once per repository. It verifies the URL with gh or glab. If it fails, report that and keep the PR/MR: don't create another one to repair an indicator",
		inputSchema: {
			url: z.string().describe('HTTPS URL of the PR or MR'),
			repository: z
				.string()
				.optional()
				.describe(
					"Directory of the PR's source repository. Defaults to the directory this session started in. Pass it when you work in a nested repository",
				),
			workspace: z
				.string()
				.optional()
				.describe(
					'The outer workspace root, when the source repository is nested inside one',
				),
		},
		toCli: ({url, repository, workspace}) => ({
			args: ['link-pr', url, ...flags({workspace})],
			cwd: repository,
		}),
	}),
	defineTool({
		name: 'tui_panes',
		description:
			"Diagnostics: what each running TUI's rail and viewer panes are running (pane_start_command), to check which build they're on. tmux backend only",
		readOnly: true,
		inputSchema: {},
		toCli: () => ({args: ['tui', 'panes']}),
	}),
	defineTool({
		name: 'tui_focus_log',
		description:
			'Diagnostics: log every change of the active pane in the TUIs and of client focus flags for a number of seconds, while the user reproduces a focus problem. tmux backend only',
		readOnly: true,
		inputSchema: {
			seconds: z
				.number()
				.int()
				.positive()
				.max(MAX_WAIT_SECONDS)
				.optional()
				.describe('Defaults to 30'),
		},
		toCli: ({seconds}) => ({args: ['tui', 'focus-log', ...flags({seconds})]}),
	}),
	defineTool({
		name: 'tui_restart',
		description:
			"Restart this repo's TUI when it looks frozen or stale, and confirm it came back. Agent sessions keep running. tmux backend only: under herdr and herdr-app the user quits the TUI with q and runs pappardelle again",
		inputSchema: {},
		toCli: () => ({args: ['restart']}),
	}),
];
