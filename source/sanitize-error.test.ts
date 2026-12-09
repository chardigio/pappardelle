import {test, expect} from 'bun:test';
import {exited} from '../test/helpers/process-outcome.ts';
import {MAX_CHARS, sanitizeSubprocessError} from './sanitize-error.ts';
import {ProcessError} from './subprocess.ts';

function makeExecFileError({
	command,
	stderr,
}: {
	command: string;
	stderr: string;
}): Error {
	return new ProcessError(command, [], exited(1, stderr));
}

test('prefers err.stderr when present', () => {
	const err = makeExecFileError({
		command: 'gh api graphql -f query=<<huge string>>',
		stderr: 'gh: API rate limit exceeded',
	});
	const sanitized = sanitizeSubprocessError(err);
	expect(sanitized.message).toBe('gh: API rate limit exceeded');
});

test('drops the embedded GraphQL query when err.stderr is non-empty', () => {
	const giantQuery =
		'query($owner: String!, $name: String!, $branch: String!) {\n' +
		'  repository(owner: $owner, name: $name) {\n' +
		'    pullRequests(headRefName: $branch, first: 1, states: OPEN) { nodes { number } }\n' +
		'  }\n' +
		'}';
	const command = `gh api graphql -f query=${giantQuery}`;
	const err = makeExecFileError({
		command,
		stderr: 'HTTP 502: Bad Gateway',
	});
	const sanitized = sanitizeSubprocessError(err);
	expect(
		sanitized.message.includes('query($owner:'),
		'sanitized message must not embed the GraphQL query',
	).toBe(false);
	expect(sanitized.message.includes('HTTP 502')).toBe(true);
});

test('a timeout says the command timed out and after how long, whatever it wrote', () => {
	const sanitized = sanitizeSubprocessError(
		new ProcessError('bd', ['show', '--id=QA-1', '--json'], {
			kind: 'timed-out',
			timeoutMs: 10_000,
			stdout: '',
			stderr: 'Starting dolt server...\n',
		}),
	);
	expect(sanitized.message).toBe(
		'bd show --id=QA-1 --json timed out after 10 s',
	);
});

test('falls back to err.message when stderr is missing', () => {
	const err = new Error('Connection timed out');
	const sanitized = sanitizeSubprocessError(err);
	expect(sanitized.message).toBe('Connection timed out');
});

test('falls back to err.message when stderr is empty/whitespace', () => {
	const sanitized = sanitizeSubprocessError(
		makeExecFileError({command: 'gh api graphql', stderr: '   \n  '}),
	);
	expect(sanitized.message).toBe('Command failed: gh api graphql');
});

test('strips the "Command failed: <cmd>" prefix line on fallback', () => {
	// stderr is empty (e.g. execFileSync without explicit stdio pipe), but
	// err.message still starts with "Command failed: <giant cmd>\n<...>".
	const err = new Error(
		'Command failed: gh api graphql -f query=<<5kb of GraphQL>>\n' +
			'gh: HTTP 401: Bad credentials',
	);
	const sanitized = sanitizeSubprocessError(err);
	expect(sanitized.message).toBe('gh: HTTP 401: Bad credentials');
	expect(sanitized.message.includes('Command failed:')).toBe(false);
});

test('clips very long stderr to MAX_CHARS exactly', () => {
	const longStderr = 'x'.repeat(MAX_CHARS * 10);
	const err = makeExecFileError({
		command: 'gh api graphql',
		stderr: longStderr,
	});
	const sanitized = sanitizeSubprocessError(err);
	expect(
		sanitized.message.length,
		`expected sanitized message exactly ${MAX_CHARS} chars, got ${sanitized.message.length}`,
	).toBe(MAX_CHARS);
	expect(sanitized.message.startsWith('…')).toBe(true);
});

test('returns an Error for non-Error inputs', () => {
	const sanitized = sanitizeSubprocessError('boom');
	expect(sanitized instanceof Error).toBe(true);
	expect(sanitized.message).toBe('boom');
});

test('returns an Error for undefined input', () => {
	const sanitized = sanitizeSubprocessError(undefined);
	expect(sanitized instanceof Error).toBe(true);
	expect(sanitized.message.length > 0).toBe(true);
});

test('preserves the original Error name', () => {
	const err = new TypeError('bad type');
	const sanitized = sanitizeSubprocessError(err);
	expect(sanitized.name).toBe('TypeError');
});
