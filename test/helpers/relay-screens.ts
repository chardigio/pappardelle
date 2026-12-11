import {parseAgentScreen} from '../../source/agent-screen.ts';
import {promptFromScreen} from '../../source/pending-prompt.ts';
import type {AgentState, AgentStateReport} from '../../source/agent-state.ts';

/** A Claude AskUserQuestion dialog as Claude draws it. */
export function questionScreen({
	tabs,
	question,
	options,
	cursor = 1,
	text = '',
	typing = false,
}: {
	tabs: string[];
	question: string;
	options: string[];
	cursor?: number;
	text?: string;
	typing?: boolean;
}): string {
	const bar =
		tabs.length > 1
			? `←  ${tabs.map(tab => `☐ ${tab}`).join('  ')}  ✔ Submit  →`
			: ` ☐ ${tabs[0]}`;
	const textRow = options.length + 1;
	return [
		'─'.repeat(60),
		bar,
		'',
		question,
		'',
		...options.flatMap((label, index) => [
			`${cursor === index + 1 ? '❯' : ' '} ${index + 1}. ${label}`,
			`     ${label}`,
		]),
		`${cursor === textRow ? '❯' : ' '} ${textRow}. ${text || 'Type something.'}`,
		'─'.repeat(60),
		`  ${textRow + 1}. Chat about this`,
		'',
		`${typing ? '-- INSERT -- · ' : ''}Enter to select · ↑/↓ to navigate · Esc to cancel`,
	].join('\n');
}

/** What `state` reports for an agent showing `screen`. */
export function reportOf(
	key: string,
	screen: string,
	state?: AgentState,
): AgentStateReport {
	// A fixture captured with its styles tells which tab is shown.
	const parsed = parseAgentScreen(screen, new Date(2026, 11, 2, 12), {
		styled: screen.includes('\u001B['),
	});
	return {
		key,
		state:
			state ??
			(parsed.question
				? 'question'
				: parsed.permission
					? 'permission'
					: 'idle'),
		app: null,
		status: null,
		permission: parsed.permission,
		question: parsed.question,
		prompt: promptFromScreen(parsed, 'no agent on record'),
		usageLimit: null,
		codexDialog: null,
		agyDialog: null,
		composer: null,
		screen,
	};
}
