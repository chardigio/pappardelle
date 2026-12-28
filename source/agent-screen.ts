// Reads what an agent's TUI shows in a `capture-pane -p -e -J` capture. The
// status Pappardelle tracks says whether an agent is working or blocked; only
// the screen says what it is blocked on: the command, the subagent that asked,
// the dialog's choices, a usage limit and its reset time, or text typed into
// the input box.

import {stripVTControlCharacters} from 'node:util';

export type OptionKind = 'approve_once' | 'approve_always' | 'deny' | 'other';

export type PromptOption = {
	number: number;
	label: string;
	kind: OptionKind;
	selected: boolean;
	/** On a multi-select question: whether the option is ticked. */
	checked?: boolean;
	/** On a question: the text under the option's label. */
	description?: string;
	/** On a Codex prompt: the key that picks it, wherever the highlight is. */
	shortcut?: string;
};

export type PromptTextField = 'note' | 'allow_rule';

export type PermissionPrompt = {
	/** The box's header, such as `Bash command` or `Edit file`. */
	tool: string;
	/** The subagent that asked, when it wasn't the main agent. */
	subagent: string | null;
	/** The line Claude shows under the header: what the command is for, or the file to edit. */
	description: string;
	/** What the tool would run or change: the command, or the diff. */
	command: string;
	/**
	 * The command's lines as drawn, where reading `command` took off more than
	 * the margin they share.
	 */
	drawn?: string[];
	/** The pane's width, where a rule across it shows that. */
	width?: number;
	question: string;
	options: PromptOption[];
	/**
	 * How an option is chosen: Claude and agy prompts take their digit, Codex
	 * and agy subagent banners use the option's shortcut key. A digit on Codex
	 * only moves the highlight.
	 */
	choose: 'digit' | 'shortcut';
	/** Set for agy and Codex prompts, which carry no Claude hook state. */
	source?: 'agy' | 'codex';
	/** Single absolute file path read directly from an agy file prompt. */
	filePath?: string;
	/** Inline agy subagent approval banner drawn above the live composer. */
	subagentBanner?: {vimInsert: boolean};
	/**
	 * The files a Codex patch would change, as absolute paths, a line break kept
	 * where the pane wraps one.
	 */
	files?: string[];
	/** Set for Claude's ExitPlanMode plan-approval dialog. */
	kind?: 'plan_approval';
	/** Plan file path shown in ExitPlanMode's `ctrl+g to edit` footer. */
	planPath?: string;
	/**
	 * The text field the cursor is in, where a digit is typed instead of choosing
	 * an option: a note after Claude's Yes or No, opened with Tab, or the rule in
	 * its `Yes, and don't ask again for: npm run *` row.
	 */
	textField?: PromptTextField;
	/**
	 * The prompt is taller than the agent's screen and its top is cut off (or
	 * agy or Codex left out lines of the call): the full call cannot be read.
	 */
	cutOff: boolean;
	/** Set when lines of the command read as the question or as options. */
	unclear?: boolean;
};

export type QuestionDialog = {
	/** Tab titles of a multi-question dialog, without the Submit tab. */
	tabs: string[];
	question: string;
	options: PromptOption[];
	/** Options are ticked with a digit or Enter, then confirmed on a Submit or Next row. */
	multiSelect: boolean;
	/**
	 * The row that takes a typed answer: the text in it ('' under its
	 * placeholder), whether it is open for typing, and the key that closes it
	 * when different from Claude's `Up`.
	 */
	textOption: {
		number: number;
		text: string;
		open: boolean;
		closeKey?: 'Escape';
	} | null;
	/** The numbered row the cursor is on, free-text row included; null on Submit or Next. */
	cursor: number | null;
	/**
	 * Where a multi-question dialog is: the index in `tabs` of the question
	 * shown, or its review step, which submits the answers. Claude draws the
	 * shown tab inverse, so a capture without styles reads null on a question.
	 */
	step: number | 'review' | null;
};

export type UsageLimit = {
	resetText: string;
	resetAt: Date | null;
	passed: boolean;
};

export type CodexDialog = {
	/**
	 * `model_switch` is the offer to move to a cheaper model that Codex shows
	 * as a limit nears; Escape keeps the current model.
	 */
	kind: 'model_switch' | 'other';
	title: string;
	/** How many numbered options it has; a table such as the hooks review has none. */
	options: number;
	/** The highlighted option, which Enter accepts. */
	selected: number | null;
};

export type AgyDialogKind =
	| 'trust'
	| 'artifact_review'
	| 'subagent_manage'
	| 'config'
	| 'model_picker'
	| 'quota_panel';

/**
 * Agy keeps OSC blocked/permission "Approve plan" while showing its open
 * composer under `N artifact · /artifact to review`; that is not a modal prompt.
 */
export function isAgyArtifactBanner(
	status: {status?: string; message?: string} | null | undefined,
	screen: Pick<AgentScreen, 'agyComposer'>,
): boolean {
	return (
		status?.status === 'blocked' &&
		status.message === 'Approve plan' &&
		Boolean(screen.agyComposer?.artifactReview)
	);
}

export type AgyComposerState = {
	/** Agy's vim composer is currently in INSERT mode (`-- INSERT --` in footer). */
	vimInsert: boolean;
	/** Agy's dismissible announcement banner (`┃ esc to dismiss`) sits above the composer. */
	announcementBanner: boolean;
	/** Agy is mid-turn (braille spinner or `esc to cancel` in the footer). */
	working: boolean;
	/**
	 * Agy shows `<N> artifact · /artifact to review` above an open composer with
	 * no modal prompt on screen; OSC still emits blocked/permission "Approve plan".
	 */
	artifactReview: boolean;
	/**
	 * True when an unparsed inline `┃` approval banner sits above the open
	 * composer, so OSC blocked must continue to block sends.
	 */
	inlineApproval?: true;
	/**
	 * True when agy's slash-command or mention completion popup (`↑/↓ Navigate ·
	 * enter Select · tab Complete`) is open below the composer; Escape dismisses
	 * it before leaving vim insert mode.
	 */
	completionMenu?: true;
};

export const UNKNOWN_COMPOSER = {kind: 'unknown'} as const;
export type Composer = string | null | typeof UNKNOWN_COMPOSER;

/** The text typed into the input box, when the screen shows it for certain. */
export function draftIn(screen: Pick<AgentScreen, 'composer'>): string | null {
	return typeof screen.composer === 'string' && screen.composer !== ''
		? screen.composer
		: null;
}

export type AgentScreen = {
	spinner: boolean;
	permission: PermissionPrompt | null;
	question: QuestionDialog | null;
	usageLimit: UsageLimit | null;
	/**
	 * The agent's input box text, `''` when it shows only its placeholder, and
	 * null while a dialog is open. A command typed in Claude's shell mode starts
	 * with `!`. `unknown` when the box shows but the capture lost the styles
	 * that tell a placeholder from a draft.
	 */
	composer: Composer;
	/**
	 * Claude's or OpenCode's input box is in shell mode (`!`), where Enter runs
	 * the box as a shell command. Clearing the box leaves it.
	 */
	shellMode: boolean;
	/** Agy's `>` input box state (null when not showing an agy composer). */
	agyComposer: AgyComposerState | null;
	/** Codex's own dialogs (folder trust, model switch) that take the keyboard. */
	codexDialog: CodexDialog | null;
	/** Agy modal dialogs (folder trust, artifact review, subagent manage) that take the keyboard. */
	agyDialog: AgyDialogKind | null;
	/** The screen as text, with the input box's dim placeholder left out. */
	lines: string[];
};

// The escape that starts an SGR style sequence in a `capture-pane -e` line.
const ESC = String.fromCodePoint(0x1b);
const RULE = /^\s*[─━]{8,}\s*$/;
// Claude names the session inside the rule over its input box:
// `──────── pappardelle-061n ─`.
const INPUT_RULE = /^\s*[─━]{8,}/;
// In a narrow pane a long name leaves few dashes before it, or none:
// ` repo-sous-chef-with-a-rather-long-na… ─`.
const NAMED_INPUT_RULE = /^[─━]* \S.* [─━]$/;
// Claude writes over the box's top rule while a draft from its history is in
// it, and over both rules when a draft is taller than the box: `─── ↑ 5 more
// ───` above it, `─── ↓ 11 more ───` below.
const HISTORY_INPUT_RULE = /^─── History \d+\/\d+ ─/;
const SCROLLED_INPUT_RULE = /^─── ↑ \d+ more ─/;
const SCROLLED_BOTTOM_RULE = /^─── ↓ \d+ more ─/;
// What a draft scrolled to blank lines alone reads as: its text is off the
// screen, and `''` would let a send type into it.
const BLANK_DRAFT = '…';
const DASHED_RULE = /^\s*╌{8,}\s*$/;
// Below 25 columns the first line of a question ends at `to`.
const PROMPT_QUESTION = /^\s*(?:Do you want to|Would you like to)(?:\s|$)/;
/**
 * What a file prompt asks, up to the file's name. Joined across a wrap, the
 * name can lose the space before it.
 */
export const FILE_QUESTION =
	/^Do you want to (?:create|make this edit to|overwrite)/;
// A Yes or No with a note. A narrow pane loses the space after the comma of an
// empty one (`Yes,and tell Claude…`), then wraps the comma to the next line.
const NOTED = /^(?:Yes|No)(?:,|and |tell )/;
// The row whose rule can be edited. A narrow pane draws the rule in a column of
// its own, so its text can land between the row's words.
const ALLOW_RULE_ROW = /^Yes\b.*\bdon[’']t\b.*\bfor:/;
/** What a tool prompt asks; Fetch and the rest word their own. */
const TOOL_QUESTION = 'Do you want to proceed?';
// Codex's highlighted option, the one row of a prompt drawn at the left edge.
const CODEX_SELECTED = /^›\s*\d+\.\s/;
const PLAN_APPROVAL_LEAD = /^\s*Claude has written up a plan\b/;
// Claude 2.1.341 heads ExitPlanMode with `Ready to code?` over the plan, and
// asks `Would you like to proceed?` under the rule below it.
const PLAN_APPROVAL_READY = /^\s*Ready to code\?\s*$/;
const PLAN_APPROVAL_PROCEED = /^\s*Would you like to proceed\?\s*$/;
// Joined across a wrap, the footer's end can lose its spaces.
const PLAN_APPROVAL_ESC = /\s*·\s*esc\s*to\s*cancel\s*$/;
const PLAN_APPROVAL_QUESTION =
	/^Claude has written up a plan and is ready to execute\.\s+Would you like to proceed\?$/;
const PLAN_APPROVAL_OPTION = /^Yes,\s+(?:and\b|clear context\b|auto-accept\b)/i;
const PLAN_APPROVAL_ONCE = /^Yes,\s+(?:proceed|manually approve edits)$/i;
const PLAN_APPROVAL_HINT = /^\s*shift\+tab\b/i;
const PLAN_APPROVAL_FOOTER = /^\s*ctrl\+g to edit\b/i;
const OPTION = /^\s*(❯\s*)?(\d+)\.\s+(.+?)\s*$/;
// In a pane shorter than its permission prompt, Claude leaves out options away
// from the cursor, with an arrow in the cursor's column of the one next to them,
// and counts the prompt's rows off the top of the screen under the options.
const FOLDED_OPTION = /^\s*(?:(❯)|[↑↓])?\s*(\d+)\.\s+(.+?)\s*$/;
const HIDDEN_ROWS = /^ ↑ \d+ more\b/;
// Claude's working line: `* Caramelizing… (5s · thinking)`, and for its
// first seconds just `· Warping…`. The line after a turn, `✻ Cogitated for
// 17s · done`, has neither the timer nor the ellipsis.
const CLAUDE_SPINNER = /\(\d+[smh](?: \d+[smh])* ·|^\s*[·✢✳✶✻✽*] \S+…/;
const CODEX_SPINNER = /\bWorking \(/;
// `enter continue · esc quit`, `t trust all · enter review · esc close`.
// Agy's question and subagent-manage footers also pair `enter <word> · esc <word>`,
// so match only Codex's lowercase verb set.
const CODEX_DIALOG_FOOTER =
	/^\s*(?:[a-z ]+ · )?enter (?:continue|confirm|review|select) · esc (?:quit|skip|close|back)\s*$/;
// A dialog's title is the bold line over it.
const BOLD_LINE = new RegExp(
	`^\\s*${ESC}\\[1m\\s*([^${ESC}]+?)\\s*${ESC}\\[0m\\s*$`,
);
const CODEX_OPTION = /^\s*(›\s*)?(\d+)\.\s/;
// Typing into the free-text row puts `-- INSERT -- · ` in front.
const QUESTION_FOOTER = /^\s*(?:-- INSERT -- · )?Enter to select · /;
// Claude Code 2.1.340 heads a question dialog with `Ask · <header>`, or with
// every question's header and Submit when it asks several
// (`Ask  Cold start ✔   mise.toml   Submit`), drawing the shown one inverse.
// 2.1.341 puts a `Planning:` block between the rule and the header in plan
// mode, so the dialog is found from its footer at the bottom of the screen.
// A narrow pane with a long first title leaves `Ask` alone on its line.
const ASK_HEADER = /^\s*Ask(?: · (.+)|\s{2,}(\S.*)|\s*)$/;
// A narrow pane drops the footer's first hints, down to `enter to select ·
// esc to cancel` or below about 35 columns `esc to cancel`, or `ctrl+g to
// edit in <editor>` while a free-text row is open, and wraps the rest of it
// onto the lines below, even mid-hint (`-- INSERT -- · enter to`). Below 30
// columns it wraps a word a line, leaving the hint's first word alone beside
// the INSERT mark; a line of only `enter` elsewhere is a description's.
const ASK_FOOTER =
	/^\s*(?:(?:-- INSERT -- · )?(?:↑\/↓ to navigate|←\/→ to switch|enter to\b.*?|space to toggle|ctrl\+g to\b.*?|esc to cancel)(?: · |\s*$)|-- INSERT -- · (?:enter|ctrl\+g)\s*$)/;
const AGY_QUESTION_FOOTER =
	/^\s*↑\/↓ Navigate · enter (?:Select|Write-in) · esc Skip\s*$/;
const AGY_WRITE_IN_FOOTER = /^\s*enter Submit · esc Back\s*$/;
const AGY_YOUR_ANSWER = /^\s*Your answer:\s*$/;
const AGY_MANAGE_FOOTER =
	/^\s*↑\/↓ navigate · \/ select · enter confirm · esc cancel\s*$/;
// After an approval inside subagent manage is answered, agy stays on the
// subagent trajectory screen with this footer until Escape returns to main.
const AGY_SUBAGENT_DETAIL_FOOTER =
	/^\s*↑\/↓ scroll · pgup\/pgdown page\b.*\besc back\s*$/;
const AGY_TRUST_FOOTER = /^\s*↑\/↓ Navigate · enter Confirm\s*$/;
const AGY_TRUST_PROMPT = /^\s*Do you trust the contents of this project\?\s*$/;
const AGY_ARTIFACT_REVIEW_FOOTER =
	/^\s*Keyboard:\s+↑\/↓ Navigate\b.*(?:\by\/n Approve\/reject\b|\bp [Pp]review\b).*\besc (?:Done|Dismiss)\s*$/;
const AGY_CONFIG_FOOTER =
	/^\s*Keyboard:\s+↑\/↓ Navigate\b.*\s←\/→ Change\b.*\besc Clear Search\/Exit\s*$/;
const AGY_MODEL_PICKER_FOOTER =
	/^\s*Keyboard:\s+↑\/↓ Navigate\b.*\s←\/→ Effort\b.*\besc Go Back\s*$/;
const AGY_CONFIG_SUBMENU_FOOTER =
	/^\s*Keyboard:\s+↑\/↓ Navigate\b.*\benter (?:Select|Save)\b.*\besc (?:Go Back|Cancel)\s*$/;
const AGY_QUOTA_PANEL_FOOTER = /^\s*↑\/↓ Scroll\b.*\besc Close\s*$/;
const AGY_QUOTA_PANEL_CONTENT =
	/^\s*(?:└\s+Models & Quota|(?:GEMINI|CLAUDE AND GPT) MODELS|(?:Weekly|Five Hour) Limit Remaining|Quota exhausted)\s*$/i;
// Agy permission footers start with `↑/↓ Navigate` and omit `enter` (unlike
// questions `enter Select` and trust `enter Confirm`).
const AGY_PERMISSION_FOOTER = /^\s*↑\/↓ Navigate(?:\s+·\s+(?!enter\b).*)?\s*$/;
const COL0_RULE = /^[─━]{8,}\s*$/;
/** The line agy draws for the lines it leaves out of a tall command. */
export const AGY_HIDDEN_LINES = /^\s*⋯\s*\(\d+\s+lines?\s+hidden\)\s*$/;
const AGY_DIFF_LINE = /^\s*(?:\d+\s+[+-]?|@@|[+-]{3}\s|$)/;
const AGY_TRUNCATED_ARGS = /(?:\.{3}|…)\)?$/;
const AGY_ARTIFACT_REVIEW_BANNER =
	/\b\d+\s+artifacts?(?:\(s\))?\s+·\s+\/artifact to review\s*$/;
const AGY_SUBAGENT_APPROVAL_BANNER = /^\s*┃\s+ctrl\+k approve\b/;
const AGY_INLINE_APPROVAL_BANNER =
	/^\s*┃\s+(?:ctrl\+k approve\b|.+?\s+needs approval\b)/;
const AGY_SUBAGENT_HEADER = /^(.+?)\s+needs approval for\s+(.+?)\s*$/;
const AGY_SUBAGENT_TOOL_NAMES: Record<string, string> = {
	Bash: 'Bash command',
	RunCommand: 'Bash command',
	Create: 'Create file',
	Write: 'Create file',
	WriteFile: 'Create file',
	Edit: 'Edit file',
	EditFile: 'Edit file',
	Update: 'Edit file',
	Read: 'Read file',
	ReadFile: 'Read file',
};
const AGY_FILE_HEADERS = new Set([
	'Create file',
	'Edit file',
	'Update file',
	'Write file',
	'Overwrite file',
]);
const AGY_FILE_QUESTION =
	/^Allow (?:creation|editing|updating|writing|overwriting) of this file\?$/;
const AGY_HEADER_QUESTIONS: Record<string, RegExp> = {
	Command: /^Run this command\?$/,
	'File access': /^Allow access to this file\?$/,
	MCP: /^Allow calling this tool\?$/,
};
const AGY_EXPAND_HINT = /\s+\(ctrl\+o to expand\)\s*$/;
const AGY_ANNOUNCEMENT_DISMISS = /^\s*┃\s+esc to dismiss\s*$/;
const AGY_COMPLETION_FOOTER =
	/^\s*↑\/↓\s+Navigate\s+·\s+enter\s+Select\s+·\s+tab\s+Complete\s*$/;
const AGY_VIM_INSERT = /^\s*--\s+INSERT\s+--(?:\s|$)/;
const AGY_ESC_TO_CANCEL =
	/^\s*(?:--\s+INSERT\s+--\s+)?esc\s+to\s+cancel(?:\s{2,}|$)/;
const AGY_BRAILLE_SPINNER = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+\S/;
// Lowercase `esc to cancel` followed by spaces/EOL matches agy's footer, not
// Claude's `Esc to cancel · Tab to amend`; model lines require agy's effort
// suffix or `auto ·` prefix rather than Codex's `<model> · <path>`.
const AGY_STATUS_FOOTER =
	/^\s*(?:--\s+INSERT\s+--\s+)?(?:(?:\?\s+for\s+shortcuts|esc\s+to\s+cancel)\s+)?(?:(?:auto|plan|manual|default|accept[- ]edits)\s+·\s+)?(?:Gemini|Claude|GPT)\b.*·\s*(?:minimal|low|medium|high|xhigh|max)\b(?:\s+·\s+\d+\s+(?:subagent|task)\(s\)(?:\s+·\s+\/tasks)?)?\s*$/;
const AGY_BOTTOM_LINE = new RegExp(
	`${AGY_ESC_TO_CANCEL.source}|${AGY_STATUS_FOOTER.source}`,
);
const AGY_OPTION = /^\s*(>\s*)?(\d+)\.\s+(.+?)\s*$/;
const AGY_WRITE_IN = /^Write-in(?:\.\.\.|:\s*(.+))$/;
const TYPE_SOMETHING = /^Type something(?: else)?\.?$/;
const CHECKBOX = /^\[([ ✔])\]\s*/;
// A bare reset time up to this far in the past is today's and has passed: a
// limit that reset at 4:28 AM, read at 5:00 AM, isn't tomorrow's.
const BARE_TIME_GRACE_MS = 6 * 60 * 60 * 1000;

const APPROVE_ONCE_LABELS = new Set([
	'Yes',
	'Yes, proceed',
	'Yes, run command',
	'Yes, allow creation',
	'Yes, allow edit',
	'Yes, allow update',
	'Yes, allow access',
	'Yes, allow tool call',
	'Yes, approve',
]);

function optionKind(label: string): OptionKind {
	if (APPROVE_ONCE_LABELS.has(label)) return 'approve_once';
	// "Yes, and don't ask again …", "Yes, and switch to auto mode" and
	// "Yes, and always allow …" widen what the agent may do beyond this call.
	if (/^Yes\b/.test(label)) return 'approve_always';
	if (/^No\b/.test(label)) return 'deny';
	return 'other';
}

function isOptionStop(line: string): boolean {
	return (
		QUESTION_FOOTER.test(line) ||
		ASK_FOOTER.test(line) ||
		AGY_QUESTION_FOOTER.test(line) ||
		AGY_WRITE_IN_FOOTER.test(line) ||
		AGY_YOUR_ANSWER.test(line) ||
		// Claude's permission footer: `Esc to cancel · Tab to amend`, and from
		// 2.1.341 `tab to amend · … · esc to cancel`, which a narrow pane cuts to
		// `tab to am… · esc to cancel` or `tab to… · esc to cancel`.
		/^\s*(?:esc to cancel\b|tab to(?: amend\b| ?\w*…))/i.test(line)
	);
}

function readOptions(
	lines: string[],
	from: number,
	{
		joinWrapped,
		end,
		optionPattern = OPTION,
		width,
	}: {
		joinWrapped: boolean;
		/**
		 * The line under the options, where the caller found it: the footer, or
		 * Claude's count of hidden rows. A line above it that reads like a footer
		 * (`enter to deploy`) is an option's.
		 */
		end?: number;
		optionPattern?: RegExp;
		/** The pane's width, which tells a word Claude broke from a wrap. */
		width?: number;
	},
): PromptOption[] {
	const options: PromptOption[] = [];
	let previous = '';
	let abovePrevious: string | undefined;
	for (const line of lines.slice(from, end)) {
		if (end === undefined && isOptionStop(line)) break;
		const match = optionPattern.exec(line);
		const last = options.at(-1);
		if (!match) {
			// A permission option's label wraps onto the lines under it. A
			// question's options have descriptions there instead.
			if (last && line.trim() && !RULE.test(line)) {
				if (joinWrapped)
					last.label = `${last.label}${wrapGap(previous, line, width, abovePrevious)}${line.trim()}`;
				else
					last.description = [last.description, line.trim()]
						.filter(Boolean)
						.join(' ');
			}

			abovePrevious = previous;
			previous = line;
			continue;
		}

		abovePrevious = undefined;
		previous = line;
		const label = match[3]!;
		options.push({
			number: Number(match[2]),
			label,
			kind: optionKind(label),
			selected: Boolean(match[1]),
		});
	}

	return options;
}

function lastIndex(
	lines: readonly string[],
	test: (line: string, index: number) => boolean,
): number {
	for (let index = lines.length - 1; index >= 0; index--) {
		if (test(lines[index]!, index)) return index;
	}

	return -1;
}

const CODEX_APPROVAL =
	/^\s*Would you like to (run the following command|make the following edits)\?\s*$/;
const CODEX_APPROVAL_FOOTER = /^\s*Press enter to confirm or esc to cancel/;
// The longest a prompt's question or footer wraps, in the narrowest pane.
const PROMPT_QUESTION_LINES = 4;
/** The line Codex draws for the lines it leaves out: `[… 69 lines] ^a view all`. */
export const CODEX_HIDDEN_LINES = /^\s*\[…\s*\d+\s+lines?\]/;
// Codex ends each option with the key that picks it: `(y)`, `(esc)`.
const CODEX_SHORTCUT = /\s*\((\w+)\)$/;

/** A question or footer: the lines it is on, `end` excluded, and its text. */
type WrappedText = {at: number; end: number; text: string};

/**
 * The last text that matches `pattern`, joined where a narrow pane wraps it,
 * with the lines under it that are still part of it.
 */
function lastWrapped(
	lines: readonly string[],
	pattern: RegExp,
): WrappedText | null {
	for (let at = lines.length - 1; at >= 0; at--) {
		let text = '';
		let found: WrappedText | null = null;
		const last = Math.min(lines.length, at + PROMPT_QUESTION_LINES);
		for (let end = at; end < last && lines[end]!.trim(); end++) {
			text = `${text} ${lines[end]!.trim()}`.trimStart();
			if (pattern.test(text)) found = {at, end: end + 1, text};
		}

		if (found) return found;
	}

	return null;
}

/**
 * Codex's approval prompt: a bold question, the command after `$` or the
 * files after `Destination:`, and options chosen by their own keys. A command
 * that can't be found reads as empty, which no policy approves.
 */
function parseCodexApproval(lines: string[]): PermissionPrompt | null {
	const footer = lastWrapped(lines, CODEX_APPROVAL_FOOTER);
	// The live prompt is the bottom of the pane; one higher up is scrollback.
	if (!footer || lines.slice(footer.end).some(line => line.trim())) return null;
	const question = lastWrapped(lines.slice(0, footer.at), CODEX_APPROVAL);
	if (!question) return null;
	const body = lines.slice(question.end, footer.at);
	const firstOption = body.findIndex(line => /^\s*(?:›\s*)?1\.\s/.test(line));
	if (firstOption === -1) return null;
	const details = body.slice(0, firstOption);
	const options: PromptOption[] = [];
	for (const line of body.slice(firstOption)) {
		const match = /^\s*(›\s*)?(\d+)\.\s+(.+?)\s*$/.exec(line);
		if (match) {
			const shortcut = CODEX_SHORTCUT.exec(match[3]!)?.[1];
			const label = match[3]!.replace(CODEX_SHORTCUT, '');
			options.push({
				number: Number(match[2]),
				label,
				kind: optionKind(label),
				selected: Boolean(match[1]),
				...(shortcut ? {shortcut} : {}),
			});
		} else if (line.trim() && options.length > 0) {
			// A label wraps onto the lines under it in a narrow pane, its key last.
			const last = options.at(-1)!;
			const joined = `${last.label} ${line.trim()}`;
			const shortcut = CODEX_SHORTCUT.exec(joined)?.[1];
			last.label = joined.replace(CODEX_SHORTCUT, '');
			last.kind = optionKind(last.label);
			if (shortcut) last.shortcut = shortcut;
		}
	}

	// A line of the command can read as the question, and one of the command or
	// of a label that wraps as an option. Codex counts its options from 1, so
	// any other count has such a line in it.
	const numbers = body
		.slice(firstOption)
		.flatMap(line => /^\s*(?:›\s*)?(\d+)\.\s/.exec(line)?.[1] ?? []);
	const isAmbiguous =
		numbers.some((number, index) => Number(number) !== index + 1) ||
		lastWrapped(lines.slice(0, question.at), CODEX_APPROVAL) !== null;

	// Each field runs on to the next blank line, wrapped in a narrow pane.
	const field = (name: string, wrap = ' ') =>
		details.flatMap((line, index) => {
			if (!line.trimStart().startsWith(`${name}:`)) return [];
			const end = details.findIndex(
				(next, at) =>
					at > index &&
					(!next.trim() ||
						/^\s*\w+:/.test(next) ||
						CODEX_HIDDEN_LINES.test(next)),
			);
			return [
				details
					.slice(index, end === -1 ? undefined : end)
					.map(part => part.trim())
					.join(wrap)
					.slice(name.length + 1)
					.trim(),
			];
		});
	const cutOff = details.some(line => CODEX_HIDDEN_LINES.test(line));
	const isCommand = CODEX_APPROVAL.exec(question.text)![1]!.startsWith('run');
	const commandAt = details.findIndex(line => /^\s*\$ /.test(line));
	// The command runs to the options, blank lines and all.
	const drawn =
		isCommand && commandAt !== -1
			? details.slice(commandAt).map(line => line.trimEnd())
			: [];
	while (drawn.at(-1) === '') drawn.pop();
	const command = drawn.map(line => line.replace(/^\s*(?:\$ )?/, ''));

	const files = isCommand ? undefined : field('Destination', '\n');
	return {
		tool: isCommand ? 'Bash command' : 'Codex edits',
		subagent: null,
		description: (isCommand ? field('Reason') : field('Description')).join(' '),
		command: isCommand ? command.join('\n') : (files ?? []).join('\n'),
		...(isCommand ? {drawn} : {}),
		question: question.text,
		options,
		...(isAmbiguous ? {unclear: true} : {}),
		source: 'codex',
		choose: 'shortcut',
		...(files ? {files} : {}),
		cutOff,
	};
}

const CODEX_MCP_APPROVAL =
	/^\s*Allow the (.+?) MCP server to run tool "(.+)"\?\s*$/;
const CODEX_MCP_FOOTER = /^\s*enter to submit \| esc to cancel\s*$/;
// `› 1. Allow                   Run the tool and continue`
const CODEX_MCP_OPTION = /^\s*(›\s*)?(\d+)\.\s+(.+?)(?:\s{2,}(.+?))?\s*$/;
const CODEX_MCP_OPTION_KINDS: Record<string, OptionKind> = {
	Allow: 'approve_once',
	'Allow for this session': 'approve_always',
	'Always allow': 'approve_always',
	Cancel: 'deny',
};

/**
 * Codex's approval for a call to an MCP tool: the server and tool, the call's
 * arguments, and options the arrows and Enter choose, except Cancel, which
 * Escape takes.
 */
function parseCodexMcpApproval(lines: string[]): PermissionPrompt | null {
	const footer = lastWrapped(lines, CODEX_MCP_FOOTER);
	if (!footer || lines.slice(footer.end).some(line => line.trim())) return null;
	const question = lastWrapped(lines.slice(0, footer.at), CODEX_MCP_APPROVAL);
	if (!question) return null;
	const [, server, tool] = CODEX_MCP_APPROVAL.exec(question.text)!;
	const body = lines.slice(question.end, footer.at);
	const firstOption = body.findIndex(line => /^\s*(?:›\s*)?1\.\s/.test(line));
	if (firstOption === -1) return null;
	const options = body
		.slice(firstOption)
		.map(line => CODEX_MCP_OPTION.exec(line))
		.filter(match => match !== null)
		.map(
			([, selected, number, label, description]): PromptOption => ({
				number: Number(number),
				label: label!,
				kind: CODEX_MCP_OPTION_KINDS[label!] ?? 'other',
				selected: Boolean(selected),
				...(description ? {description} : {}),
				...(label === 'Cancel' ? {shortcut: 'esc'} : {}),
			}),
		);
	return {
		tool: 'MCP',
		subagent: null,
		description: `${server}/${tool}`,
		command: trimBlankLines(body.slice(0, firstOption))
			.map(line => line.trim())
			.join('\n'),
		question: question.text,
		options,
		source: 'codex',
		choose: 'shortcut',
		cutOff: false,
	};
}

function trimBlankLines(lines: readonly string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && !lines[start]!.trim()) start++;
	while (end > start && !lines[end - 1]!.trim()) end--;
	return lines.slice(start, end);
}

/**
 * Scan backwards above an agy `MCP` permission header for the `● server/tool(args)`
 * transcript call line in the current turn so the approval gate and classifier
 * see the arguments too.
 */
function findAgyMcpCallLine(
	lines: readonly string[],
	before: number,
	mcpName: string,
): string {
	for (let index = before - 1; index >= 0; index--) {
		const rawLine = lines[index]!;
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith('● ')) {
			const stripped = trimmed.slice(2).replace(AGY_EXPAND_HINT, '').trim();
			if (
				!mcpName ||
				stripped.startsWith(`${mcpName}(`) ||
				stripped === mcpName
			) {
				return stripped;
			}

			return '';
		}

		// Stop at a turn separator rule or user prompt so an earlier turn's call
		// to the same MCP tool is never attributed to this prompt.
		if (RULE.test(trimmed) || /^>\s+\S/.test(rawLine)) return '';
	}

	return '';
}

function anchoredFooterAt(
	lines: readonly string[],
	match: (line: string) => boolean,
): number {
	const at = lastIndex(lines, match);
	if (at === -1) return -1;
	return lines
		.slice(at + 1)
		.every(line => !line.trim() || AGY_BOTTOM_LINE.test(line))
		? at
		: -1;
}

export type AgySubagentManageApproval = {
	cursor: number;
	denyNumber: number;
	tool: string;
	rawTool: string;
	command: string | null;
};

/**
 * Parse the approval choices and highlighted call inside agy's `subagent_manage`
 * view so denying can verify the right pending action and move to `No, deny`.
 */
export function parseAgySubagentManageApproval(
	screen: string,
): AgySubagentManageApproval | null {
	const lines = stripVTControlCharacters(screen).split('\n');
	const markerAt = lastIndex(lines, line =>
		/^\s*⚠\s+Approval Required\s*$/.test(line),
	);
	if (markerAt === -1) return null;
	const endRel = lines
		.slice(markerAt + 1)
		.findIndex(line => RULE.test(line) || AGY_MANAGE_FOOTER.test(line));
	const sectionEnd = endRel === -1 ? lines.length : markerAt + 1 + endRel;
	const section = lines.slice(markerAt + 1, sectionEnd);
	const firstOption = section.findIndex(line =>
		/^\s*(?:>\s*)?1\.\s/.test(line),
	);
	if (firstOption === -1) return null;
	const beforeOptions = section.slice(0, firstOption);
	const toolRowAt = beforeOptions.findIndex(line => /^\s*>\s+\S/.test(line));
	if (toolRowAt === -1) return null;
	const rawTool = /^\s*>\s+(.+?)\s*$/.exec(beforeOptions[toolRowAt]!)![1]!;
	const tool = AGY_SUBAGENT_TOOL_NAMES[rawTool] ?? rawTool;
	const detail = beforeOptions
		.slice(toolRowAt + 1)
		.map(line => line.trim())
		.filter(line => line !== '' && line !== rawTool)
		.join('\n');

	const options = readOptions(section, firstOption, {
		joinWrapped: true,
		optionPattern: AGY_OPTION,
	});
	const selected = options.find(option => option.selected);
	const deny = options.find(option => option.kind === 'deny');
	if (!selected || !deny) return null;

	// Trajectory lines below the approval section show the pending `● tool(args)` call.
	let trajectoryCommand = '';
	const below = lines.slice(sectionEnd);
	for (let index = below.length - 1; index >= 0; index--) {
		const cleaned = below[index]!.trim().replace(AGY_EXPAND_HINT, '');
		const match = /^●\s+([^(]+)\((.*)\)$/.exec(cleaned);
		if (match && match[1]!.trim() === rawTool) {
			trajectoryCommand = match[2]!.trim();
			break;
		}
	}

	return {
		cursor: selected.number,
		denyNumber: deny.number,
		tool,
		rawTool,
		command: detail || trajectoryCommand || null,
	};
}

function parseAgyPermission(lines: string[]): PermissionPrompt | null {
	const footerAt = anchoredFooterAt(lines, line =>
		AGY_PERMISSION_FOOTER.test(line),
	);
	if (footerAt === -1) return null;
	const firstOptionAt = lastIndex(lines.slice(0, footerAt), line =>
		/^\s*(?:>\s*)?1\.\s/.test(line),
	);
	if (firstOptionAt === -1) return null;
	const options = readOptions(lines.slice(0, footerAt), firstOptionAt, {
		joinWrapped: true,
		optionPattern: AGY_OPTION,
	});
	if (options.length === 0) return null;
	const questionAt = lastIndex(
		lines.slice(0, firstOptionAt),
		line => line.trim() !== '',
	);
	if (questionAt === -1) return null;
	const question = lines[questionAt]!.trim();
	if (!question.endsWith('?')) return null;

	// Require column-0 rule + header and question-type agreement so a shell
	// command or diff printing `File access\n────` cannot spoof the tool type.
	let ruleAt = -1;
	let headerAt = -1;
	for (let index = questionAt - 1; index >= 1; index--) {
		if (!COL0_RULE.test(lines[index]!)) continue;
		const candidateAt = lastIndex(
			lines.slice(0, index),
			line => line.trim() !== '',
		);
		if (candidateAt === -1) continue;
		const candidateLine = lines[candidateAt]!;
		if (candidateLine.startsWith(' ') || candidateLine.startsWith('\t'))
			continue;
		const headerName = candidateLine.trim();
		const expectedQuestion = AGY_FILE_HEADERS.has(headerName)
			? AGY_FILE_QUESTION
			: AGY_HEADER_QUESTIONS[headerName];
		if (expectedQuestion?.test(question)) {
			ruleAt = index;
			headerAt = candidateAt;
			break;
		}
	}

	if (ruleAt === -1 || headerAt === -1) return null;
	const header = lines[headerAt]!.trim();
	const body = trimBlankLines(lines.slice(ruleAt + 1, questionAt));
	const base = {
		subagent: null,
		question,
		options,
		choose: 'digit' as const,
		source: 'agy' as const,
	};

	if (header === 'Command') {
		const width = paneWidth(lines);
		const reqAt = body.findIndex(line =>
			/^\s*Requesting permission for:\s*$/.test(line),
		);
		const commandLines = trimBlankLines(
			reqAt === -1 ? body : body.slice(reqAt + 1),
		).map(line => line.replace(/^ {1,3}/, '').trimEnd());
		return {
			...base,
			tool: 'Bash command',
			description: '',
			command: commandLines.join('\n'),
			...(width === undefined ? {} : {width}),
			cutOff: commandLines.some(line => AGY_HIDDEN_LINES.test(line)),
		};
	}

	if (AGY_FILE_HEADERS.has(header)) {
		const firstLine = body[0]?.trim() ?? '';
		const pathCandidate = firstLine
			.replace(/\s+(?:[+-]\d+(?:\s+[+-]\d+)*)$/, '')
			.trim();
		// If line 2 does not look like a diff/hunk line, the path may have wrapped.
		const unwrappedPath = body.length <= 1 || AGY_DIFF_LINE.test(body[1]!);
		const filePath =
			unwrappedPath && pathCandidate.startsWith('/')
				? pathCandidate
				: undefined;
		const diff = trimBlankLines(body.slice(1))
			.map(line => line.trimEnd())
			.join('\n');
		return {
			...base,
			tool: header === 'Update file' ? 'Edit file' : header,
			description: filePath ?? firstLine,
			command: diff,
			...(filePath ? {filePath} : {}),
			cutOff: false,
		};
	}

	if (header === 'File access') {
		const detail = body.map(line => line.trim()).join('\n');
		const firstLine = body[0]?.trim() ?? '';
		const singleLine = body.length === 1;
		const readMatch = /^Read:\s+(.+)$/.exec(firstLine);
		if (readMatch) {
			const rawPath = readMatch[1]!.trim();
			const filePath =
				singleLine && rawPath.startsWith('/') ? rawPath : undefined;
			return {
				...base,
				tool: 'Read file',
				description: rawPath,
				command: detail,
				...(filePath ? {filePath} : {}),
				cutOff: false,
			};
		}

		// Non-`Read:` file access stays `File access` so `{reading: true}` is never granted.
		const otherPath = singleLine
			? /^[A-Za-z][A-Za-z0-9 _-]*:\s+(\/\S.*)$/.exec(firstLine)?.[1]?.trim()
			: undefined;
		return {
			...base,
			tool: 'File access',
			description: firstLine,
			command: detail,
			...(otherPath ? {filePath: otherPath} : {}),
			cutOff: false,
		};
	}

	const mcpName = body[0]?.trim() ?? '';
	const callLine = findAgyMcpCallLine(lines, headerAt, mcpName);
	const command = callLine || body.map(line => line.trim()).join('\n');
	return {
		...base,
		tool: 'MCP',
		description: mcpName,
		command,
		cutOff: !callLine || AGY_TRUNCATED_ARGS.test(callLine),
	};
}

/**
 * Agy draws subagent approval requests as an inline `┃` banner above its live
 * composer while the subagent pauses (`ctrl+k approve · alt+j manage`).
 */
function parseAgySubagentBanner(
	lines: string[],
	raw: string[],
): PermissionPrompt | null {
	const input = composerLine(lines, raw);
	if (input?.glyph !== '>') return null;
	const topRule = input.at - 1;
	const actionAt = lastIndex(
		lines.slice(0, topRule),
		line => line.trim() !== '',
	);
	if (actionAt === -1 || !AGY_SUBAGENT_APPROVAL_BANNER.test(lines[actionAt]!))
		return null;
	let start = actionAt;
	while (start > 0 && /^\s*┃/.test(lines[start - 1]!)) start--;
	const stripped = lines
		.slice(start, actionAt)
		.map(line => line.replace(/^\s*┃ ?/, '').trimEnd());
	const headerLine = stripped.find(line => line.trim() !== '')?.trim() ?? '';
	const headerMatch = AGY_SUBAGENT_HEADER.exec(headerLine);
	if (!headerMatch) return null;
	const subagent = headerMatch[1]!.trim();
	const rawTool = headerMatch[2]!.trim();

	const callStart = stripped.findIndex(line =>
		line.trimStart().startsWith('● '),
	);
	if (callStart === -1) return null;
	const callLines = trimBlankLines(stripped.slice(callStart));
	let cutOff = callLines.some(line => AGY_HIDDEN_LINES.test(line));
	const joinedCall = callLines
		.map((line, index) =>
			(index === 0 ? line.trimStart() : line.replace(/^ {1,2}/, '')).trimEnd(),
		)
		.join('\n');
	const afterBullet = joinedCall.replace(/^●\s+/, '');
	const openMatch = /^([^(]+)\(([\s\S]*)$/.exec(afterBullet);
	let args: string;
	if (!openMatch) {
		args = afterBullet;
		if (AGY_TRUNCATED_ARGS.test(afterBullet)) cutOff = true;
	} else if (afterBullet.endsWith(')')) {
		args = openMatch[2]!.slice(0, -1).trim();
		if (AGY_TRUNCATED_ARGS.test(args)) cutOff = true;
	} else {
		args = openMatch[2]!.trim();
		cutOff = true;
	}

	const tool = AGY_SUBAGENT_TOOL_NAMES[rawTool] ?? rawTool;
	const filePath =
		(tool === 'Create file' || tool === 'Edit file' || tool === 'Read file') &&
		!args.includes('\n') &&
		!cutOff &&
		args.startsWith('/')
			? args
			: undefined;

	const bottomRule = findBottomRule(lines, input.at);
	const footerLines = bottomRule === -1 ? [] : lines.slice(bottomRule + 1);
	const vimInsert = footerLines.some(line => AGY_VIM_INSERT.test(line));

	return {
		tool,
		subagent,
		description: '',
		command: args,
		question: headerLine,
		options: [
			{
				number: 1,
				label: 'Yes, approve',
				kind: 'approve_once',
				selected: true,
				shortcut: 'C-k',
			},
			{
				number: 2,
				label: 'No, deny',
				kind: 'deny',
				selected: false,
				shortcut: 'M-j',
			},
		],
		choose: 'shortcut',
		source: 'agy',
		...(filePath ? {filePath} : {}),
		subagentBanner: {vimInsert},
		cutOff,
	};
}

function planOptionKind(label: string): OptionKind {
	if (PLAN_APPROVAL_ONCE.test(label)) return 'approve_once';
	if (PLAN_APPROVAL_OPTION.test(label)) return 'approve_always';
	if (/^No\b/.test(label)) return 'deny';
	return 'other';
}

/**
 * Stable identity for a permission prompt across pre-press checks, settlement
 * and watch cursors. Excludes `selected` so highlight-only digit presses do
 * not look like a new prompt.
 */
export function permissionIdentity(
	permission: PermissionPrompt | null | undefined,
): unknown[] | null {
	if (!permission) return null;
	return [
		permission.kind ?? null,
		permission.tool,
		permission.subagent,
		permission.description,
		permission.planPath ?? null,
		permission.question,
		permission.command,
		permission.options.map(option => [option.number, option.label]),
	];
}

/** Where ExitPlanMode's question ends, and the question, by either layout. */
function planApprovalQuestion(
	lines: readonly string[],
): {questionEnd: number; question: string} | null {
	const nextLine = (from: number) =>
		lines.slice(from).findIndex(line => line.trim() !== '') + from;
	const readyAt = lastIndex(lines, line => PLAN_APPROVAL_READY.test(line));
	const ruleAt =
		readyAt === -1
			? -1
			: lines.findIndex((line, index) => index > readyAt && RULE.test(line));
	const questionAt = ruleAt === -1 ? -1 : nextLine(ruleAt + 1);
	if (questionAt > ruleAt && PLAN_APPROVAL_PROCEED.test(lines[questionAt]!))
		return {questionEnd: questionAt, question: lines[questionAt]!.trim()};

	// `Ready to code?` can be the agent's own text in scrollback.
	return legacyPlanApprovalQuestion(lines);
}

function legacyPlanApprovalQuestion(
	lines: readonly string[],
): {questionEnd: number; question: string} | null {
	const leadAt = lastIndex(lines, line => PLAN_APPROVAL_LEAD.test(line));
	if (leadAt === -1) return null;
	// A real ExitPlanMode dialog sits directly under its top divider rule.
	const aboveLead = lastIndex(
		lines.slice(0, leadAt),
		line => line.trim() !== '',
	);
	if (aboveLead === -1 || !RULE.test(lines[aboveLead]!)) return null;

	let questionEnd = -1;
	const questionParts: string[] = [];
	for (
		let index = leadAt;
		index < Math.min(lines.length, leadAt + 4);
		index++
	) {
		const trimmed = lines[index]!.trim();
		if (
			!trimmed ||
			RULE.test(lines[index]!) ||
			INPUT_RULE.test(lines[index]!) ||
			OPTION.test(lines[index]!)
		) {
			break;
		}

		questionParts.push(trimmed);
		if (trimmed.endsWith('?')) {
			questionEnd = index;
			break;
		}
	}

	if (questionEnd === -1) return null;
	const question = questionParts.join(' ');
	return PLAN_APPROVAL_QUESTION.test(question) ? {questionEnd, question} : null;
}

/**
 * Claude Code's ExitPlanMode dialog: anchored at the bottom of the screen so
 * quoted plan text in scrollback or a Bash command box can never shadow a live
 * tool permission prompt or question dialog.
 */
function parseClaudePlanApproval(lines: string[]): PermissionPrompt | null {
	const found = planApprovalQuestion(lines);
	if (!found) return null;
	const {questionEnd, question} = found;
	const firstOptionRel = lines
		.slice(questionEnd + 1)
		.findIndex(line => line.trim() !== '');
	if (firstOptionRel === -1) return null;
	const firstOptionAt = questionEnd + 1 + firstOptionRel;
	if (!/^\s*(?:❯\s*)?1\.\s/.test(lines[firstOptionAt]!)) return null;

	// Require a footer or bottom rule so a menu truncated off the bottom of the
	// screen is never treated as complete.
	let stopAt = lines.length;
	for (let index = firstOptionAt; index < lines.length; index++) {
		const line = lines[index]!;
		if (
			isOptionStop(line) ||
			PLAN_APPROVAL_FOOTER.test(line) ||
			INPUT_RULE.test(line)
		) {
			stopAt = index;
			break;
		}
	}

	if (stopAt === lines.length) return null;

	// Fail closed: only the edit footer (which may wrap across lines in narrow
	// panes), at most one bottom session rule, and blank lines may follow.
	const footerLines: string[] = [];
	let inFooter = false;
	let sawRule = false;
	for (const line of lines.slice(stopAt)) {
		if (!line.trim()) {
			inFooter = false;
			continue;
		}

		if (
			PLAN_APPROVAL_FOOTER.test(line) &&
			footerLines.length === 0 &&
			!sawRule
		) {
			inFooter = true;
			footerLines.push(line.trim());
			continue;
		}

		if (INPUT_RULE.test(line) && !sawRule) {
			sawRule = true;
			inFooter = false;
			continue;
		}

		if (
			inFooter &&
			/^\s+\S/.test(line) &&
			!isOptionStop(line) &&
			!OPTION.test(line) &&
			!PROMPT_QUESTION.test(line)
		) {
			footerLines.push(line.trim());
			continue;
		}

		return null;
	}

	let planPath = '';
	const sepIndex = footerLines.findIndex(line => line.includes('·'));
	if (sepIndex !== -1) {
		const firstPart = footerLines[sepIndex]!.slice(
			footerLines[sepIndex]!.indexOf('·') + 1,
		).trim();
		planPath = [firstPart, ...footerLines.slice(sepIndex + 1)]
			.join('')
			.replace(PLAN_APPROVAL_ESC, '');
		// A narrow footer elides part of the path.
		if (planPath.includes('…')) planPath = '';
	}

	const optionLines: string[] = [];
	let inHint = false;
	for (const line of lines.slice(firstOptionAt, stopAt)) {
		if (OPTION.test(line)) {
			inHint = false;
			optionLines.push(line);
			continue;
		}

		if (PLAN_APPROVAL_HINT.test(line)) {
			inHint = true;
			continue;
		}

		if (inHint) {
			if (!line.trim()) inHint = false;
			continue;
		}

		optionLines.push(line);
	}

	const options = readOptions(optionLines, 0, {joinWrapped: true}).map(
		option => ({
			...option,
			kind: planOptionKind(option.label),
		}),
	);
	if (
		options.length === 0 ||
		options.length > 9 ||
		!options.every((option, index) => option.number === index + 1) ||
		options.filter(option => option.selected).length !== 1
	) {
		return null;
	}

	return {
		kind: 'plan_approval',
		tool: 'Plan approval',
		subagent: null,
		description: '',
		command: '',
		...(planPath ? {planPath} : {}),
		question,
		options,
		choose: 'digit',
		cutOff: false,
	};
}

/** The pane's width, as Claude's session rule spans it, when one does. */
function paneWidth(lines: readonly string[]): number | undefined {
	const widths = lines.map(line => line.trimEnd().length);
	const rule = Math.max(
		0,
		...lines.filter(line => RULE.test(line)).map(line => line.trimEnd().length),
	);
	return rule > 0 && widths.every(width => width <= rule) ? rule : undefined;
}

/**
 * What goes back between two lines Claude wrapped: nothing where it broke a
 * word. It breaks only a word too long for a line of its own, filling the
 * line to the pane's last column, and starts it on a fresh line only when
 * that saves a break. A word that ends at the edge by chance reads the same,
 * unless it is short enough to have moved down whole, or sits alone on a line
 * it would otherwise have started on the line above.
 */
function wrapGap(
	line: string,
	next: string,
	width: number | undefined,
	above?: string,
): '' | ' ' {
	const end = line.trimEnd();
	if (width === undefined) return ' ';
	// Claude leaves the pane's last column empty.
	const edge = width - 1;
	if (end.length < edge) return ' ';
	const indent = next.length - next.trimStart().length;
	const room = edge - indent;
	const tail = /\S*$/.exec(end)![0];
	const word = tail.length + /^\s*(\S*)/.exec(next)![1]!.length;
	if (word <= room) return ' ';
	const alone = end.length - tail.length === indent;
	if (alone && above !== undefined && above.trimEnd().length < edge) {
		const remaining = room - (above.trimEnd().length - indent + 1);
		const startsHere = 1 + Math.floor((word - remaining - 1) / room);
		const startsBelow = Math.floor((word - 1) / room);
		if (startsBelow >= startsHere) return ' ';
	}

	return '';
}

/**
 * Claude's permission question, which a narrow pane wraps before its `?`
 * (`Do you want to make this edit to` over `README.md?`).
 */
function promptQuestion(
	lines: readonly string[],
	width: number | undefined,
): {at: number; end: number; question: string} | null {
	const at = lastIndex(lines, line => PROMPT_QUESTION.test(line));
	if (at === -1) return null;
	for (
		let end = at;
		end < Math.min(lines.length, at + PROMPT_QUESTION_LINES);
		end++
	) {
		if (end > at && (lines[end]!.trim() === '' || OPTION.test(lines[end]!)))
			return null;
		if (/\?\s*$/.test(lines[end]!))
			return {
				at,
				end,
				question: lines
					.slice(at, end + 1)
					.map(
						(line, index) =>
							`${index === 0 ? '' : wrapGap(lines[at + index - 1]!, line, width, index > 1 ? lines[at + index - 2] : undefined)}${line.trim()}`,
					)
					.join(''),
			};
	}

	return null;
}

/**
 * Whether the prompt whose options start at `from` is the one on screen. It
 * is indented, with nothing under it but a rule naming the session, which the
 * rule under the input box doesn't. One quoted in the transcript has a message,
 * the input box or another dialog under it, at the left edge or in OpenCode's
 * gutter.
 */
function isOnScreen(lines: readonly string[], from: number): boolean {
	const below = lines.slice(from).filter(line => line.trim() !== '');
	const edge = below.findIndex(
		line =>
			OPENCODE_GUTTER.test(line) ||
			(/^\S/.test(line) && !CODEX_SELECTED.test(line)),
	);
	return (
		edge === -1 ||
		(edge === below.length - 1 && NAMED_INPUT_RULE.test(below[edge]!.trimEnd()))
	);
}

/**
 * Tab on the Yes or No of a tool or file prompt opens a note after it (`Yes,
 * and tell Claude what to do next` until the chef types), which the row keeps
 * once the cursor leaves. A Yes with a note still approves only this call.
 * Other prompts have such rows of their own, like Fetch's `No, and tell Claude
 * what to do differently`. The rule row takes text whenever the cursor is on it.
 */
function readTextFields(
	question: string,
	options: PromptOption[],
): Pick<PermissionPrompt, 'options' | 'textField'> {
	if (question !== TOOL_QUESTION && !FILE_QUESTION.test(question))
		return {options};
	const hasNote = ({number, label}: PromptOption) =>
		NOTED.test(label) && label.startsWith(number === 1 ? 'Yes' : 'No');
	const selected = options.find(option => option.selected);
	const textField =
		selected &&
		(hasNote(selected)
			? 'note'
			: ALLOW_RULE_ROW.test(selected.label)
				? 'allow_rule'
				: undefined);
	return {
		options: options.map(option =>
			option.number === 1 && hasNote(option)
				? {...option, kind: 'approve_once'}
				: option,
		),
		...(textField ? {textField} : {}),
	};
}

function parsePermission(
	lines: string[],
	raw: string[],
): PermissionPrompt | null {
	const codex = parseCodexApproval(lines) ?? parseCodexMcpApproval(lines);
	if (codex) return codex;
	const agy = parseAgyPermission(lines);
	if (agy) return agy;
	const agySubagent = parseAgySubagentBanner(lines, raw);
	if (agySubagent) return agySubagent;
	const planApproval = parseClaudePlanApproval(lines);
	if (planApproval) return planApproval;
	const width = paneWidth(lines);
	const prompt = promptQuestion(lines, width);
	if (!prompt || !isOnScreen(lines, prompt.end + 1)) return null;
	const {at: questionAt, question} = prompt;
	const hiddenRowsAt = lines.findIndex(
		(line, index) => index > prompt.end && HIDDEN_ROWS.test(line),
	);
	const options = readOptions(lines, prompt.end + 1, {
		joinWrapped: true,
		optionPattern: FOLDED_OPTION,
		width,
		...(hiddenRowsAt === -1 ? {} : {end: hiddenRowsAt}),
	});
	if (options.length === 0) return null;
	// A draft can read like a prompt, and a short pane cuts off the rule under
	// its box. A rule typed in the draft is indented; Claude's own is not.
	const inputAt = claudeInputAt(lines.slice(0, questionAt + 1));
	if (
		inputAt >
		lastIndex(lines.slice(0, questionAt), line => COL0_RULE.test(line))
	)
		return null;
	// With its first rows hidden, a rule over the question is the command's.
	const ruleAt =
		hiddenRowsAt === -1
			? lastIndex(lines.slice(0, questionAt), line => RULE.test(line))
			: -1;
	const body = lines.slice(ruleAt + 1, questionAt);
	const boxStart = body.findIndex(line => DASHED_RULE.test(line));
	const boxEnd = lastIndex(body, line => DASHED_RULE.test(line));
	const hasBox = boxStart !== -1 && boxEnd > boxStart;
	// Claude's hints sit outside the dashed box; inside it every line is the
	// command, whatever it starts with.
	const text = (part: string[], {boxed = false} = {}) => {
		const shown = part
			.filter(
				line =>
					boxed || !/^\s*(Tip:|This command requires approval)/.test(line),
			)
			.map(line => line.replace(/^ /, '').trimEnd());
		// Claude draws a bar down the left of a command of more than one line.
		const barred =
			boxed &&
			shown.some(line => line !== '') &&
			shown.every(line => line === '' || /^│(?: |$)/.test(line));
		return (barred ? shown.map(line => withoutBar(line)) : shown)
			.join('\n')
			.replace(/^\n+|\n+$/g, '');
	};
	// Claude's rule sits over the header, and its box opens below it. A
	// command's own lines can draw a rule too, so a box that only closes is
	// the surer sign. Codex draws neither.
	const isCodex = lines
		.slice(prompt.end + 1)
		.some(line => CODEX_SELECTED.test(line));
	if ((ruleAt === -1 && !isCodex) || (boxEnd !== -1 && boxStart === boxEnd)) {
		// Without the box's top, every line above its bottom is command.
		const boxed = hasBox
			? body.slice(boxStart + 1, boxEnd)
			: boxEnd === -1
				? []
				: lines.slice(0, ruleAt + 1 + boxEnd);
		return {
			tool: '',
			subagent: null,
			description: '',
			command: text(boxed, {boxed: true}),
			question,
			...readTextFields(question, options),
			choose: 'digit',
			cutOff: true,
		};
	}

	const headerAt = body.findIndex(line => line.trim() !== '');
	const header = body[headerAt]?.trim() ?? '';
	const [tool, from] = header.split(' · from the ');
	return {
		tool: tool ?? header,
		subagent: from?.replace(/ agent$/, '') ?? null,
		description: text(
			body.slice(headerAt + 1, hasBox ? boxStart : headerAt + 1),
		),
		command: hasBox
			? text(body.slice(boxStart + 1, boxEnd), {boxed: true})
			: text(body.slice(headerAt + 1)),
		...(width === undefined ? {} : {width}),
		question,
		...readTextFields(question, options),
		choose: 'digit',
		cutOff: false,
	};
}

// The tab bar of a multi-question dialog, which stays up on its last step,
// "Review your answers", whose footer differs from the questions'.
const TAB_BAR = /^\s*←.*✔ Submit\s+→\s*$/;

function withCheckboxes(options: PromptOption[]): PromptOption[] {
	return options.map(option => {
		const box = CHECKBOX.exec(option.label);
		return box
			? {
					...option,
					label: option.label.slice(box[0].length),
					checked: box[1] === '✔',
				}
			: option;
	});
}

const AGY_OVERLAY_LOOKBACK = 45;

function agyOverlayHeaderAbove(
	lines: readonly string[],
	footerAt: number,
): 'config' | 'model_picker' | null {
	const floor = Math.max(0, footerAt - AGY_OVERLAY_LOOKBACK);
	for (let index = footerAt - 1; index >= floor; index--) {
		const line = lines[index]!;
		// Stop at the composer line above the overlay so scrollback text can't match.
		if (/^>(?: |$)/.test(line)) break;
		if (/^\s*Settings\s*$/.test(line)) return 'config';
		if (/^\s*Switch Model\s*$/.test(line)) return 'model_picker';
	}

	return null;
}

const AGY_DIALOG_SPECS: ReadonlyArray<{
	kind: AgyDialogKind;
	footer: RegExp;
	requireAbove?: RegExp;
	lookback?: number;
}> = [
	{kind: 'subagent_manage', footer: AGY_MANAGE_FOOTER},
	{kind: 'subagent_manage', footer: AGY_SUBAGENT_DETAIL_FOOTER},
	{kind: 'trust', footer: AGY_TRUST_FOOTER, requireAbove: AGY_TRUST_PROMPT},
	{kind: 'artifact_review', footer: AGY_ARTIFACT_REVIEW_FOOTER},
	{kind: 'model_picker', footer: AGY_MODEL_PICKER_FOOTER},
	{kind: 'config', footer: AGY_CONFIG_FOOTER},
	{
		kind: 'quota_panel',
		footer: AGY_QUOTA_PANEL_FOOTER,
		requireAbove: AGY_QUOTA_PANEL_CONTENT,
		lookback: AGY_OVERLAY_LOOKBACK,
	},
];

function parseAgyDialogKind(lines: string[]): AgyDialogKind | null {
	for (const {kind, footer, requireAbove, lookback} of AGY_DIALOG_SPECS) {
		const footerAt = anchoredFooterAt(lines, line => footer.test(line));
		if (footerAt === -1) continue;
		const floor = lookback === undefined ? 0 : Math.max(0, footerAt - lookback);
		if (
			!requireAbove ||
			lines.slice(floor, footerAt).some(line => requireAbove.test(line))
		) {
			return kind;
		}
	}

	const submenuAt = anchoredFooterAt(lines, line =>
		AGY_CONFIG_SUBMENU_FOOTER.test(line),
	);
	if (submenuAt !== -1) return agyOverlayHeaderAbove(lines, submenuAt);
	return null;
}

/** Claude draws a bar down the left of a wrapped question or command. */
const withoutBar = (line: string) => line.replace(/^\s*│ ?/, '');

function questionBlock(
	lines: readonly string[],
	before: number,
	edge: (line: string) => boolean,
): {at: number; lines: string[]} | null {
	const end = lastIndex(lines.slice(0, before), line => line.trim() !== '');
	if (end === -1) return null;
	let at = end;
	while (at > 0 && !edge(lines[at - 1]!)) at--;
	return {at, lines: lines.slice(at, end + 1)};
}

function parseAgyQuestion(lines: string[]): QuestionDialog | null {
	const footerAt = anchoredFooterAt(
		lines,
		line => AGY_QUESTION_FOOTER.test(line) || AGY_WRITE_IN_FOOTER.test(line),
	);
	if (footerAt === -1) return null;
	const open = AGY_WRITE_IN_FOOTER.test(lines[footerAt]!);
	const firstOptionAt = lastIndex(lines.slice(0, footerAt), line =>
		/^\s*(?:>\s*)?1\.\s/.test(line),
	);
	if (firstOptionAt === -1) return null;
	const block = questionBlock(
		lines,
		firstOptionAt,
		line => line.trim() === '' || RULE.test(line),
	);
	if (!block) return null;
	const question = block.lines
		.map(line => line.trim())
		.join(' ')
		.replace(/^Question \d+\/\d+:\s*/, '');
	const rows = withCheckboxes(
		readOptions(lines, firstOptionAt, {
			joinWrapped: false,
			optionPattern: AGY_OPTION,
		}),
	);
	const text = rows.find(option => AGY_WRITE_IN.test(option.label));
	const answerRel = lastIndex(lines.slice(firstOptionAt, footerAt), line =>
		AGY_YOUR_ANSWER.test(line),
	);
	const boxText =
		answerRel === -1
			? ''
			: lines
					.slice(firstOptionAt + answerRel + 1, footerAt)
					.map(line => line.trim())
					.filter(Boolean)
					.join(' ');
	const inlineText =
		(text ? AGY_WRITE_IN.exec(text.label)?.[1]?.trim() : undefined) ?? '';
	const typed = [inlineText, boxText].filter(Boolean).join(' ');
	return {
		tabs: [],
		question,
		options: rows.filter(option => option !== text),
		multiSelect: rows.some(option => option.checked !== undefined),
		cursor: rows.find(option => option.selected)?.number ?? null,
		textOption: text
			? {
					number: text.number,
					text: typed,
					open,
					// Agy leaves open Write-in on Escape (`esc Back`); Up stays in the box.
					...(open ? {closeKey: 'Escape' as const} : {}),
				}
			: null,
		step: null,
	};
}

const FIRST_OPTION = /^\s*(❯\s*)?1\.\s/;

/** Claude ticks a tab the chef answered, and the option they picked. */
const withoutTick = (text: string) => text.replace(/\s*✔$/, '');

// A tab's title, which can hold single spaces; two or more part tabs.
const BAR_TAB = /\S+(?: \S+)*/g;

/**
 * A multi-question dialog's tab bar: its header's line and, where a narrow
 * pane wraps it, the lines under it up to a blank one. `Ask` leads it and
 * the review step's tab, `Submit`, ends it; a question's own header can be
 * `Submit` too. `shown` is the tab drawn inverse. A tab is drawn padded,
 * one column in from the bar's edge; a title wider than the pane carries its
 * rest onto the next row at the edge itself, with no pad.
 */
function askBar(
	lines: readonly string[],
	raw: readonly string[],
	headerAt: number,
	end: number,
): {tabs: string[]; shown: number | null} | null {
	const inverse = firstInverse(raw.slice(headerAt, end));
	const edge = lines[headerAt]!.length - lines[headerAt]!.trimStart().length;
	const titles: string[] = [];
	let shown: number | null = null;
	for (const [row, line] of lines.slice(headerAt, end).entries()) {
		for (const match of line.matchAll(BAR_TAB)) {
			if (row > 0 && match.index === edge && titles.length > 1) {
				titles[titles.length - 1] += ` ${match[0]}`;
				continue;
			}

			if (
				inverse?.row === row &&
				inverse.at >= match.index &&
				inverse.at < match.index + match[0].length
			)
				shown = titles.length - 1;
			titles.push(match[0]);
		}
	}

	const bare = titles.map(title => withoutTick(title));
	if (bare.at(-1) !== 'Submit') return null;
	const tabs = bare.slice(1, -1);
	return {
		tabs,
		shown: shown !== null && shown >= 0 && shown < tabs.length ? shown : null,
	};
}

/** A multi-question dialog's last step, which lists the answers to submit. */
export const onReviewStep = (options: ReadonlyArray<{label: string}>) =>
	options[0]?.label === 'Submit answers' && options.at(-1)?.label === 'Cancel';

/**
 * The footer's first line when nothing but its wrapped rest, blanks and the
 * session rule follow it.
 */
function askFooterAt(lines: readonly string[]): number {
	let at = lastIndex(lines, line => ASK_FOOTER.test(line));
	if (at === -1) return -1;
	// It starts at the top of its block: the lines it wraps onto need not
	// look like a footer (`submit ·` under `-- INSERT -- · enter to`).
	let top = at;
	while (top > 0 && lines[top - 1]!.trim() !== '') top--;
	if (ASK_FOOTER.test(lines[top]!)) at = top;
	else while (at > 0 && ASK_FOOTER.test(lines[at - 1]!)) at--;
	let end = at + 1;
	while (
		end < lines.length &&
		lines[end]!.trim() !== '' &&
		!INPUT_RULE.test(lines[end]!)
	)
		end++;
	const after = lines.slice(end).filter(line => line.trim() !== '');
	return after.length === 0 ||
		(after.length === 1 && INPUT_RULE.test(after[0]!))
		? at
		: -1;
}

/**
 * Text Claude draws down a bar, blank lines (a bare bar) parting paragraphs:
 * each paragraph on one line, with a blank line between them.
 */
const paragraphs = (lines: readonly string[]) =>
	trimBlankLines(
		lines.map(line => withoutBar(line).trim().replaceAll(/\s+/g, ' ')),
	)
		.join('\n')
		.split(/\n{2,}/)
		.map(paragraph => paragraph.replaceAll('\n', ' '))
		.join('\n\n');

function parseAskQuestion(
	lines: string[],
	raw: readonly string[],
): QuestionDialog | null {
	const footerAt = askFooterAt(lines);
	if (footerAt === -1) return null;
	// A description that starts `Ask · …` is no header: no option follows it.
	// A bare `Ask` heads the dialog only right under its rule.
	const headerAt = lastIndex(
		lines.slice(0, footerAt),
		(line, index) =>
			ASK_HEADER.test(line) &&
			(line.trim() !== 'Ask' ||
				index === 0 ||
				RULE.test(lines[index - 1]!) ||
				lines[index - 1]!.trim() === '') &&
			lines.slice(index + 1, footerAt).some(row => FIRST_OPTION.test(row)),
	);
	if (headerAt === -1) return null;
	const firstOptionAt = lines
		.slice(0, footerAt)
		.findIndex((line, index) => index > headerAt && FIRST_OPTION.test(line));
	// A narrow pane wraps the header onto the lines under it, up to a blank one.
	let headerEnd = headerAt + 1;
	while (headerEnd < firstOptionAt && lines[headerEnd]!.trim() !== '')
		headerEnd++;
	const [, one] = ASK_HEADER.exec(lines[headerAt]!)!;
	const bar = one ? null : askBar(lines, raw, headerAt, headerEnd);
	if (!one && !bar) return null;
	// The review step lists the answers where a question would be.
	const question = paragraphs(lines.slice(headerEnd, firstOptionAt));
	// A tab the chef went back to ticks the option they chose.
	const rows = withCheckboxes(
		readOptions(lines, firstOptionAt, {joinWrapped: false, end: footerAt}),
	).map(option => ({...option, label: withoutTick(option.label)}));
	const review = onReviewStep(rows);
	// Every question ends on its free-text row, which shows what's typed in it
	// in place of its label.
	const text = review ? undefined : rows.at(-1);
	// A narrow pane wraps the placeholder onto the lines under it too.
	const typed = text ? typedText(text) : '';
	return {
		tabs: one
			? [
					[one, ...lines.slice(headerAt + 1, headerEnd)]
						.map(line => line.trim())
						.join(' '),
				]
			: bar!.tabs,
		question,
		options: rows.filter(option => option !== text),
		multiSelect: rows.some(option => option.checked !== undefined),
		cursor: rows.find(option => option.selected)?.number ?? null,
		textOption: text
			? {
					number: text.number,
					text: TYPE_SOMETHING.test(typed) ? '' : typed,
					open: lines[footerAt]!.includes('-- INSERT --') && text.selected,
				}
			: null,
		step: one ? 0 : review ? 'review' : bar!.shown,
	};
}

/**
 * What's typed in the free-text row, which wraps onto the lines under it
 * where another row has its description. A multi-select draws `Next` there.
 */
const typedText = (row: PromptOption) =>
	[row.label, row.description?.replace(/\s*(?:❯\s*)?\bNext$/, '')]
		.filter(Boolean)
		.join(' ');

function parseQuestion(
	lines: string[],
	raw: readonly string[],
): QuestionDialog | null {
	const ask = parseAskQuestion(lines, raw);
	if (ask) return ask;
	let footerAt = lastIndex(lines, line => QUESTION_FOOTER.test(line));
	if (footerAt === -1 && lines.some(line => TAB_BAR.test(line))) {
		footerAt = lines.length;
	}

	if (footerAt === -1) return parseAgyQuestion(lines);
	const firstOptionAt = lastIndex(lines.slice(0, footerAt), line =>
		/^\s*(❯\s*)?1\.\s/.test(line),
	);
	if (firstOptionAt === -1) return null;
	const above = (index: number) =>
		lastIndex(lines.slice(0, index), line => line.trim() !== '');
	// The question wraps onto as many lines as it needs, each drawn with a bar
	// down its left by recent Claude versions.
	const block = questionBlock(
		lines,
		firstOptionAt,
		line => line.trim() === '' || RULE.test(line) || TAB_BAR.test(line),
	);
	const questionAt = block?.at ?? 0;
	const question = (block?.lines ?? [])
		.map(line => withoutBar(line).trim())
		.join(' ');
	// The Submit step lists the answers between the tab bar and its question.
	const barAt = lastIndex(lines.slice(0, questionAt), line =>
		TAB_BAR.test(line),
	);
	const bar = lines[barAt === -1 ? above(questionAt) : barAt] ?? '';
	const tabs = bar
		.replace(/^\s*←|→\s*$/g, '')
		.split(/\s{2,}/)
		.map(tab => tab.trim().replace(/^[☐☒✔]\s*/, ''))
		.filter(tab => tab !== '' && tab !== 'Submit');
	const typing = lines[footerAt]?.includes('-- INSERT --') ?? false;
	const all = readOptions(lines, firstOptionAt, {joinWrapped: false});
	// Claude puts the free-text row right above "Chat about this", and shows
	// what's typed in it in place of its label, focused or not. The review
	// step has neither.
	const chat = all.find(option => option.label === 'Chat about this');
	const rows = withCheckboxes(all.filter(option => option !== chat));
	const text = chat
		? rows.find(option => option.number === chat.number - 1)
		: undefined;
	return {
		tabs,
		question,
		options: rows.filter(option => option !== text),
		multiSelect: rows.some(option => option.checked !== undefined),
		cursor: rows.find(option => option.selected)?.number ?? null,
		textOption: text
			? {
					number: text.number,
					text: TYPE_SOMETHING.test(text.label) ? '' : text.label,
					open: typing && text.selected,
				}
			: null,
		step: onReviewStep(rows) ? 'review' : null,
	};
}

const MONTHS = [
	'Jan',
	'Feb',
	'Mar',
	'Apr',
	'May',
	'Jun',
	'Jul',
	'Aug',
	'Sep',
	'Oct',
	'Nov',
	'Dec',
];

function hours24(hour: string, meridiem: string): number {
	return (Number(hour) % 12) + (meridiem.toUpperCase() === 'PM' ? 12 : 0);
}

const ISO_TIMESTAMP_SOURCE = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})`;
const ISO_TIMESTAMP = new RegExp(`^${ISO_TIMESTAMP_SOURCE}$`);
const INLINE_ISO_TIMESTAMP = new RegExp(
	String.raw`\b(${ISO_TIMESTAMP_SOURCE})\b`,
);
const TRY_AGAIN_AT = /try again at (.*?\d{1,2}:\d{2} ?[AP]M)/i;
const RELATIVE_DURATION =
	/^(?:refreshes?\s+in\s+)?(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/i;

/**
 * Codex shows a bare `4:28 AM`, or a date when the reset is days away; agy
 * quota output reports ISO timestamps and its Models & Quota panel reports
 * relative `Refreshes in Xd Yh Zm` countdowns.
 */
export function parseResetTime(text: string, now: Date): Date | null {
	const trimmed = text.trim();
	if (ISO_TIMESTAMP.test(trimmed)) {
		const parsed = new Date(trimmed);
		return Number.isNaN(parsed.getTime()) ? null : parsed;
	}

	const relative = RELATIVE_DURATION.exec(trimmed);
	if (relative && (relative[1] || relative[2] || relative[3] || relative[4])) {
		const days = Number(relative[1] ?? 0);
		const hours = Number(relative[2] ?? 0);
		const minutes = Number(relative[3] ?? 0);
		const seconds = Number(relative[4] ?? 0);
		const ms = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
		return ms > 0 ? new Date(now.getTime() + ms) : null;
	}

	const dated =
		/^([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) (\d{1,2}):(\d{2}) ([AP]M)$/i.exec(
			trimmed,
		);
	if (dated) {
		const month = MONTHS.indexOf(dated[1]!);
		if (month === -1) return null;
		return new Date(
			Number(dated[3]),
			month,
			Number(dated[2]),
			hours24(dated[4]!, dated[6]!),
			Number(dated[5]),
		);
	}

	const bare = /^(\d{1,2}):(\d{2}) ([AP]M)$/i.exec(trimmed);
	if (!bare) return null;
	const reset = new Date(now);
	reset.setHours(hours24(bare[1]!, bare[3]!), Number(bare[2]), 0, 0);
	if (now.getTime() - reset.getTime() > BARE_TIME_GRACE_MS) {
		reset.setDate(reset.getDate() + 1);
	}

	return reset;
}

function toUsageLimit(resetText: string, now: Date): UsageLimit {
	const resetAt = resetText ? parseResetTime(resetText, now) : null;
	return {
		resetText,
		resetAt,
		passed: resetAt !== null && now.getTime() >= resetAt.getTime(),
	};
}

/**
 * Parse tab-separated `agy -p /quota` output (`group\twindow\t0%\tISO`),
 * optionally filtered to the space's model family.
 * Returns null when matching buckets still have remaining quota or output is empty.
 */
function agyQuotaMatchesModel(group: string, model?: string): boolean {
	const normalized = model?.trim().toLowerCase() ?? '';
	if (!normalized) return true;
	if (/\bgemini\b/.test(normalized)) {
		return group.toLowerCase().includes('gemini');
	}

	if (/(?:^|[\s/._-])(?:claude|gpt|o\d+)/.test(normalized)) {
		return /\b(?:claude|gpt)\b/i.test(group);
	}

	return true;
}

/** Infer the active agy model name from the screen's bottom status bar. */
export function inferAgyModel(
	screen: string | readonly string[],
): string | undefined {
	const source = typeof screen === 'string' ? screen.split('\n') : screen;
	const tail = source
		.map(line => line.trim())
		.filter(Boolean)
		.slice(-2);
	for (const line of tail) {
		const match = /\b(Gemini\b[^·]*|Claude\b[^·]*|GPT\b[^·]*|o\d+[^·]*)/i.exec(
			line,
		);
		if (match) return match[1]!.trim();
	}

	return undefined;
}

export type AgyQuotaParseResult =
	| {kind: 'limited'; limit: UsageLimit}
	| {kind: 'available'}
	| {kind: 'unparsed'};

function latestUsageLimit(depleted: readonly UsageLimit[]): UsageLimit {
	let best = depleted[0]!;
	for (const row of depleted.slice(1)) {
		if (!row.resetAt) continue;
		if (!best.resetAt || row.resetAt.getTime() > best.resetAt.getTime()) {
			best = row;
		}
	}

	return best;
}

export function parseAgyQuota(
	output: string,
	now: Date,
	model?: string,
): AgyQuotaParseResult {
	let matchedRows = 0;
	const depleted: UsageLimit[] = [];
	for (const line of output.split('\n')) {
		const parts = line.split('\t');
		if (parts.length < 4) continue;
		if (!agyQuotaMatchesModel(parts[0]!, model)) continue;
		const percent = parts[2]!.trim();
		if (!/^\d+%$/.test(percent)) continue;
		matchedRows++;
		if (Number(percent.slice(0, -1)) > 0) continue;
		depleted.push(toUsageLimit(parts[3]!.trim(), now));
	}

	if (matchedRows === 0) return {kind: 'unparsed'};
	if (depleted.length === 0) return {kind: 'available'};
	// When both five-hour and weekly buckets are at 0%, wait for the latest reset.
	return {kind: 'limited', limit: latestUsageLimit(depleted)};
}

const AGY_LIMIT_NOTICE =
	/^(?:(?:[✕✖■⚠!]\s+|Error:\s+).*?(?:usage limit|quota (?:exceeded|exhausted|reached)|rate limit|ai credits balance is too low)|\s*your ai credits balance is too low to continue\b)/i;
const AGY_REFRESHES_IN = /\b(Refreshes in\s+(?:\d+\s*[dhms]\s*)+)/i;
const AGY_QUOTA_DEPLETED_LINE =
	/(?:\]\s*0(?:\.0+)?%(?=\s|$)|\bquota exhausted\b)/i;
const AGY_QUOTA_GROUP_LINE = /^\s*(GEMINI MODELS|CLAUDE AND GPT MODELS)\s*$/i;
const AGY_QUOTA_BUCKET_BOUNDARY =
	/(?:\bLimit Remaining\b|\]\s*\d+(?:\.\d+)?%)/i;
const TRANSCRIPT_BOLD_PROMPT = new RegExp(
	`^\\s*(?:${ESC}\\[0m)?${ESC}\\[1m(?:${ESC}\\[[0-9;]*m)*>`,
);

function parseAgyQuotaPanelLimit(
	lines: readonly string[],
	now: Date,
): {limit: UsageLimit | null; panelStart: number} {
	const footerAt = anchoredFooterAt(lines, line =>
		AGY_QUOTA_PANEL_FOOTER.test(line),
	);
	const limitEnd = footerAt === -1 ? lines.length : footerAt;
	const headerAt = lastIndex(lines.slice(0, limitEnd), line =>
		/^\s*└\s+Models & Quota\s*$/.test(line),
	);
	const panelStart =
		headerAt !== -1 ? headerAt : Math.max(0, limitEnd - AGY_OVERLAY_LOOKBACK);
	const panelLines = lines.slice(panelStart, limitEnd);
	const activeModel = inferAgyModel(lines);
	let currentGroup = '';
	const depleted: UsageLimit[] = [];

	for (let index = 0; index < panelLines.length; index++) {
		const line = panelLines[index]!;
		const groupMatch = AGY_QUOTA_GROUP_LINE.exec(line);
		if (groupMatch) {
			currentGroup = groupMatch[1]!;
			continue;
		}

		if (currentGroup && !agyQuotaMatchesModel(currentGroup, activeModel)) {
			continue;
		}

		if (!AGY_QUOTA_DEPLETED_LINE.test(line)) continue;
		let resetText = AGY_REFRESHES_IN.exec(line)?.[1]?.trim() ?? '';
		if (!resetText) {
			for (
				let next = index + 1;
				next < Math.min(panelLines.length, index + 4);
				next++
			) {
				const candidate = panelLines[next]!;
				if (
					AGY_QUOTA_GROUP_LINE.test(candidate) ||
					AGY_QUOTA_BUCKET_BOUNDARY.test(candidate)
				)
					break;
				const match = AGY_REFRESHES_IN.exec(candidate);
				if (match) {
					resetText = match[1]!.trim();
					break;
				}
			}
		}

		depleted.push(toUsageLimit(resetText, now));
	}

	return {
		limit: depleted.length > 0 ? latestUsageLimit(depleted) : null,
		panelStart,
	};
}

type ComposerGlyph = '›' | '❯' | '!' | '>' | '┃';

function looksLikeAgyScreen(
	raw: readonly string[],
	lines: readonly string[],
	input: {at: number; glyph: ComposerGlyph} | null,
	agyDialog: AgyDialogKind | null,
): boolean {
	// Another agent's composer rules out agy even if its tool output echoes text.
	if (input && input.glyph !== '>') return false;
	if (input?.glyph === '>' || agyDialog) return true;
	return (
		lines.some(
			line =>
				line.includes('Antigravity CLI') ||
				AGY_STATUS_FOOTER.test(line) ||
				AGY_QUESTION_FOOTER.test(line) ||
				AGY_WRITE_IN_FOOTER.test(line),
		) || raw.some(line => TRANSCRIPT_BOLD_PROMPT.test(line))
	);
}

function findBottomRule(lines: readonly string[], after: number): number {
	// A rule typed into the draft is indented; the box's own is not.
	return lines.findIndex(
		(line, index) =>
			index > after &&
			(COL0_RULE.test(line) || SCROLLED_BOTTOM_RULE.test(line)),
	);
}

function parseUsageLimit(
	raw: readonly string[],
	lines: readonly string[],
	now: Date,
	{
		input,
		agyDialog,
	}: {
		input: {at: number; glyph: ComposerGlyph} | null;
		agyDialog: AgyDialogKind | null;
	},
): UsageLimit | null {
	// Codex starts the notice at the left edge with its error mark; the same
	// words elsewhere, say in a file an agent prints, aren't a limit.
	const limitAt = lastIndex(
		lines,
		line => line.startsWith('■ ') && line.includes('hit your usage limit'),
	);
	if (limitAt !== -1) {
		// Once the agent works again, an old limit message scrolls up above it.
		if (lastIndex(lines, line => line.startsWith('• ')) > limitAt) return null;
		const joined = lines.slice(limitAt).join(' ').replace(/\s+/g, ' ');
		const resetText = TRY_AGAIN_AT.exec(joined)?.[1] ?? '';
		return toUsageLimit(resetText, now);
	}

	if (!looksLikeAgyScreen(raw, lines, input, agyDialog)) return null;
	const panel =
		agyDialog === 'quota_panel' ? parseAgyQuotaPanelLimit(lines, now) : null;
	if (panel?.limit) return panel.limit;
	const noticeEnd = panel ? panel.panelStart : lines.length;
	const agyAt = lastIndex(lines.slice(0, noticeEnd), line =>
		AGY_LIMIT_NOTICE.test(line),
	);
	if (agyAt === -1) return null;
	const composerTopRule = input?.glyph === '>' ? input.at - 1 : -1;
	const composerBottomRule =
		input?.glyph === '>' ? findBottomRule(lines, input.at) : -1;
	const stale = lines.slice(agyAt + 1, noticeEnd).some((line, offset) => {
		const index = agyAt + 1 + offset;
		// When quota_panel nulls `input`, `panelStart - 3` spans the 3-line composer box drawn directly above `└ Models & Quota`.
		const isPanelComposerRule =
			panel !== null && index >= panel.panelStart - 3 && RULE.test(line);
		return (
			line.startsWith('● ') ||
			line.startsWith('• ') ||
			TRANSCRIPT_BOLD_PROMPT.test(raw[index]!) ||
			(RULE.test(line) &&
				!isPanelComposerRule &&
				index !== composerTopRule &&
				index !== composerBottomRule)
		);
	});
	if (stale) return null;
	const joined = lines.slice(agyAt, noticeEnd).join(' ').replace(/\s+/g, ' ');
	const resetText =
		INLINE_ISO_TIMESTAMP.exec(joined)?.[1] ??
		AGY_REFRESHES_IN.exec(joined)?.[1]?.trim() ??
		TRY_AGAIN_AT.exec(joined)?.[1] ??
		'';
	return toUsageLimit(resetText, now);
}

// OpenCode 2 draws its input as a box with a `┃` gutter: a padding line,
// the input, a padding line, the agent and model, then a `╹▀▀▀` edge. A
// permission prompt or question takes the box's place.
const OPENCODE_EDGE = /^\s*╹▀/;
const OPENCODE_GUTTER = /^\s*┃/;
const OPENCODE_FOOTER = /^\s*┃\s+\S.* · \S/;
const OPENCODE_PADDING = /^\s*┃\s*$/;
const OPENCODE_SHELL_FOOTER = /^\s*┃\s+Shell\s*$/;
// What Codex (`•`, `■`) and Claude (`●`, on macOS `⏺`) start a transcript
// entry with. The input box is under every entry, so a `›` line above one
// echoes a message sent earlier, all that is left when a dialog hides the box.
const TRANSCRIPT_MARK = /^[•■●⏺] /;

// Codex's box beside its Command Center, whose hint names the key that moves
// to the sidebar only while the box has the keyboard.
const CODEX_SIDEBAR_HINT = /^\s*\S.* focus Command Center\s+│/;
// The rules over and under Codex's box, as wide as the box: up to the pane's
// edge, or to a side panel's.
const CODEX_RULE = /^─{8,}(?=│|\s*$)/;
// The mark before the draft. Some models' empty box has braille specks drifting
// over it, each in a colour of its own, so one may stand where a space would.
const CODEX_MARK = /^›(?:[ \u2801-\u28FF]|$)/;
const LEADING_SPECKS = /^[ \u2801-\u28FF]*/;
// The padding over the box where Codex shades it instead, beside a side panel.
const CODEX_PADDING = /^[ \u2801-\u28FF]{8,}(?=│)/;
// Codex's history search (ctrl+r) reads the keys on a line under the box.
const CODEX_HISTORY_SEARCH = /^\s*reverse-i-search:/;
// The keys a Codex dialog takes end with the one that leaves it. A narrow pane
// wraps them over several lines.
const CODEX_DIALOG_HINT = /\besc\s+(?:back|cancel|close|exit|quit|skip)$/;

/**
 * The first line of OpenCode's input, inside its box. The box ends on a footer:
 * the agent and model (`Build · GPT`) or, under a padding line, the model alone
 * in a narrow pane or `Shell`.
 */
function opencodeInput(lines: string[]): number {
	const edge = lastIndex(lines, line => OPENCODE_EDGE.test(line));
	if (edge < 2) return -1;
	const [padding, footer] = [lines[edge - 2]!, lines[edge - 1]!];
	const isBareFooter =
		OPENCODE_GUTTER.test(footer) &&
		!OPENCODE_PADDING.test(footer) &&
		OPENCODE_PADDING.test(padding);
	if (!OPENCODE_FOOTER.test(footer) && !isBareFooter) return -1;
	let top = edge - 1;
	while (top > 0 && OPENCODE_GUTTER.test(lines[top - 1]!)) top--;
	return top + 1 < edge - 2 ? top + 1 : -1;
}

type CodexBox = {
	/** The line `›` is on. */
	at: number;
	/** The line under the draft: the box's lower rule, or the end of the screen. */
	end: number;
	/** The column of the `│` between the Command Center and the box, if it's open. */
	divider: number | null;
	/** The box's columns, up to a side panel's `│`; null when it ends the line. */
	width: number | null;
};

type InputLine =
	| {at: number; glyph: Exclude<ComposerGlyph, '›' | '❯'>}
	/** `scrolled`: the first line on screen isn't the draft's first, and has no `❯`. */
	| {at: number; glyph: '❯'; scrolled: boolean}
	| ({glyph: '›'} & CodexBox);

/**
 * Codex's input box, when it has the keyboard. Its dialogs mark the row or
 * text field they are on with `›` too, but draw no rule over it, and Codex
 * dims the box while a side panel or the Command Center has the keyboard.
 */
function codexBox(lines: string[], raw: string[]): CodexBox | null {
	const hint = CODEX_SIDEBAR_HINT.exec(
		lines.findLast(line => line.trim() !== '') ?? '',
	);
	const divider = hint && Bun.stringWidth(hint[0]) - 1;
	const rows = lines.map(line => line.slice(codexBoxStart(line, divider)));
	const echoed = lastIndex(rows, row => TRANSCRIPT_MARK.test(row));
	const at = lastIndex(
		rows,
		(row, index) => index > echoed && CODEX_MARK.test(row),
	);
	if (at === -1) return null;
	const styleOf = (row: number, column = 0) =>
		styleAt(raw, row, codexBoxStart(lines[row] ?? '', divider) + column);
	const searchesHistory = (end: number) =>
		rows.slice(end).some(row => CODEX_HISTORY_SEARCH.test(row));
	const {bold, dim, inverse, fg, bg} = styleOf(at);
	if (dim) return null;
	const above = rows[at - 1] ?? '';
	const rule = CODEX_RULE.exec(above)?.[0];
	if (!rule) {
		// Codex shades the box where the terminal reports its colours, and 0.170 and
		// earlier draw no rules at all. The box's `›` has the colour of its text,
		// which the padding over it is set in too; a dialog's has an accent colour.
		// A shaded box is bold only while it has the keyboard.
		const padding = styleOf(at - 1, Math.max(above.indexOf(' '), 0));
		if (inverse || fg !== padding.fg) return null;
		if (fg !== null && !bold) return null;
		if (CODEX_DIALOG_HINT.test(rows.join('\n').trimEnd())) return null;
		const under = rows.findIndex(
			(row, index) =>
				index > at && (fg === null ? !row.trim() : styleOf(index).bg !== bg),
		);
		const end = under === -1 ? rows.length : under;
		if (searchesHistory(end)) return null;
		const width = CODEX_PADDING.exec(above)?.[0].length ?? null;
		return {at, end, divider, width};
	}

	const bottom = rows.findIndex(
		(row, index) => index > at && CODEX_RULE.test(row),
	);
	const end = bottom === -1 ? rows.length : bottom;
	if (searchesHistory(end)) return null;
	const width = above.startsWith('│', rule.length) ? rule.length : null;
	return {at, end, divider, width};
}

/**
 * Where a line of Codex's box starts: past the Command Center, if it's open.
 * A thread's title there may hold a `│`, or an emoji the terminal draws wider
 * or narrower than Bun counts it, so the divider is the `│` nearest its column.
 */
function codexBoxStart(line: string, divider: number | null): number {
	if (divider === null) return 0;
	const offBy = (at: number) =>
		Math.abs(Bun.stringWidth(line.slice(0, at)) - divider);
	const [nearest] = [...line.matchAll(/│/g)]
		.map(match => match.index)
		.toSorted((a, b) => offBy(a) - offBy(b));
	return nearest === undefined ? 0 : nearest + 2;
}

/** The first line of Claude's input box on screen, -1 without one. */
function claudeInputAt(lines: readonly string[]): number {
	return lastIndex(lines, (line, index) => {
		const above = lines[index - 1] ?? '';
		// A scrolled draft's first line, and the `❯` before it, is off the screen.
		if (SCROLLED_INPUT_RULE.test(above)) return true;
		return (
			/^[❯!]/.test(line) &&
			(INPUT_RULE.test(above) ||
				HISTORY_INPUT_RULE.test(above) ||
				NAMED_INPUT_RULE.test(above.trimEnd()))
		);
	});
}

/**
 * The input line: Codex's `›`, Claude's `❯` (`!` in shell mode) between two
 * rules, agy's `>` between two rules, or OpenCode's boxed input.
 */
function composerLine(lines: string[], raw: string[]): InputLine | null {
	const box = codexBox(lines, raw);
	const codex = box?.at ?? -1;
	const claude = claudeInputAt(lines);
	const agy = lastIndex(
		lines,
		(line, index) =>
			/^>(?: |$)/.test(line) &&
			RULE.test(lines[index - 1] ?? '') &&
			// Agy echoes submitted prompts in the transcript with bold `> prompt`.
			!TRANSCRIPT_BOLD_PROMPT.test(raw[index] ?? '') &&
			lines.slice(index + 1).some(next => RULE.test(next)),
	);
	// Agy overlays drawn under its composer (such as /artifact rows) use `› `
	// selection markers; ignore Codex's `›` branch on an agy screen.
	const effectiveCodex =
		agy !== -1 &&
		codex > agy &&
		lines
			.slice(agy + 1)
			.some(
				line => AGY_STATUS_FOOTER.test(line) || /^\s*Keyboard:\s+/.test(line),
			)
			? -1
			: codex;
	const opencode = opencodeInput(lines);
	const best = Math.max(effectiveCodex, claude, agy, opencode);
	if (best === -1) return null;
	if (opencode === best) return {at: opencode, glyph: '┃'};
	if (box && effectiveCodex === best) return {glyph: '›', ...box};
	if (claude === best) {
		const scrolled = SCROLLED_INPUT_RULE.test(lines[claude - 1]!);
		return !scrolled && lines[claude]!.startsWith('!')
			? {at: claude, glyph: '!'}
			: {at: claude, glyph: '❯', scrolled};
	}

	return {at: agy, glyph: '>'};
}

const RESET_SGR_PREFIX = new RegExp(`^(?:${ESC}\\[(?:0|39)m)+`);
const LEADING_SGR = new RegExp(`^${ESC}\\[([\\d;]*)m`);
// Tinted dark terminal themes render muted grey placeholders with slight warm
// or cool RGB channel bias, while < 40 and > 215 are near-black or active text.
const MAX_GREY_CHANNEL_SPREAD = 24;
const MIN_TRUECOLOR_GREY = 40;
const MAX_TRUECOLOR_GREY = 215;

function isGreyRgb(r: number, g: number, b: number): boolean {
	const min = Math.min(r, g, b);
	const max = Math.max(r, g, b);
	return (
		min >= MIN_TRUECOLOR_GREY &&
		max <= MAX_TRUECOLOR_GREY &&
		max - min <= MAX_GREY_CHANNEL_SPREAD
	);
}

type SgrState = {
	bold: boolean;
	dim: boolean;
	greyFg: boolean;
	inverse: boolean;
	/** The SGR parameters of the text's own colour, null for the terminal's default. */
	fg: string | null;
	/** Those of the colour behind the text. */
	bg: string | null;
};

const PLAIN: SgrState = {
	bold: false,
	dim: false,
	greyFg: false,
	inverse: false,
	fg: null,
	bg: null,
};

/**
 * The style after one SGR sequence, handling combined parameters
 * (`ESC[0;2m`, `ESC[2;7m`, `ESC[7;38;5;246m`) emitted by Rex's `vt` formatter
 * as well as separate SGR sequences emitted by `tmux capture-pane -e`.
 */
function applySgr(state: SgrState, rawParams: string): SgrState {
	let {bold, dim, greyFg, inverse, fg, bg} = state;
	const params =
		rawParams === '' ? [0] : rawParams.split(';').map(p => Number(p || '0'));
	for (let i = 0; i < params.length; i++) {
		const code = params[i]!;
		switch (code) {
			case 0: {
				({bold, dim, greyFg, inverse, fg, bg} = PLAIN);
				break;
			}

			case 1: {
				bold = true;
				break;
			}

			case 2: {
				dim = true;
				break;
			}

			case 7: {
				inverse = true;
				break;
			}

			case 22: {
				bold = false;
				dim = false;
				break;
			}

			case 27: {
				inverse = false;
				break;
			}

			case 90: {
				greyFg = true;
				fg = '90';
				break;
			}

			case 38: {
				fg = extendedColor(params, i);
				if (params[i + 1] === 5 && i + 2 < params.length) {
					const color = params[i + 2]!;
					greyFg = color === 8 || (color >= 238 && color <= 251);
					i += 2;
				} else if (params[i + 1] === 2 && i + 4 < params.length) {
					greyFg = isGreyRgb(params[i + 2]!, params[i + 3]!, params[i + 4]!);
					i += 4;
				}

				break;
			}

			case 48: {
				bg = extendedColor(params, i);
				if (params[i + 1] === 5 && i + 2 < params.length) {
					i += 2;
				} else if (params[i + 1] === 2 && i + 4 < params.length) {
					i += 4;
				}

				break;
			}

			default: {
				if (
					code === 39 ||
					(code >= 30 && code <= 37) ||
					(code >= 91 && code <= 97)
				) {
					greyFg = false;
					fg = code === 39 ? null : String(code);
				}

				if (
					code === 49 ||
					(code >= 40 && code <= 47) ||
					(code >= 100 && code <= 107)
				) {
					bg = code === 49 ? null : String(code);
				}

				break;
			}
		}
	}

	return {bold, dim, greyFg, inverse, fg, bg};
}

/** The 256-colour (`38;5;N`) or truecolor (`38;2;R;G;B`) parameters at `at`. */
function extendedColor(params: readonly number[], at: number): string {
	return params.slice(at, at + (params[at + 1] === 5 ? 3 : 5)).join(';');
}

/** The style the SGR sequences at the start of a cell set. */
function leadingSgrState(text: string): SgrState {
	let state = PLAIN;
	let rest = text;
	while (rest.length > 0) {
		const match = LEADING_SGR.exec(rest);
		if (!match) break;
		rest = rest.slice(match[0].length);
		state = applySgr(state, match[1] ?? '');
	}

	return state;
}

function isPlaceholderStyle(text: string, glyph: ComposerGlyph): boolean {
	const {dim, greyFg, inverse} = leadingSgrState(text);
	if (dim) return true;
	if (glyph === '>') return greyFg;
	// Claude draws its cursor, inverse, on the placeholder's first letter.
	if (!inverse) return false;
	const [, ...rest] = text.replace(LEADING_STYLE_OR_SPACE, '');
	return leadingSgrState(rest.join('')).dim;
}

function isGreyForeground(text: string): boolean {
	return leadingSgrState(text).greyFg;
}

function parseComposer(
	raw: string[],
	lines: string[],
	input: InputLine,
): string {
	if (input.glyph === '›') return parseCodexComposer(raw, lines, input);
	const {at, glyph} = input;
	if (glyph === '┃') return parseOpencodeComposer(raw, lines, at);
	// Claude draws its placeholder dim (SGR 2); agy draws it grey (SGR 90 in
	// 16-color themes, or 256-color/truecolor grey such as 38;5;246).
	const afterGlyph = (line: string) =>
		glyph === '❯' && input.scrolled
			? line
			: line.slice(line.indexOf(glyph) + 1);
	const afterPrompt = afterGlyph(raw[at]!)
		.replace(RESET_SGR_PREFIX, '')
		.replace(/^[ \u00A0]/, '')
		.replace(RESET_SGR_PREFIX, '');
	if (isPlaceholderStyle(afterPrompt, glyph)) return '';
	const draft = [afterGlyph(lines[at]!)];
	// A long Claude or agy draft wraps onto more lines inside the box.
	const bottomRule = findBottomRule(lines, at);
	draft.push(
		...lines.slice(at + 1, bottomRule === -1 ? undefined : bottomRule),
	);

	const text = draft
		.map(text => text.trim())
		.filter(Boolean)
		.join('\n');
	const isScrolled =
		(glyph === '❯' && input.scrolled) ||
		SCROLLED_BOTTOM_RULE.test(lines[bottomRule] ?? '');
	if (!text && isScrolled) return BLANK_DRAFT;
	return glyph === '!' && text ? `!${text}` : text;
}

const LEADING_STYLE_OR_SPACE = new RegExp(`^(?:${ESC}\\[[\\d;]*m|[ \u00A0])*`);
const SGR = new RegExp(`${ESC}\\[[\\d;]*m`, 'g');
const SGR_PART = new RegExp(`(${ESC}\\[[\\d;]*m)`);

type StyledRun = {row: number; at: number; text: string; style: SgrState};

/**
 * The text of `rows`, read in turn, in runs of one style, each with its row and
 * its offset in the row without escapes. tmux carries a style across line ends.
 */
function* styledRuns(rows: readonly string[]): Generator<StyledRun> {
	let style = PLAIN;
	for (const [row, raw] of rows.entries()) {
		let at = 0;
		for (const part of raw.split(SGR_PART)) {
			const sgr = LEADING_SGR.exec(part);
			if (sgr?.[0] === part) {
				style = applySgr(style, sgr[1] ?? '');
				continue;
			}

			const text = stripVTControlCharacters(part);
			yield {row, at, text, style};
			at += text.length;
		}
	}
}

/** Where text in `rows` is first drawn inverse. */
function firstInverse(
	rows: readonly string[],
): {row: number; at: number} | null {
	for (const {row, at, text, style} of styledRuns(rows)) {
		const lead = text.length - text.trimStart().length;
		if (style.inverse && lead < text.length) return {row, at: at + lead};
	}

	return null;
}

/** The style of the character at an offset in a row without escapes. */
function styleAt(rows: readonly string[], row: number, at: number): SgrState {
	for (const run of styledRuns(rows.slice(0, row + 1))) {
		if (run.row === row && at >= run.at && at < run.at + run.text.length)
			return run.style;
	}

	return PLAIN;
}

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

/** The start of a line, up to a width in columns. */
function firstColumns(line: string, width: number): string {
	let columns = 0;
	for (const {segment, index} of graphemes.segment(line)) {
		if (columns >= width) return line.slice(0, index);
		columns += Bun.stringWidth(segment);
	}

	return line;
}

/** The draft in Codex's box, without the arrows it draws where it scrolls. */
function parseCodexComposer(
	raw: string[],
	lines: string[],
	{at, end, divider, width}: CodexBox,
): string {
	const draft: string[] = [];
	let scrolled = false;
	for (let row = at; row < end; row++) {
		const line = lines[row]!;
		const start = codexBoxStart(line, divider);
		const boxed = line.slice(start);
		// The box's first column holds the `›`.
		const text = (width === null ? boxed : firstColumns(boxed, width))
			.slice(1)
			.trimEnd();
		const isArrow =
			((row === at && text.endsWith('↑')) ||
				(row === end - 1 && text.endsWith('↓'))) &&
			styleAt(raw, row, start + text.length).dim;
		scrolled ||= isArrow;
		const typed = isArrow ? text.slice(0, -1).trimEnd() : text;
		const lead = LEADING_SPECKS.exec(typed)![0].length;
		if (row === at && typed && styleAt(raw, row, start + 1 + lead).dim)
			return '';
		draft.push(typed.trim());
	}

	return draft.filter(Boolean).join('\n') || (scrolled ? BLANK_DRAFT : '');
}

/** OpenCode's input: the box's lines between its padding, its placeholder grey. */
function parseOpencodeComposer(
	raw: string[],
	lines: string[],
	at: number,
): string {
	const line = raw[at]!;
	const lead = LEADING_STYLE_OR_SPACE.exec(
		line.slice(line.indexOf('┃') + 1),
	)![0];
	const lastStyle = lead.match(SGR)?.findLast(style => !style.includes('48;'));
	if (lastStyle && isGreyForeground(lastStyle)) return '';
	const footer =
		lines.findIndex((next, index) => index > at && OPENCODE_EDGE.test(next)) -
		1;
	const rows = lines
		.slice(at, footer - 1)
		.map(next => next.slice(next.indexOf('┃') + 1).trim());
	// An empty box is one row high; one scrolled to blank rows is as high as
	// its draft makes it.
	return (
		rows.filter(Boolean).join('\n') || (rows.length > 1 ? BLANK_DRAFT : '')
	);
}

function parseCodexDialog(raw: string[], lines: string[]): CodexDialog | null {
	const footer = lastIndex(lines, line => CODEX_DIALOG_FOOTER.test(line));
	if (footer === -1) return null;
	const body = lines.slice(0, footer);
	const firstOption = body.findIndex(line => /^\s*(?:› )?1\. /.test(line));
	const firstHighlight = body.findIndex(line => line.startsWith('›'));
	const top =
		firstOption === -1
			? firstHighlight === -1
				? footer
				: firstHighlight
			: firstOption;
	const above = lines
		.slice(0, top)
		.map(line => line.trim())
		.filter(Boolean);
	const boldAt = lastIndex(raw.slice(0, top), line => BOLD_LINE.test(line));
	const title =
		boldAt === -1 ? (above.at(-1) ?? '') : BOLD_LINE.exec(raw[boldAt]!)![1]!;
	const options = body
		.slice(top)
		.map(line => CODEX_OPTION.exec(line))
		.filter(match => match !== null);
	const selected = options.find(match => match[1]);
	return {
		kind: above.some(line => line === 'Approaching rate limits')
			? 'model_switch'
			: 'other',
		title,
		options: options.length,
		selected: selected ? Number(selected[2]) : null,
	};
}

// Bounded lookbacks above the agy composer's top rule keep live strips and
// banners distinct from older scrollback without missing wrapped lines.
const AGY_SPINNER_LOOKBACK = 3; // spinner + optional tip line
const AGY_BANNER_LOOKBACK = 5; // announcement box or artifact review strip
const AGY_SUBAGENT_BANNER_LOOKBACK = 9; // multi-line subagent approval banner

function linesAbove(
	lines: readonly string[],
	topRule: number,
	count: number,
): readonly string[] {
	const end = Math.max(0, topRule);
	return lines.slice(Math.max(0, end - count), end);
}

function parseAgyComposer(
	lines: readonly string[],
	input: {at: number; glyph: ComposerGlyph} | null,
): AgyComposerState | null {
	if (input?.glyph !== '>') return null;
	const topRule = input.at - 1;
	const bottomRule = findBottomRule(lines, input.at);
	const footerLines = bottomRule === -1 ? [] : lines.slice(bottomRule + 1);
	const bannerZone = linesAbove(lines, topRule, AGY_BANNER_LOOKBACK);
	const inlineApproval = linesAbove(
		lines,
		topRule,
		AGY_SUBAGENT_BANNER_LOOKBACK,
	).some(line => AGY_INLINE_APPROVAL_BANNER.test(line));
	const completionMenu = footerLines.some(line =>
		AGY_COMPLETION_FOOTER.test(line),
	);
	return {
		vimInsert: footerLines.some(line => AGY_VIM_INSERT.test(line)),
		announcementBanner: bannerZone.some(line =>
			AGY_ANNOUNCEMENT_DISMISS.test(line),
		),
		working:
			(!completionMenu &&
				footerLines.some(line => AGY_ESC_TO_CANCEL.test(line))) ||
			linesAbove(lines, topRule, AGY_SPINNER_LOOKBACK).some(line =>
				AGY_BRAILLE_SPINNER.test(line),
			),
		artifactReview:
			bannerZone.some(line => AGY_ARTIFACT_REVIEW_BANNER.test(line)) &&
			!inlineApproval,
		...(inlineApproval ? {inlineApproval: true as const} : {}),
		...(completionMenu ? {completionMenu: true as const} : {}),
	};
}

/** `styled`: the capture kept its escape sequences, as `capture-pane -e` does. */
export function parseAgentScreen(
	capture: string,
	now: Date,
	{styled}: {styled: boolean},
): AgentScreen {
	const raw = capture.replace(/\n+$/, '').split('\n');
	const lines = raw.map(line => stripVTControlCharacters(line));
	const codexDialog = parseCodexDialog(raw, lines);
	const agyDialog = codexDialog ? null : parseAgyDialogKind(lines);
	const question = parseQuestion(lines, raw);
	// A Claude question can ask `Do you want to …?` itself; under its tabs it
	// is the chef's to answer, not a tool's permission.
	const permission =
		codexDialog || agyDialog || question?.tabs.length
			? null
			: parsePermission(lines, raw);
	// A dialog takes the keyboard and hides Claude's input box, and its own
	// rows can look like one: a highlighted `❯ 4. Chat about this` under a rule,
	// a `›` message echo left in the transcript, or Codex's highlighted `›`
	// option.
	const input =
		codexDialog || agyDialog || permission || question
			? null
			: composerLine(lines, raw);
	const composer: Composer = input
		? styled
			? parseComposer(raw, lines, input)
			: UNKNOWN_COMPOSER
		: null;
	// Claude Code shows a suggested next prompt as the placeholder. In plain
	// text it reads as typed, so a supervisor would take it for a draft.
	if (input && composer === '') {
		const line = lines[input.at]!;
		lines[input.at] = line.slice(0, line.indexOf(input.glyph) + 1);
	}

	return {
		spinner: lines.some(
			line => CLAUDE_SPINNER.test(line) || CODEX_SPINNER.test(line),
		),
		permission,
		question,
		usageLimit: parseUsageLimit(raw, lines, now, {input, agyDialog}),
		composer,
		shellMode:
			input?.glyph === '!' ||
			(input?.glyph === '┃' &&
				OPENCODE_SHELL_FOOTER.test(
					lines[lastIndex(lines, line => OPENCODE_EDGE.test(line)) - 1]!,
				)),
		agyComposer: parseAgyComposer(lines, input),
		codexDialog,
		agyDialog,
		lines,
	};
}
