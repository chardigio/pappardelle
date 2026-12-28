// What answering a permission prompt or question comes to, before anything
// is pressed: the keys, a model check still to run, a hold for the chef, or
// an error.

import {
	char,
	isNamed,
	keyName,
	named,
	parseAgentKeys,
	type AgentKey,
} from './agent-keys.ts';
import type {
	AgySubagentManageApproval,
	CodexDialog,
	PermissionPrompt,
	PromptTextField,
} from './agent-screen.ts';
import type {AgentStateReport} from './agent-state.ts';
import {
	checkApproval,
	checkText,
	placeOf,
	type ApprovalPolicy,
	type ApprovalVerdict,
} from './approve-policy.ts';
import {holdFor, type HeldPrompt, type Hold} from './holds.ts';
import {
	screenAction,
	screenReadings,
	unwrapped,
	type ApprovalAction,
	type PendingPrompt,
} from './pending-prompt.ts';
import type {SuperviseCommand} from './supervise-args.ts';
import type {ActionEntry} from './supervise-log.ts';

export const POLICY_REFUSED_EXIT = 3;

/** Why no option is chosen while the cursor is in a prompt's text field. */
export const textFieldRefusal = (
	field: PromptTextField,
	key: string,
): {verdict: string; message: string} =>
	({
		note: {
			verdict: 'refused: a note is open',
			message: `A note is open on ${key}'s prompt, and a number would be typed into it; nothing was pressed. The chef can finish or close it in the pane`,
		},
		allow_rule: {
			verdict: "refused: the cursor is on the don't-ask-again rule",
			message: `The cursor is on the "don't ask again for" row of ${key}'s prompt, and a number would be typed into its rule; nothing was pressed. The chef can move the cursor to another row in the pane`,
		},
	})[field];

/** A call the rules can't place, for the model check. */
export type CheckRequest = {
	tool: string;
	description: string;
	command: string;
	cwd: string | null;
};

export type HoldPlan = {reason: string; prompt: HeldPrompt; entry: ActionEntry};

/** What answering a prompt comes to, before anything is pressed. */
export type AnswerDecision =
	| {
			kind: 'press';
			pressed: AgentKey[];
			entry: ActionEntry;
			/** Why the policy let this prompt through, when it judged one. */
			allowed?: string;
			/** The approved hold this press uses up. */
			hold?: Hold;
	  }
	| {
			kind: 'check';
			pressed: AgentKey[];
			entry: ActionEntry;
			request: CheckRequest;
			prompt: HeldPrompt;
	  }
	| ({kind: 'hold'} & HoldPlan)
	| {kind: 'error'; exit: number; message: string; entry?: ActionEntry};

export type AnswerContext = {
	policy: ApprovalPolicy;
	holds: Hold[];
};

export function holdPlan(
	prompt: HeldPrompt,
	entry: ActionEntry,
	reason: string,
): HoldPlan {
	return {reason, prompt, entry: {...entry, verdict: `held: ${reason}`}};
}

/** The keys as a person reads them, for logs and messages. */
export const keysShown = (keys: readonly AgentKey[]) =>
	keys.map(key => keyName(key)).join(' ');

/** The digits that pick option `number`. */
export const numberKeys = (number: number): AgentKey[] =>
	[...String(number)].map(digit => char(digit));

/** The arrows from the highlighted option to `option`, then Enter. */
export function arrowKeys(selected: number, option: number): AgentKey[] {
	const steps = option - selected;
	return [
		...Array.from({length: Math.abs(steps)}, () =>
			named(steps > 0 ? 'Down' : 'Up'),
		),
		named('Enter'),
	];
}

const TRAILING_ELLIPSIS = /(?:\.{3}|…)$/;

/** Verify that agy's `subagent_manage` approval matches the banner being denied. */
export function matchesSubagentManage(
	permission: PermissionPrompt | null,
	approval: AgySubagentManageApproval,
): boolean {
	if (!permission) return false;
	if (approval.tool !== permission.tool && approval.rawTool !== permission.tool)
		return false;
	const normalize = (text: string | null) => {
		const collapsed = (text ?? '').replace(/\s+/g, ' ').trim();
		const truncated = TRAILING_ELLIPSIS.test(collapsed);
		return {
			text: truncated
				? collapsed.replace(TRAILING_ELLIPSIS, '').trim()
				: collapsed,
			truncated,
		};
	};

	const shown = normalize(approval.command);
	const expected = normalize(permission.command);
	if (!shown.text && !expected.text) return true;
	if (!shown.text || !expected.text) return false;
	if (shown.text === expected.text) return true;
	if (expected.truncated && shown.text.startsWith(expected.text)) return true;
	if (shown.truncated && expected.text.startsWith(shown.text)) return true;
	return false;
}

/**
 * A digit on a Codex dialog only moves the highlight, except one that picks
 * Quit at once, so the arrows move to the option and Enter takes it.
 */
export function codexDialogKeys(
	dialog: CodexDialog | null,
	option: number,
): AgentKey[] | null {
	if (!dialog?.selected || option > dialog.options) return null;
	return arrowKeys(dialog.selected, option);
}

/**
 * The keys that choose `option` on a permission prompt, or null when it
 * can't be chosen exactly: a Codex option with no key of its own, or one whose
 * key the command may have written.
 */
export function optionKeys(
	permission: PermissionPrompt,
	option: number,
): AgentKey[] | null {
	if (permission.unclear) return null;
	if (permission.choose === 'digit') return numberKeys(option);
	const shortcut = permission.options.find(
		candidate => candidate.number === option,
	)?.shortcut;
	if (!shortcut) return null;
	const parsed = parseAgentKeys([shortcut === 'esc' ? 'Escape' : shortcut]);
	if (parsed.kind === 'invalid') return null;
	return permission.subagentBanner?.vimInsert
		? [named('Escape'), ...parsed.keys]
		: parsed.keys;
}

// Answering a space's prompts is its supervisor's, and resolving a hold the
// chef's: a call to these that an agent approved would let it approve
// another's prompt, or its own.
const ANSWERS_PROMPTS =
	/(?:\b|__)(?:space_hold_resolve|space_answer|space_press_keys)\b/;

/** Why the first of `commands` that `check` holds is held, or null. */
async function firstHold(
	commands: ReadonlyArray<string | null>,
	check: (command: string) => Promise<ApprovalVerdict>,
): Promise<string | null> {
	for (const command of new Set(commands)) {
		if (command === null) continue;
		const verdict = await check(command);
		if (verdict.kind === 'hold') return verdict.reason;
	}

	return null;
}

export async function decideAnswer(
	command: Extract<SuperviseCommand, {verb: 'answer'}>,
	key: string,
	report: AgentStateReport,
	{policy, holds}: AnswerContext,
): Promise<AnswerDecision> {
	const chosen = command.options[0];
	if (report.state === 'dialog') {
		// Codex's and agy's modal dialogs take keyboard focus (Escape on Codex
		// trust quits Codex), so a person answers them unless forced.
		const sent =
			chosen === undefined ? keysShown(command.keys) : String(chosen);
		const dialogKind = report.codexDialog ? 'Codex dialog' : 'agy dialog';
		const dialogTitle = report.codexDialog?.title
			? ` ("${report.codexDialog.title}")`
			: '';
		const entry = {
			action: 'answer' as const,
			key,
			sent,
			detail: report.codexDialog?.title ?? '',
		};
		const article = report.codexDialog ? 'a' : 'an';
		if (!command.force) {
			return {
				kind: 'error',
				exit: POLICY_REFUSED_EXIT,
				message: `${key} shows ${article} ${dialogKind}${dialogTitle}; a person answers it`,
				entry: {...entry, verdict: `refused: ${dialogKind}`},
			};
		}

		if (chosen === undefined) {
			return {
				kind: 'press',
				pressed: command.keys,
				entry: {...entry, verdict: 'forced'},
			};
		}

		if (!report.codexDialog) {
			return {
				kind: 'error',
				exit: 1,
				message: `${key}'s dialog needs --keys`,
			};
		}

		const pressed = codexDialogKeys(report.codexDialog, chosen);
		if (!pressed) {
			return {
				kind: 'error',
				exit: 1,
				message: `${key}'s Codex dialog has no option ${chosen}; use --keys`,
			};
		}

		return {
			kind: 'press',
			pressed,
			entry: {...entry, sent: keysShown(pressed), verdict: 'forced'},
		};
	}

	if (report.state !== 'permission' && report.state !== 'question') {
		return {
			kind: 'error',
			exit: 1,
			message: `${key} is ${report.state}, not at a prompt`,
		};
	}

	const {permission} = report;
	const base = {
		action: 'answer' as const,
		key,
		...(permission ? promptCall(report, permission) : {}),
	};
	if (chosen === undefined) {
		const onlyEscape = command.keys.every(each => isNamed(each, 'Escape'));
		if (report.state === 'permission' && !onlyEscape && !command.force) {
			return {
				kind: 'error',
				exit: POLICY_REFUSED_EXIT,
				message: `Keys other than Escape on ${key}'s permission prompt need --force; answer it with --option`,
				entry: {
					...base,
					sent: keysShown(command.keys),
					verdict: 'refused: keys on a permission prompt',
				},
			};
		}

		return {
			kind: 'press',
			pressed: command.keys,
			entry: {...base, sent: keysShown(command.keys)},
		};
	}

	// A digit picks an option on its own, so a number the prompt doesn't show,
	// or one of two digits on a prompt that could not be read, would type
	// keys that answer something else.
	const listed =
		report.state === 'question'
			? report.question?.options
			: permission?.options;
	if (listed && !listed.some(option => option.number === chosen))
		return {
			kind: 'error',
			exit: 1,
			message: `${key}'s prompt has no option ${chosen}`,
		};
	if (!listed && chosen > 9)
		return {
			kind: 'error',
			exit: 1,
			message: `Option ${chosen} can't be picked on ${key}'s prompt, which could not be read: only 1 to 9 are typed as one key. Check it with \`pappardelle screen ${key}\``,
		};
	const pressed = numberKeys(chosen);
	if (report.state === 'question') {
		const label = report.question?.options.find(
			option => option.number === chosen,
		)?.label;
		return {
			kind: 'press',
			pressed,
			entry: {
				...base,
				sent: label ? `${chosen}. ${label}` : String(chosen),
				...(report.question ? {detail: report.question.question} : {}),
			},
		};
	}

	const option = permission?.options.find(
		candidate => candidate.number === chosen,
	);
	if (!permission || !option) {
		// The hook says a prompt is up but the screen shows none to check.
		if (command.force)
			return {
				kind: 'press',
				pressed,
				entry: {...base, sent: String(chosen), verdict: 'forced'},
			};
		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message: `Can't read option ${chosen} on ${key}'s prompt; check it with \`pappardelle screen ${key}\``,
		};
	}

	const entry = {...base, sent: `${option.number}. ${option.label}`};
	if (permission.textField) {
		const {verdict, message} = textFieldRefusal(permission.textField, key);
		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message,
			entry: {...entry, verdict},
		};
	}

	const {prompt} = report;
	// The number may be one of the command's own lines, a No that means Yes, so
	// whichever it is the prompt is held.
	if (permission.unclear && !command.force && prompt?.kind === 'approval') {
		const shown = screenAction(permission);
		if (shown.kind === 'unreadable')
			return {
				kind: 'hold',
				...holdPlan(heldPrompt(key, permission, prompt), entry, shown.reason),
			};
	}

	const keys = optionKeys(permission, chosen);
	if (!keys) {
		const why = permission.unclear
			? "can't be told from the command's own lines"
			: 'shows no key that picks it';
		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message: `Option ${chosen} on ${key}'s prompt ${why}; check it with \`pappardelle screen ${key}\``,
		};
	}

	if (option.kind === 'deny' || command.force) {
		return {
			kind: 'press',
			pressed: keys,
			entry: {...entry, ...(command.force ? {verdict: 'forced'} : {})},
		};
	}

	if (permission.kind === 'plan_approval') {
		const selected = permission.options.find(candidate => candidate.selected);
		if (selected?.kind === 'other') {
			return {
				kind: 'error',
				exit: POLICY_REFUSED_EXIT,
				message: `The cursor on ${key}'s plan approval is on "${selected.label}"; the chef can move it in the pane, or press Escape and send feedback with space_send`,
				entry: {...entry, verdict: 'refused: cursor on non-approval plan row'},
			};
		}

		if (option.kind === 'approve_once' || option.kind === 'approve_always') {
			return {
				kind: 'press',
				pressed: keys,
				allowed: 'plan approval',
				entry: {...entry, verdict: 'allowed: plan approval'},
			};
		}

		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message: `"${option.label}" isn't a plan approval option; answer with a Yes option, or press Escape and send feedback with space_send`,
			entry: {...entry, verdict: 'refused: non-approval plan option'},
		};
	}

	// An option worded neither Yes nor No may approve anything; its label is
	// all there is to go on.
	if (option.kind === 'other') {
		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message: `"${option.label}" isn't a plain yes or no; answer with the plain yes or the no`,
			entry: {...entry, verdict: 'refused: unrecognised option'},
		};
	}

	if (option.kind === 'approve_always') {
		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message: `"${option.label}" approves more than this call; answer with the plain yes`,
			entry: {...entry, verdict: 'refused: approves more than this call'},
		};
	}

	if (prompt?.kind !== 'approval') {
		return {
			kind: 'error',
			exit: POLICY_REFUSED_EXIT,
			message: `Can't read what ${key}'s prompt asks; check it with \`pappardelle screen ${key}\``,
		};
	}

	const {action} = prompt;
	const structured = prompt.source.kind === 'structured';
	const held = heldPrompt(key, permission, prompt);
	const hold = (reason: string): AnswerDecision => ({
		kind: 'hold',
		...holdPlan(held, entry, reason),
	});
	const allowed = (
		reason: string,
	): Extract<AnswerDecision, {kind: 'press'}> => ({
		kind: 'press',
		pressed: keys,
		allowed: reason,
		entry: {...entry, verdict: `allowed: ${reason}`},
	});

	const approved = held.approvable ? holdFor(holds, held, 'approved') : null;
	if (approved) {
		return {...allowed(`the chef approved ${approved.id}`), hold: approved};
	}

	// A record is checked with what the screen shows, so one matched to the
	// wrong prompt can't make it look safer than it is.
	const onScreen = structured ? screenAction(permission) : null;
	if (onScreen?.kind === 'command') {
		const startDir = action.kind === 'command' ? action.cwd : null;
		const held = await firstHold(
			[onScreen.joined, onScreen.command],
			async command => checkText(command, policy, startDir),
		);
		if (held) return hold(held);
	}

	if (onScreen?.kind === 'files') {
		for (const file of onScreen.files) {
			const place = await placeOf(file, policy, {reading: onScreen.reading});
			if (place.kind === 'hold') return hold(place.reason);
		}
	}

	switch (action.kind) {
		case 'unreadable': {
			return hold(action.reason);
		}

		case 'files': {
			for (const file of action.files) {
				const place = await placeOf(file, policy, {reading: action.reading});
				if (place.kind === 'hold') return hold(place.reason);
			}

			return allowed(
				action.files.length === 1
					? 'a file inside the space'
					: 'files inside the space',
			);
		}

		case 'command': {
			const {cwd} = action;
			const drawn = structured ? [] : [action.joined, action.command];
			const readings = structured
				? [action.command]
				: screenReadings(permission);
			if (!readings)
				return hold(
					"it wraps on screen, and its wraps can't be told from its line breaks",
				);
			const held =
				(await firstHold(drawn, async command =>
					checkText(command, policy, cwd),
				)) ??
				(await firstHold(readings, async command =>
					checkApproval(command, policy, {startDir: cwd}),
				));
			if (held) return hold(held);
			break;
		}

		case 'call': {
			if (
				ANSWERS_PROMPTS.test(
					[
						prompt.tool,
						action.input,
						permission.tool,
						permission.description,
						permission.command,
					].join('\n'),
				)
			)
				return hold(
					"it answers prompts for agents, which only the chef or a space's supervisor does",
				);
			break;
		}
	}

	return {
		kind: 'check',
		pressed: keys,
		entry,
		prompt: held,
		request: {
			tool: prompt.tool,
			description: prompt.description,
			command:
				structured && unwrapped(permission.command) !== unwrapped(held.command)
					? `${held.command}\n\nShown on screen:\n${permission.command}`
					: held.command,
			cwd: held.cwd,
		},
	};
}

/**
 * The call a permission prompt is for, as a log reads it: an edit by its
 * files rather than the diff the screen shows.
 */
function promptCall(
	report: AgentStateReport,
	permission: PermissionPrompt,
): {tool: string; command: string} {
	const {prompt} = report;
	if (prompt?.kind === 'approval')
		return {tool: prompt.tool, command: heldCommand(prompt.action, permission)};
	return {
		tool: permission.tool,
		command: heldCommand(screenAction(permission), permission),
	};
}

/** The call a hold on this prompt is for. */
function heldPrompt(
	key: string,
	permission: PermissionPrompt,
	{tool, action, source}: Extract<PendingPrompt, {kind: 'approval'}>,
): HeldPrompt {
	return {
		key,
		tool,
		command: heldCommand(action, permission),
		filePath:
			action.kind === 'files' && action.files.length === 1
				? action.files[0]!
				: null,
		cwd: action.kind === 'command' ? action.cwd : null,
		// A Codex edit read from the screen shows only its paths, so a retry
		// can't be told from another edit to them. An unclear prompt is held on
		// every retry.
		approvable:
			!permission.unclear &&
			(source.kind === 'structured' ||
				(action.kind !== 'unreadable' && permission.files === undefined)),
	};
}

/** What tells this call from another of its tool, for a hold. */
function heldCommand(
	action: ApprovalAction,
	permission: PermissionPrompt,
): string {
	switch (action.kind) {
		case 'command': {
			return action.command;
		}

		case 'call': {
			return action.input;
		}

		case 'files': {
			return action.files.join('\n');
		}

		case 'unreadable': {
			return permission.command;
		}
	}
}
