// The prompt a space's agent is blocked on, whoever read it: the agent's own
// record of it (a hook, its transcript, its server) or, failing that, its
// screen. The screen still decides whether a prompt is up and where its
// options are; this is what the prompt asks.

import path from 'node:path';
import type {PromptLookup, ShownPrompt} from './agent-prompts.ts';
import {
	AGY_HIDDEN_LINES,
	CODEX_HIDDEN_LINES,
	FILE_QUESTION,
	onReviewStep,
	type PermissionPrompt,
	type QuestionDialog,
} from './agent-screen.ts';
import {couldRun} from './shell-parser.ts';

export type StructuredFrom =
	| 'claude-hook'
	| 'claude-transcript'
	| 'agy-hook'
	| 'agy-transcript'
	| 'codex-daemon'
	| 'opencode-api';

export type PromptSource =
	/** `id` names this one prompt to its agent: a tool call, a request. */
	| {kind: 'structured'; from: StructuredFrom; id: string}
	| {kind: 'screen'; because: string};

export type AskedQuestion = {
	header: string;
	question: string;
	options: Array<{label: string; description?: string}>;
	multiSelect: boolean;
	/** Whether it also takes a typed answer. */
	other: boolean;
};

export type ApprovalAction =
	| {
			kind: 'command';
			command: string;
			cwd: string | null;
			/**
			 * The command read with its line breaks as wraps, where the screen
			 * can't tell one from the other.
			 */
			joined: string | null;
	  }
	| {kind: 'files'; files: string[]; reading: boolean}
	| {kind: 'call'; input: string}
	| {kind: 'unreadable'; reason: string};

export type PendingPrompt =
	| {
			kind: 'approval';
			source: PromptSource;
			tool: string;
			subagent: string | null;
			description: string;
			action: ApprovalAction;
	  }
	| {kind: 'question'; source: PromptSource; questions: AskedQuestion[]}
	| {kind: 'plan_approval'; source: PromptSource; planPath: string | null};

/** No whitespace: a pane's width moves wraps, and text across fields. */
export const unwrapped = (text: string) => text.replaceAll(/\s+/g, '');

export const flat = (text: string) => text.replaceAll(/\s+/g, ' ').trim();

const FILE_HEADER =
	/^(?:Edit|Create|Write|Overwrite|Read) file$|^Edit notebook$|^File access$/;

/** What the screen shows a permission prompt asks to do. */
export function screenAction(permission: PermissionPrompt): ApprovalAction {
	const isAgy = permission.source === 'agy';
	if (permission.cutOff)
		return {
			kind: 'unreadable',
			// agy and Codex leave lines out; Claude's prompt scrolls off the top.
			reason: permission.source
				? `part of the ${permission.files ? 'file list' : 'command'} is hidden on screen, so the call can't be read`
				: "the top of the prompt is off the screen, so the call can't be read",
		};
	if (permission.unclear)
		return {
			kind: 'unreadable',
			reason: "the command's own lines look like the prompt's options",
		};
	if (permission.files) {
		if (permission.files.length === 0)
			return {
				kind: 'unreadable',
				reason: "the files this edit writes can't be read",
			};
		// The break may stand for a space or for nothing.
		if (permission.files.some(file => file.includes('\n')))
			return {
				kind: 'unreadable',
				reason:
					"a file's path wraps in this pane, so it can't be read for certain",
			};
		return {kind: 'files', files: permission.files, reading: false};
	}

	if (permission.filePath)
		return {
			kind: 'files',
			files: [permission.filePath],
			reading: permission.tool === 'Read file',
		};
	// A tall file prompt's header is off the screen, its question on it.
	if (
		FILE_HEADER.test(permission.tool) ||
		(!permission.tool && FILE_QUESTION.test(permission.question))
	)
		return {
			kind: 'unreadable',
			reason: "the file this prompt is for isn't known",
		};
	if (permission.tool === 'Bash command') {
		// Codex and agy wrap a long command onto more lines with no mark. A
		// heredoc's end must stay on a line of its own, so it is never joined.
		const mayWrap =
			(permission.choose === 'shortcut' || isAgy) &&
			permission.command.includes('\n') &&
			!permission.command.includes('<<');
		return {
			kind: 'command',
			command: permission.command,
			cwd: null,
			joined: mayWrap ? permission.command.replaceAll('\n', ' ') : null,
		};
	}

	return {kind: 'call', input: permission.command};
}

// More breaks than this that may be wraps make too many readings to check.
const MAX_UNCERTAIN_BREAKS = 6;
/** At most what the margins around a command take from the pane's width. */
const MARGINS = 8;

/**
 * Every command the lines on screen may be, as far as a shell would run it. An
 * agent wraps a line where the next word, or the next piece of one, didn't
 * fit, with nothing to show it. So a break is one the command has unless the
 * word after it could have run past the room for a line, which is no less than
 * its longest line takes; then it may also stand for a space, or for nothing.
 * Null when there are too many to check.
 */
export function screenReadings(permission: PermissionPrompt): string[] | null {
	const lines = permission.command.split('\n');
	const drawn = permission.drawn ?? lines;
	const ends = drawn.map(line => Bun.stringWidth(line));
	const indents = drawn.map(line => /^\s*/.exec(line)![0].length);
	const margin = Math.min(...indents.slice(1));
	const least = (permission.width ?? 0) - MARGINS;
	const room = Math.max(...ends, least);
	// Claude breaks a word only when it is too long for a line of its own.
	const breaksWords = permission.source === 'agy' || least <= 0 ? 0 : least;
	let readings = [lines[0]!];
	let uncertain = 0;
	for (const [index, line] of lines.slice(1).entries()) {
		const [lead = '', word = ''] = /^(\s*)(\S*)/.exec(line)!.slice(1);
		const next = Bun.stringWidth(lead + word);
		// A wide character that doesn't fit leaves a column empty.
		const mayWrap = line !== '' && ends[index]! + 1 + next >= room;
		if (mayWrap && ++uncertain > MAX_UNCERTAIN_BREAKS) return null;
		const tail = /\S*$/.exec(lines[index]!)![0];
		const gaps = mayWrap ? ['\n', ' '] : ['\n'];
		// The rest of a broken word starts where the lines do.
		const mayBreak =
			indents[index + 1] === margin &&
			Bun.stringWidth(tail + word) >= breaksWords;
		if (mayWrap && mayBreak) gaps.push('');
		readings = readings.flatMap(reading =>
			gaps.map(gap => reading + gap + (gap === '' ? line.trimStart() : line)),
		);
	}

	const run = readings.flatMap(reading => runnable(reading) ?? []);
	return run.length > 0 ? run : readings;
}

/** What a shell runs of a command: bash runs the lines before a syntax error. */
function runnable(command: string): string | null {
	const lines = command.split('\n');
	for (let end = lines.length; end > 0; end--) {
		const part = lines.slice(0, end).join('\n');
		if (couldRun(part)) return part;
	}

	return null;
}

function screenQuestions(question: QuestionDialog): AskedQuestion[] {
	if (onReviewStep(question.options)) return [];
	return [
		{
			header:
				question.tabs.length === 1
					? question.tabs[0]!
					: typeof question.step === 'number'
						? question.tabs[question.step]!
						: '',
			question: question.question,
			options: question.options
				.filter(option => option.number !== question.textOption?.number)
				.map(option =>
					option.description === undefined
						? {label: option.label}
						: {label: option.label, description: option.description},
				),
			multiSelect: question.multiSelect,
			other: question.textOption !== null,
		},
	];
}

/** The prompt as the screen reads it, with why nothing better was had. */
export function promptFromScreen(
	shown: ShownPrompt,
	because: string,
): PendingPrompt | null {
	const source: PromptSource = {kind: 'screen', because};
	const {permission, question} = shown;
	if (question)
		return {kind: 'question', source, questions: screenQuestions(question)};
	if (!permission) return null;
	if (permission.kind === 'plan_approval')
		return {
			kind: 'plan_approval',
			source,
			planPath: permission.planPath ?? null,
		};
	return {
		kind: 'approval',
		source,
		tool: permission.tool,
		subagent: permission.subagent,
		description: permission.description,
		action: screenAction(permission),
	};
}

const escaped = (text: string) =>
	text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

function showsFile(permission: PermissionPrompt, file: string): boolean {
	const listed =
		permission.files ?? (permission.filePath ? [permission.filePath] : null);
	if (listed) return listed.includes(file);
	// A long path wraps onto the next line of the prompt.
	const shown = [
		permission.description,
		permission.question,
		permission.command,
	].map(text => text.replaceAll(/\n\s*/g, ''));
	const named = new RegExp(
		`(?:^|[\\s(])((?:[^\\s()'"]*/)?${escaped(path.posix.basename(file))})(?=$|[\\s:,)'"?]|\\.(?:$|\\s))`,
		'g',
	);
	return shown.some(text =>
		[...text.matchAll(named)].some(([, named]) => namesFile(named!, file)),
	);
}

/** Whether a path as a prompt prints it, whole or from the cwd, is `file`. */
function namesFile(named: string, file: string): boolean {
	if (named.startsWith('/')) return named === file;
	if (named.startsWith('~/')) return file.endsWith(named.slice(1));
	return !named.includes('/') || file.endsWith(`/${named}`);
}

/** A tool's name and its MCP server's, as the agent's record names them. */
function toolNames(tool: string): string[] {
	const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
	if (mcp) return [mcp[1]!, mcp[2]!];
	const split = /^([^./]+)[./](.+)$/.exec(tool);
	return split ? [split[1]!, split[2]!] : [tool];
}

// A record names a tool's server as Claude does, its other characters
// replaced with `_`.
const asNamed = (word: string) => word.replaceAll(/[^\w-]/g, '_');

function showsTool(permission: PermissionPrompt, tool: string): boolean {
	const words = new Set(
		[
			permission.tool,
			permission.description,
			permission.command,
			permission.question,
		]
			.flatMap(text => text.split(/[\s/()"'`,]+/))
			.map(word => asNamed(word)),
	);
	return toolNames(tool).every(name => words.has(name));
}

function showsCommand(permission: PermissionPrompt, command: string): boolean {
	const whole = unwrapped(command);
	if (!permission.cutOff) return unwrapped(permission.command) === whole;
	const mark =
		permission.source === 'codex' ? CODEX_HIDDEN_LINES : AGY_HIDDEN_LINES;
	const lines = permission.command
		.split('\n')
		.filter(line => !mark.test(line))
		.map(line => unwrapped(line))
		.filter(line => line !== '');
	return lines.length > 0 && lines.every(line => whole.includes(line));
}

function showsApproval(
	permission: PermissionPrompt,
	{tool, action}: Extract<PendingPrompt, {kind: 'approval'}>,
): boolean {
	switch (action.kind) {
		case 'command': {
			return showsCommand(permission, action.command);
		}

		case 'files': {
			// A command can name a file too.
			return (
				screenAction(permission).kind !== 'command' &&
				action.files.some(file => showsFile(permission, file))
			);
		}

		case 'call': {
			return (
				!permission.cutOff &&
				screenAction(permission).kind === 'call' &&
				showsTool(permission, tool)
			);
		}

		case 'unreadable': {
			return false;
		}
	}
}

/** Claude cuts a title too long for the pane short with `…`. */
const showsHeader = (tab: string, header: string) =>
	tab === header ||
	(tab.endsWith('…') && header.startsWith(tab.slice(0, -1).trimEnd()));

function showsQuestions(
	question: QuestionDialog,
	questions: readonly AskedQuestion[],
): boolean {
	if (question.tabs.length > 0) {
		const headers = questions.map(asked => flat(asked.header));
		const tabs = question.tabs.map(tab => flat(tab));
		if (
			tabs.length !== headers.length ||
			!tabs.every((tab, index) => showsHeader(tab, headers[index]!))
		)
			return false;
		if (onReviewStep(question.options)) return true;
	}

	const page = unwrapped(question.question);
	return questions.some(asked => unwrapped(asked.question) === page);
}

/**
 * Whether a prompt the agent recorded is the one on screen. Nothing on screen
 * contradicts any.
 */
export function fitsScreen(prompt: PendingPrompt, shown: ShownPrompt): boolean {
	const {permission, question} = shown;
	if (!permission && !question) return true;
	switch (prompt.kind) {
		case 'plan_approval': {
			return permission?.kind === 'plan_approval';
		}

		case 'question': {
			return question !== null && showsQuestions(question, prompt.questions);
		}

		case 'approval': {
			return (
				permission !== null &&
				permission.kind !== 'plan_approval' &&
				showsApproval(permission, prompt)
			);
		}
	}
}

/** The agent's own record a prompt was read from, as a person names it. */
export const sourceName = (from: StructuredFrom) =>
	({
		'claude-hook': "Claude's hook",
		'claude-transcript': "Claude's transcript",
		'agy-hook': "agy's hook",
		'agy-transcript': "agy's transcript",
		'codex-daemon': 'the Codex daemon',
		'opencode-api': "OpenCode's server",
	})[from];

/**
 * The prompt a space is blocked on: the agent's record of it when that is the
 * one on screen, else the screen's reading with the reason why.
 */
export function mergePrompt(
	shown: ShownPrompt,
	lookup: PromptLookup,
): PendingPrompt | null {
	switch (lookup.kind) {
		case 'prompt': {
			const {prompt} = lookup;
			// Only the screen says which subagent asked.
			if (fitsScreen(prompt, shown))
				return prompt.kind === 'approval' && shown.permission
					? {...prompt, subagent: shown.permission.subagent}
					: prompt;
			return promptFromScreen(
				shown,
				prompt.source.kind === 'structured'
					? `the prompt ${sourceName(prompt.source.from)} has pending isn't the one on screen`
					: prompt.source.because,
			);
		}

		case 'none': {
			return promptFromScreen(shown, 'its agent has no prompt on record');
		}

		case 'unmatched':
		case 'unavailable': {
			return promptFromScreen(shown, lookup.reason);
		}
	}
}

/** Whether the prompt is answered through its agent's server rather than keys. */
export function answersByApi(prompt: PendingPrompt): boolean {
	return (
		prompt.source.kind === 'structured' &&
		(prompt.source.from === 'codex-daemon' ||
			prompt.source.from === 'opencode-api')
	);
}

/** What tells one pending call from another, whatever its id. */
function asks(prompt: PendingPrompt): string {
	switch (prompt.kind) {
		case 'approval': {
			return JSON.stringify([prompt.kind, prompt.tool, prompt.action]);
		}

		case 'question': {
			return JSON.stringify([prompt.kind, prompt.questions]);
		}

		case 'plan_approval': {
			return JSON.stringify([prompt.kind, prompt.planPath]);
		}
	}
}

/**
 * Of the prompts an agent has pending, the one on screen. A call declined at
 * its prompt can stay on record until the next turn, so the newest wins among
 * calls that ask the same; when calls that ask differently all fit the screen,
 * the screen can't say which is up.
 */
export function newestShown(
	pending: ReadonlyArray<{prompt: PendingPrompt; at: number}>,
	shown: ShownPrompt,
): PromptLookup {
	if (pending.length === 0) return {kind: 'none'};
	const fitting = pending.filter(({prompt}) => fitsScreen(prompt, shown));
	if (fitting.length === 0)
		return {kind: 'unmatched', reason: 'no pending call is the one on screen'};
	if (new Set(fitting.map(({prompt}) => asks(prompt))).size > 1)
		return {
			kind: 'unmatched',
			reason: 'more than one pending call fits the prompt on screen',
		};
	let newest = fitting[0]!;
	for (const next of fitting) if (next.at > newest.at) newest = next;
	return {kind: 'prompt', prompt: newest.prompt};
}
