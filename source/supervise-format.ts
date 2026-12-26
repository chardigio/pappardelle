// Pure text formatters for `pappardelle state`, `watch`, `holds`, and `schedules`.

import type {
	AgyDialogKind,
	OptionKind,
	PermissionPrompt,
	PromptOption,
	QuestionDialog,
} from './agent-screen.ts';
import type {
	AgentState,
	AgentStateReport,
	DeferredSchedule,
} from './agent-state.ts';
import type {
	ApprovalAction,
	PendingPrompt,
	PromptSource,
} from './pending-prompt.ts';
import type {Hold} from './holds.ts';
import {
	carriedSentence,
	type MoveKeyRefusal,
	type MoveOutcome,
} from './move.ts';
import type {
	StationChefMarkRefusal,
	OpenRefusal,
	OrdinaryReason,
	Promotion,
} from './open-space-command.ts';
import type {Job, SendOutcome} from './schedule.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import type {
	ChildRefusal,
	HoldRefusal,
	LeadRefusal,
	MoveCallerRefusal,
	RelayRefusal,
} from './station.ts';

export type QuestionTab = Pick<
	QuestionDialog,
	'question' | 'options' | 'multiSelect' | 'textOption'
>;

/** An option as a watcher relays or picks it; `kind` only when it approves or denies. */
export type WatchedOption = Pick<
	PromptOption,
	'number' | 'label' | 'description' | 'checked'
> & {kind?: Exclude<OptionKind, 'other'>};

/**
 * What `watch` reports of a prompt: what to relay or answer it by, not how
 * the screen draws it. `command` is cut to its first lines; `state` has it all.
 */
export type WatchedPermission = Omit<
	PermissionPrompt,
	'options' | 'choose' | 'subagentBanner' | 'drawn' | 'width'
> & {options: WatchedOption[]};

export type WatchedQuestion = Pick<
	QuestionDialog,
	'tabs' | 'question' | 'multiSelect'
> & {
	options: WatchedOption[];
	/** An answer already typed in the free-text row, often by the chef in the space. */
	typed?: string;
};

export type SpaceChange = {
	key: string;
	/** null for a space the cursor didn't have. */
	from: AgentState | null;
	to: AgentState;
	permission?: WatchedPermission;
	question?: WatchedQuestion;
	prompt?: PendingPrompt;
} & Partial<
	Pick<
		AgentStateReport,
		| 'codexDialog'
		| 'agyDialog'
		| 'usageLimit'
		| 'composer'
		| 'deferredSchedules'
	>
>;

type ListedOption = Pick<
	PromptOption,
	'number' | 'label' | 'description' | 'checked'
>;

function formatOptions(options: ListedOption[]): string {
	return options
		.map(
			option =>
				`  ${option.number}. ${option.checked === undefined ? '' : option.checked ? '[x] ' : '[ ] '}${option.label}${option.description ? `\n     ${option.description}` : ''}`,
		)
		.join('\n');
}

function permissionTitle(
	permission: Pick<
		PermissionPrompt,
		'tool' | 'subagent' | 'description' | 'cutOff' | 'source'
	>,
): string {
	const {tool, subagent, description} = permission;
	if (permission.cutOff) {
		return permission.source === 'agy'
			? `${tool || 'Command'}${subagent ? ` from ${subagent}` : ''} (lines hidden)`
			: 'Top of the prompt is off the screen; it ends';
	}

	return `${tool}${subagent ? ` from ${subagent}` : ''}${description ? `: ${description}` : ''}`;
}

const AGY_DIALOG_LABELS: Record<AgyDialogKind, string> = {
	trust: 'Trust this folder?',
	artifact_review: 'Artifact review (/artifact)',
	subagent_manage: 'Subagent approval manage view',
	config: 'Settings (/config)',
	model_picker: 'Model picker (/model)',
	quota_panel: 'Models & Quota (/quota)',
};

function formatDeferredSchedules(
	schedules: readonly DeferredSchedule[] | undefined,
	indent = '',
): string[] {
	return (schedules ?? []).map(
		job =>
			`${indent}Deferred wake-up: ${job.id} (${job.count}x: ${job.reason}, next ${job.at}): ${job.message}`,
	);
}

export function formatQuestion(question: QuestionTab): string {
	const lines = [
		question.multiSelect
			? `${question.question} (pick several)`
			: question.question,
		formatOptions(question.options),
	];
	const row = question.textOption;
	// Typed answers are only taken on a single-select question, but text left
	// in the row blocks any answer, so it shows either way.
	if (row && (!question.multiSelect || row.text))
		lines.push(
			`  ${row.number}. ${row.text || (row.open ? '' : '(type an answer with --text)')}`,
		);
	return lines.join('\n');
}

/** Every question of a multi-question dialog, each under its tab. */
export function formatQuestionTabs(
	titles: readonly string[],
	tabs: readonly QuestionTab[],
	shown: QuestionDialog['step'],
): string {
	return tabs
		.map((tab, index) =>
			[
				`Tab ${index + 1} of ${tabs.length}: ${titles[index]}${index === shown ? ' (shown)' : ''}`,
				formatQuestion(tab),
			].join('\n'),
		)
		.join('\n');
}

function sourceLine(source: PromptSource): string {
	return source.kind === 'structured'
		? `Read from ${source.from} (${source.id})`
		: `Read from the screen: ${source.because}`;
}

function actionLines(action: ApprovalAction): string[] {
	switch (action.kind) {
		case 'command': {
			return [
				`Command${action.cwd ? ` in ${action.cwd}` : ''}:`,
				action.command,
			];
		}

		case 'files': {
			return [action.reading ? 'Reads:' : 'Writes:', ...action.files];
		}

		case 'call': {
			return ['Input:', action.input];
		}

		case 'unreadable': {
			return [`Unreadable: ${action.reason}`];
		}
	}
}

/**
 * What the agent's own record says its prompt asks. The screen's reading is
 * already shown above it, so of that only where it came from.
 */
export function formatPrompt(prompt: PendingPrompt): string[] {
	const lines = [sourceLine(prompt.source)];
	if (prompt.source.kind === 'screen') return lines;
	switch (prompt.kind) {
		case 'approval': {
			lines.push(
				`${prompt.tool}${prompt.subagent ? ` from ${prompt.subagent}` : ''}${prompt.description ? `: ${prompt.description}` : ''}`,
				...actionLines(prompt.action),
			);
			break;
		}

		case 'question': {
			for (const asked of prompt.questions) {
				lines.push(
					`${asked.header ? `[${asked.header}] ` : ''}${asked.question}${asked.multiSelect ? ' (pick several)' : ''}`,
					formatOptions(
						asked.options.map((option, index) => ({
							number: index + 1,
							...option,
						})),
					),
				);
			}

			break;
		}

		case 'plan_approval': {
			lines.push(
				`Plan approval${prompt.planPath ? `: ${prompt.planPath}` : ''}`,
			);
			break;
		}
	}

	return lines;
}

export function formatState(report: AgentStateReport): string {
	const lines = [
		`${report.key}: ${report.state}${report.app ? ` (${report.app})` : ''}`,
	];
	if (report.permission) {
		const detail = report.permission.planPath ?? report.permission.command;
		lines.push(
			permissionTitle(report.permission),
			...(detail ? [detail] : []),
			formatOptions(report.permission.options),
		);
	}

	if (report.question) lines.push(formatQuestion(report.question));
	if (report.prompt) lines.push(...formatPrompt(report.prompt));

	if (report.usageLimit) {
		lines.push(
			`Usage limit resets ${report.usageLimit.resetText || 'at an unknown time'}${report.usageLimit.passed ? ' (passed)' : ''}`,
		);
	}

	if (report.codexDialog)
		lines.push(`Codex dialog: ${report.codexDialog.title}`);
	else if (report.agyDialog)
		lines.push(`Dialog: ${AGY_DIALOG_LABELS[report.agyDialog]}`);
	else if (
		report.status?.status === 'blocked' &&
		report.status.message === 'Approve plan'
	)
		lines.push('Pending artifact review (/artifact)');
	// Shown under a limit too, since a draft there stops the wake-up.
	if (report.composer) lines.push(`Composer: ${report.composer}`);
	lines.push(...formatDeferredSchedules(report.deferredSchedules));
	return lines.join('\n');
}

export function formatChange(change: SpaceChange): string {
	const lines = [`${change.key}: ${change.from ?? 'new'} -> ${change.to}`];
	if (change.permission) {
		const detail = change.permission.planPath ?? change.permission.command;
		lines.push(
			`  ${permissionTitle(change.permission)}${detail ? `: ${detail}` : ''}`,
			formatOptions(change.permission.options),
		);
	}

	if (change.question) {
		lines.push(
			`  ${change.question.question}`,
			formatOptions(change.question.options),
		);
		if (change.question.typed) lines.push(`  Typed: ${change.question.typed}`);
	}

	if (change.prompt)
		lines.push(...formatPrompt(change.prompt).map(line => `  ${line}`));

	if (change.codexDialog)
		lines.push(`  Codex dialog: ${change.codexDialog.title}`);
	if (change.agyDialog)
		lines.push(`  Dialog: ${AGY_DIALOG_LABELS[change.agyDialog]}`);
	if (change.composer) lines.push(`  Composer: ${change.composer}`);
	lines.push(...formatDeferredSchedules(change.deferredSchedules, '  '));
	return lines.join('\n');
}

export function describeHold(hold: Hold): string {
	// A file prompt's command is its diff; the file says what it was for.
	const call = hold.filePath ?? hold.command.split('\n')[0]!;
	return `${hold.id}  ${hold.key}  ${hold.state}  ${hold.tool || 'prompt'}: ${call}\n    ${hold.reason}`;
}

/** What the agent is told when its prompt is held. */
export function holdMessage(id: string, reason: string): string {
	return `Held for the chef (${id}): ${reason}. Don't retry it or work around it. Carry on with work that doesn't depend on it, and say in your summary that it's waiting on the chef.`;
}

/**
 * What a parent is told with a hold on its child. Holds skip the relay chain,
 * since the parent could do nothing with the chef's answer.
 */
export function holdEscalation(id: string): string {
	return `Holds are the chef's to resolve: report ${id} to the sous-chef in a message`;
}

/** What the sous-chef must still do to get the hold message to the space. */
export function holdDelivery(
	key: string,
	sent: SendOutcome,
	message: string,
): string[] {
	if (sent === 'sent') return [];
	// Resent, the text in the box would read as a draft and block the send.
	if (sent === 'unsubmitted')
		return [
			`The message is in ${key}'s input box but didn't send. Check it with space_screen; space_press_keys with Enter submits it:`,
			message,
		];
	if (sent === 'unconfirmed')
		return [
			`The message was pasted into ${key}, but not seen to go through, so it may still be in its input box. Check it with space_screen before sending it with space_send:`,
			message,
		];
	return [
		`The message didn't reach ${key} (${sent}). Send it with space_send once the space is free:`,
		message,
	];
}

export function describeJob(job: Job): string {
	if (job.kind === 'keep_going') {
		return `${job.id}  ${job.key}  every ${job.everySeconds}s${job.until ? ` until ${job.until}` : ''}: ${job.nudge}`;
	}

	const deferred = job.deferReason
		? ` [deferred ${job.deferCount ?? 1}x: ${job.deferReason}]`
		: '';
	return job.kind === 'at'
		? `${job.id}  ${job.key}  at ${job.at}${deferred}: ${job.message}`
		: `${job.id}  ${job.key}  after the usage limit, at ${job.at}${deferred}: ${job.message}`;
}

/** Why `child` was not opened as a child space of `parent`. */
export function describeChildRefusal(
	refusal: ChildRefusal,
	{parent, child}: {parent: string; child: string},
): string {
	switch (refusal.kind) {
		case 'not-own-space': {
			return `A space opens child spaces only under itself; only the chef or the sous-chef opens one under ${parent}`;
		}

		case 'parent-is-main': {
			return 'The main checkout has no child spaces; open the space without a parent';
		}

		case 'parent-not-open': {
			return `${parent} is not open, so it can't take a child space`;
		}

		case 'parent-is-child': {
			return `${parent} is a child space, and a child space can't open children`;
		}

		case 'child-is-parent': {
			return `${child} has child spaces of its own, so it can't become one`;
		}

		case 'child-of-another': {
			return `${child} is a child space of ${refusal.parent}; space_reparent moves it`;
		}

		case 'already-a-space': {
			return `${child} already has a space of its own, opened under no parent; space_reparent adopts it under ${parent}`;
		}

		case 'not-tracker-child': {
			return `${child} is not a child issue of ${parent} in the tracker`;
		}
	}
}

const NEW_SPACE = 'The new space';

/** Why `key` may not be a station chef. Null for a space whose issue is not filed yet. */
export function describeLeadRefusal(
	refusal: LeadRefusal,
	key: string | null,
): string {
	switch (refusal) {
		case 'main': {
			return "The main checkout is the sous-chef's, never a station chef";
		}

		case 'child': {
			return `${key ?? NEW_SPACE} is a child space, and a child space can't be a station chef`;
		}
	}
}

/** A partner agent named as the issue of a child open. */
export function describePartnerAsChild(partner: string): string {
	return `${partner} is a partner agent, and a partner agent is never a child space`;
}

/** Why `key` was not marked a station chef. */
export function describeStationChefMarkRefusal(
	refusal: StationChefMarkRefusal,
	key: string,
): string {
	switch (refusal) {
		case 'not-own-space': {
			return `A space marks only itself a station chef; only the chef or the sous-chef marks ${key}`;
		}

		case 'no-space': {
			return `No space ${key}`;
		}

		case 'main':
		case 'child': {
			return describeLeadRefusal(refusal, key);
		}
	}
}

/** Why `key` was not opened. */
export function describeOpenRefusal(
	refusal: OpenRefusal,
	/** Null for a description: only a station-chef or not-own-space refusal names no key. */
	key: string | null,
): string {
	if (refusal.kind === 'station-chef')
		return describeLeadRefusal(refusal.reason, key);
	const child = key ?? NEW_SPACE;
	const {parent, reason} = refusal;
	if (reason.kind === 'lineage-unavailable')
		return `The tracker could not say whether ${child} is a child issue of ${parent}, so it was not opened as its child space`;
	if (reason.kind === 'issue-not-found')
		return `${child} is not an issue in the tracker, so it was not opened as a child space of ${parent}`;
	if (reason.kind === 'parent-detached')
		return `${parent} has no branch checked out, so ${child} has no branch to start from`;
	if (reason.kind === 'git-failed')
		return `git could not read ${parent}'s worktree (${reason.failure}), so ${child} was not opened as its child space`;
	if (reason.kind === 'branch-exists')
		return `A branch named ${child} already exists, and a child space's branch has to start from ${parent}'s. Delete or rename that branch, then open ${child} again; Pappardelle never resets a branch`;
	return describeChildRefusal(reason, {parent, child});
}

/**
 * What the opener is told of `key` opening as an ordinary space, if anything:
 * the rail's header leads with the key, all a rail at its default width has
 * room for, and the detail is the CLI's line and the rail's logged warning.
 */
export function describeOrdinaryOpen(
	why: OrdinaryReason,
	key: string,
): {header: string; detail: string} | null {
	switch (why) {
		case 'plain': {
			return null;
		}

		case 'epic-unknown': {
			return {
				header: `${key}: epic unknown — see errors`,
				detail: `Pappardelle couldn't tell whether ${key} is an epic, so it opened as an ordinary space. \`pappardelle station-chef ${key}\` makes it a station chef`,
			};
		}
	}
}

/**
 * What `parent` takes on when `child` opens under it. `parentWoken`: the
 * parent's session holds its wake lock, so Pappardelle's notes reach it. Only
 * a station chef's instructions say so, and any space may be a parent.
 */
export function describeChildOpened({
	parent,
	child,
	parentWoken,
}: {
	parent: string;
	/** Null for a space whose issue was filed by this open: the output above names its key. */
	child: string | null;
	parentWoken: boolean;
}): string {
	const woken = parentWoken
		? ` Pappardelle sends ${parent} a note when ${child ?? 'it'} blocks, goes idle or closes, so it runs nothing in the background to watch it.`
		: '';
	return `${child ?? NEW_SPACE} is a child space of ${parent}: ${parent} alone answers its prompts.${woken} The station sections of /station-chef have the routine`;
}

const supervisorName = (key: string) =>
	key === MAIN_WORKTREE_KEY ? 'the sous-chef' : key;

/** Why the caller may not answer or relay `target`'s prompt. */
export function describeSettleRefusal(
	refusal: RelayRefusal,
	target: string,
): string {
	switch (refusal.kind) {
		case 'not-supervisor': {
			return `Only the chef or ${supervisorName(refusal.supervisor)} answers ${target}'s prompts`;
		}

		case 'relay-held': {
			return `${target}'s prompt is already relayed by ${supervisorName(refusal.relayer)}: leave the answer to it`;
		}
	}
}

/** Why the caller may not approve or dismiss a hold. */
export function describeHoldRefusal(refusal: HoldRefusal): string {
	switch (refusal.kind) {
		case 'holds-are-the-chefs': {
			return 'Only the chef or the sous-chef resolves holds';
		}
	}
}

/** Why `key` was not moved to `to`, or why the caller moves no space when `key` is null. */
export function describeMoveRefusal(
	refusal: MoveKeyRefusal | MoveCallerRefusal,
	{key, to}: {key: string | null; to: string | null},
): string {
	const target = key ?? 'it';
	const parent = to ?? 'no parent';
	switch (refusal.kind) {
		case 'not-a-parent': {
			return 'Only the chef, the sous-chef or a space that runs a station (a station chef, a partner agent, a space with child spaces) moves spaces';
		}

		case 'target-is-main': {
			return 'The main checkout is never a child space';
		}

		case 'target-is-partner': {
			return describePartnerAsChild(target);
		}

		case 'target-starting': {
			return `${target} is still being set up; move it once it has opened`;
		}

		case 'no-space': {
			return to === null
				? `No space ${target}, and no parent recorded for it to detach from`
				: `No space ${target}; open it under ${to} with space_open`;
		}

		case 'own-parent': {
			return `${target} can't be its own parent`;
		}

		case 'parent-is-main': {
			return 'The main checkout has no child spaces; detach the space instead';
		}

		case 'parent-not-open': {
			return `${parent} is not open, so it can't take a child space`;
		}

		case 'parent-is-child': {
			return `${parent} is a child space of ${refusal.grandparent}, and a child space can't have children`;
		}

		case 'child-is-parent': {
			const children = refusal.children
				.map(child => (child.open ? child.key : `${child.key} (closed)`))
				.join(', ');
			return `${target} has child spaces of its own (${children}), so it can't become one; move or detach them first`;
		}

		case 'lineage-unavailable': {
			return `The tracker could not be read for ${target}`;
		}

		case 'issue-not-found': {
			return `${target} is not an issue in the tracker`;
		}

		case 'parent-detached': {
			return `${parent} has no branch checked out, so ${target} has no base to record`;
		}

		case 'git-failed': {
			return `git could not read ${parent}'s worktree (${refusal.failure})`;
		}
	}
}

/** What became of one key of a move to `to`, or of a detach when `to` is null. */
export function describeMoveOutcome(
	outcome: MoveOutcome,
	to: string | null,
): string {
	const {key} = outcome;
	switch (outcome.kind) {
		case 'unchanged': {
			return to === null
				? `${key} has no parent already`
				: `${key} is already under ${to}`;
		}

		case 'moved': {
			const {from} = outcome;
			if (outcome.to === null)
				return withCarried(`${key} detached from ${from!.parent}`, outcome);
			const parts = [
				`${key} moved under ${outcome.to.parent} (${from ? `was under ${from.parent}` : 'had no parent'})`,
				...(outcome.trackerParent.kind === 'set'
					? [`its tracker parent is now ${outcome.to.parent}`]
					: []),
				...(outcome.stationChefCleared
					? ['it is no longer a station chef']
					: []),
			];
			return withCarried(parts.join('; '), outcome);
		}

		case 'failed': {
			const {reason} = outcome;
			switch (reason.kind) {
				case 'tracker-unsupported': {
					return reason.how;
				}

				case 'tracker-failed': {
					return `The tracker did not take ${to} as ${key}'s parent (${reason.detail}), so ${key} was not moved`;
				}

				case 'changed-meanwhile': {
					const notMoved = `${key} was not moved: its station changed while it was being moved, so run this again to see why`;
					const {trackerParent} = reason;
					return trackerParent.kind === 'set'
						? `${notMoved}. Its tracker parent is already ${to} (${trackerParent.was === null ? 'it had none' : `it was ${trackerParent.was}`})`
						: notMoved;
				}
			}
		}
	}
}

function withCarried(
	line: string,
	{key, carried}: Extract<MoveOutcome, {kind: 'moved'}>,
): string {
	return carried ? `${line}. ${carriedSentence(key, carried)}` : line;
}

/** What a promote made of `key`. */
export function describePromotion(
	{epic, stationChef}: Extract<Promotion, {kind: 'promoted'}>,
	key: string,
): string {
	const mark =
		stationChef === 'marked'
			? `${key} is now a station chef`
			: `${key} was already a station chef`;
	return epic.kind === 'made'
		? `${key}'s issue is an epic and ${mark}`
		: `${epic.how}; ${mark}`;
}

/** Why `key` was not promoted. */
export function describePromotionRefusal(
	reason: Extract<Promotion, {kind: 'refused'}>['reason'],
	key: string,
): string {
	if (reason.kind === 'tracker')
		return `The tracker did not make ${key}'s issue an epic (${reason.detail}), so ${key} was not promoted`;
	const why = describeStationChefMarkRefusal(reason.reason, key);
	return reason.reason === 'child'
		? `${why}; detach it first with space_reparent`
		: why;
}
