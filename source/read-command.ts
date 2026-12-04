// `pappardelle read <key>`: the last turns of a space's conversation.
// A turn is one prompt the user typed plus the assistant text that answered
// it. Tool results and injected metadata/system entries are skipped.

import {Buffer} from 'node:buffer';
import {closeSync, fstatSync, openSync, readFileSync, readSync} from 'node:fs';
import type {PappardelleConfig} from './config.ts';
import {
	extractAgyUserText,
	extractAssistantText,
	findSpaceTranscript,
	type SpaceStateDao,
	type TranscriptFormat,
} from './space-state.ts';
import type {AgentSessionsDao} from './agent-sessions.ts';

const MAX_TEXT = 500;
const FIRST_TAIL_BYTES = 1024 * 1024;

export interface Turn {
	prompt: string;
	ts?: string;
	replies: string[];
}

function promptText(content: unknown): string | undefined {
	if (typeof content === 'string') return content.trim() || undefined;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.filter(part => part && typeof part === 'object' && part.type === 'text')
		.map(part => (typeof part.text === 'string' ? part.text : ''))
		.join(' ')
		.trim();
	return text || undefined;
}

export function parseTurns(
	jsonl: string,
	format: TranscriptFormat = 'claude',
): Turn[] {
	const turns: Turn[] = [];
	for (const line of jsonl.split('\n')) {
		if (!line.trim()) continue;
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}

		if (!entry || typeof entry !== 'object') continue;
		let prompt: string | undefined;
		let ts: string | undefined;
		let reply: string | undefined;
		if (format === 'agy') {
			if (entry.type === 'USER_INPUT') {
				prompt = extractAgyUserText(entry.content);
				ts =
					typeof entry.created_at === 'string' ? entry.created_at : undefined;
			} else if (entry.type === 'PLANNER_RESPONSE') {
				reply =
					typeof entry.content === 'string'
						? entry.content.trim() || undefined
						: undefined;
			}
		} else if (!entry.isSidechain) {
			if (entry.type === 'user' && !entry.isMeta) {
				prompt = promptText(entry.message?.content);
				ts = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
			} else if (entry.type === 'assistant') {
				reply = extractAssistantText(entry);
			}
		}

		if (prompt) {
			turns.push({prompt: prompt.slice(0, MAX_TEXT), ts, replies: []});
		} else if (reply) {
			turns.at(-1)?.replies.push(reply.slice(0, MAX_TEXT));
		}
	}

	return turns;
}

export function readTurns(
	jsonlPath: string,
	format: TranscriptFormat = 'claude',
): Turn[] {
	return parseTurns(readFileSync(jsonlPath, 'utf8'), format);
}

/**
 * The last `count` turns of a Claude transcript, read back from its end. A
 * partner agent's conversation runs for weeks and its transcript can pass
 * 100 MB, so reading all of it for a few turns is too slow. The window doubles
 * until it holds `count` prompts or the whole file. Every turn in a window is
 * whole: a window starts at a line, and replies before its first prompt are
 * dropped. `complete` says whether the whole file was read, so the turn count
 * is exact.
 */
export function readRecentTurns(
	jsonlPath: string,
	count: number,
): {turns: Turn[]; complete: boolean} {
	const fd = openSync(jsonlPath, 'r');
	try {
		const {size} = fstatSync(fd);
		let window = Math.min(size, FIRST_TAIL_BYTES);
		for (;;) {
			const start = size - window;
			const buffer = Buffer.alloc(window);
			readSync(fd, buffer, 0, window, start);
			let text = buffer.toString('utf8');
			// Drop the line the window starts inside of.
			if (start > 0) text = text.slice(text.indexOf('\n') + 1);
			const turns = parseTurns(text, 'claude');
			if (start === 0 || turns.length >= count)
				return {turns, complete: start === 0};
			window = Math.min(size, window * 2);
		}
	} finally {
		closeSync(fd);
	}
}

function clock(ts: string | undefined): string {
	if (!ts) return '';
	const date = new Date(ts);
	if (Number.isNaN(date.getTime())) return '';
	const pad = (n: number) => String(n).padStart(2, '0');
	return `[${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}] `;
}

function indent(text: string, prefix: string): string {
	return text
		.split('\n')
		.map((line, index) =>
			index === 0 ? line : ' '.repeat(prefix.length) + line,
		)
		.join('\n');
}

export function formatTurns(
	issueKey: string,
	turns: Turn[],
	count: number,
	complete = true,
): string {
	const recent = turns.slice(-count);
	const lines = [
		complete
			? `${issueKey}: ${turns.length} turns, last ${recent.length}`
			: `${issueKey}: last ${recent.length} turns`,
	];
	for (const turn of recent) {
		const userPrefix = `${clock(turn.ts)}user: `;
		lines.push('', userPrefix + indent(turn.prompt, userPrefix));
		for (const reply of turn.replies) {
			const prefix = '  assistant: ';
			lines.push(prefix + indent(reply, prefix));
		}
	}

	return lines.join('\n');
}

export function turnsJson(
	issueKey: string,
	turns: Turn[],
	count: number,
	complete = true,
) {
	return {
		issueKey,
		// Unknown when only the end of the transcript was read.
		...(complete ? {totalTurns: turns.length} : {}),
		turns: turns.slice(-count),
	};
}

export async function runReadCommand(options: {
	issueKey: string;
	/** The space's checkout, or null when it has none. */
	worktree: string | null;
	spaceState?: Pick<SpaceStateDao, 'read'>;
	agentSessions?: Pick<AgentSessionsDao, 'read'>;
	config?: PappardelleConfig | null;
	home?: string;
	claudeProjectsDir?: string;
	/**
	 * A partner agent's own transcript, or null when it has none. A partner is
	 * read from the session its hook recorded, never from its folder's newest
	 * transcript, which may be the sous-chef's.
	 */
	partnerTranscript?: string | null;
	turns: number | undefined;
	json: boolean;
	out: (text: string) => void;
	err: (text: string) => void;
}): Promise<number> {
	const count = options.turns ?? 5;
	if (!Number.isInteger(count) || count < 1) {
		options.err('Usage: pappardelle read <issue-key> [--turns N] [--json]');
		return 1;
	}

	const transcript =
		options.partnerTranscript === undefined
			? await findSpaceTranscript({
					issueKey: options.issueKey,
					worktreePath: options.worktree,
					state: options.spaceState?.read(options.issueKey) ?? null,
					agentSessions: options.agentSessions,
					config: options.config,
					home: options.home,
					claudeProjectsDir: options.claudeProjectsDir,
				})
			: options.partnerTranscript === null
				? null
				: {file: options.partnerTranscript, format: 'claude' as const};
	if (!transcript) {
		options.err(`No conversation log for ${options.issueKey}`);
		return 1;
	}

	// A partner's transcript runs for weeks, so only its end is read.
	const {turns, complete} = options.partnerTranscript
		? readRecentTurns(transcript.file, count)
		: {turns: readTurns(transcript.file, transcript.format), complete: true};
	options.out(
		options.json
			? JSON.stringify(
					turnsJson(options.issueKey, turns, count, complete),
					null,
					2,
				)
			: formatTurns(options.issueKey, turns, count, complete),
	);
	return 0;
}
