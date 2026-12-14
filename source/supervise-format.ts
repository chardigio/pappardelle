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
import type {Job, SendOutcome} from './schedule.ts';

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
	'options' | 'choose' | 'subagentBanner'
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
