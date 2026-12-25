import type {TrackerProviderName} from './types.ts';

// Jira Cloud has taken 20-50s to answer acli at times, regardless of the
// fields asked for.
export const ACLI_TIMEOUT_MS = 60_000;

// idow needs the issue to go on, and reads it once. bd has taken over 20s on a
// loaded machine.
export const IDOW_ISSUE_READ_TIMEOUT_MS = 60_000;

/** The tracker CLI command that prints one issue as JSON, and how long the providers give it. */
export type IssueRead = {command: string; args: string[]; timeoutMs: number};

/** How each tracker's issue is read, by the providers here and by idow. */
export const issueRead = {
	linear: (issueKey: string): IssueRead => ({
		command: 'linctl',
		args: ['issue', 'get', issueKey, '--json'],
		timeoutMs: 10_000,
	}),
	// acli's default fields leave out `project`, which idow matches the profile
	// by (STA-1649).
	jira: (issueKey: string, fields = '*all'): IssueRead => ({
		command: 'acli',
		args: ['jira', 'workitem', 'view', issueKey, '--fields', fields, '--json'],
		timeoutMs: ACLI_TIMEOUT_MS,
	}),
	// `--id=` rather than a positional: an ID whose prefix starts with a dash
	// reaches bd's flag parser as a flag ("unknown shorthand flag: 'e' in
	// -eird-xyz"). Subcommands with no --id take `--` instead; see closeIssue.
	beads: (issueKey: string): IssueRead => ({
		command: 'bd',
		args: ['show', `--id=${issueKey}`, '--json'],
		timeoutMs: 20_000,
	}),
} satisfies Record<TrackerProviderName, (issueKey: string) => IssueRead>;
