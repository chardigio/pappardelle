// Sanitize subprocess errors so we don't dump kilobytes of command line into
// the TUI. A failed command's error says "Command failed: <full command
// line>\n<stderr>". When the command embeds a large argument (e.g. a GraphQL
// query passed via `-f query=…`), the verbatim message swamps the actual
// signal from stderr. Prefer the command's stderr; fall back to the message
// with the "Command failed:" prefix line stripped. The result is always
// clipped to a sane character cap so a runaway error can't fill the TUI even
// after sanitization.

import {ProcessError} from './subprocess.ts';

export const MAX_CHARS = 500;

export function sanitizeSubprocessError(err: unknown): Error {
	if (!(err instanceof Error)) {
		return new Error(typeof err === 'string' ? err : 'Unknown error');
	}

	// What a command that ran out of time wrote is not why it failed.
	if (err instanceof ProcessError && err.outcome.kind === 'timed-out') {
		return cloneError(err, clip(err.message.split('\n', 1)[0]!));
	}

	const stderr = (
		err instanceof ProcessError && 'stderr' in err.outcome
			? err.outcome.stderr
			: ''
	).trim();
	if (stderr.length > 0) return cloneError(err, clip(stderr));

	const body = stripCommandFailedPrefix(err.message);
	return cloneError(err, clip(body));
}

function stripCommandFailedPrefix(message: string): string {
	if (!message.startsWith('Command failed:')) return message.trim();
	const newlineIdx = message.indexOf('\n');
	if (newlineIdx === -1) return message.trim();
	const remainder = message.slice(newlineIdx + 1).trim();
	return remainder.length > 0 ? remainder : message.trim();
}

function clip(text: string): string {
	if (text.length <= MAX_CHARS) return text;
	// Keep the tail — the most recent stderr lines are usually the load-bearing
	// ones. Reserve one char for the leading ellipsis so total length is exactly
	// MAX_CHARS (matches the convention in clip-error-text.ts).
	return '…' + text.slice(text.length - (MAX_CHARS - 1));
}

function cloneError(err: Error, message: string): Error {
	const clone = new Error(message);
	clone.name = err.name;
	return clone;
}
