// One runner for the herdr command lines Pappardelle runs: `hc` and
// `herdr-app`. herdr-core serves many requests per connection, so terminals
// talk to its socket directly (client.ts) and only start it through `hc`; the
// `herdr` server is asked over its socket too (rpc.ts).
//
// The two report failure differently: `hc` prints a JSON error on stderr with
// nothing on stdout, `herdr-app do` prints `{"error": "..."}`, and `herdr-app`
// with no window open prints a plain line and exits 2. Commands that only
// acknowledge print nothing at all.

import {commandFailedMessage, runProcess} from '../subprocess.ts';
import {
	failed,
	reportedFailure,
	succeeded,
	transportFailure,
	type HerdrResult,
	type HerdrSource,
} from './failure.ts';

export type CliBinary = 'hc' | 'herdr-app';

export const HC_INSTALL_HINT =
	'install it with: curl -fsSL https://releases.herdr.dev/core/install.sh | sh';

export type CliOutput =
	| {kind: 'json'; value: unknown}
	| {kind: 'text'; text: string}
	| {kind: 'done'};

// The window answers after it has drawn the change.
export const HERDR_APP_CLI_TIMEOUT_MS = 20_000;
export const HC_CLI_TIMEOUT_MS = 15_000;
export const CLI_MAX_BUFFER = 8 * 1024 * 1024;

const DEFAULT_TIMEOUTS: Record<CliBinary, number> = {
	hc: HC_CLI_TIMEOUT_MS,
	'herdr-app': HERDR_APP_CLI_TIMEOUT_MS,
};

const SOURCES: Record<CliBinary, HerdrSource> = {
	hc: 'core',
	'herdr-app': 'herdr-app',
};

export type CliOptions = {
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	/** The program to run in place of `binary`, for tests. */
	executable?: string;
};

export async function runJsonCli(
	binary: CliBinary,
	args: readonly string[],
	options: CliOptions = {},
): Promise<HerdrResult<CliOutput>> {
	const source = SOURCES[binary];
	const call = `${binary} ${args.slice(0, 2).join(' ')}`.trim();
	const executable = options.executable ?? binary;
	const finished = await runProcess(executable, args, {
		timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUTS[binary],
		maxOutputBytes: CLI_MAX_BUFFER,
		env: options.env,
	});

	switch (finished.kind) {
		case 'timed-out': {
			return failed(
				transportFailure(source, call, 'timeout', `no answer from ${binary}`),
			);
		}

		case 'not-found': {
			return failed(
				binary === 'hc'
					? reportedFailure({
							source,
							call,
							code: 'hc_missing',
							message: 'hc is not installed',
							hint: HC_INSTALL_HINT,
						})
					: transportFailure(
							source,
							call,
							'spawn',
							`${binary} is not installed`,
						),
			);
		}

		case 'signaled':
		case 'output-too-large':
		case 'spawn-failed': {
			return failed(
				transportFailure(
					source,
					call,
					'spawn',
					commandFailedMessage(executable, args, finished),
				),
			);
		}

		case 'exited': {
			return interpret(binary, call, finished);
		}
	}
}

function interpret(
	binary: CliBinary,
	call: string,
	{code, stdout, stderr}: {code: number; stdout: string; stderr: string},
): HerdrResult<CliOutput> {
	const source = SOURCES[binary];
	const body = parseDocument(stdout);
	const reported = errorIn(body) ?? errorIn(parseDocument(stderr));
	if (reported) {
		return failed(reportedFailure({source, call, ...reported}));
	}

	if (code !== 0) {
		const message = stderr.trim() || stdout.trim() || `exited ${code}`;
		if (binary === 'herdr-app' && code === 2) {
			return failed(
				reportedFailure({source, call, code: 'no_window', message}),
			);
		}

		return failed(reportedFailure({source, call, code: null, message}));
	}

	if (body !== null) {
		const value =
			typeof body === 'object' && body !== null && 'result' in body
				? (body as {result: unknown}).result
				: body;
		return succeeded({kind: 'json', value});
	}

	return stdout.trim() === ''
		? succeeded({kind: 'done'})
		: succeeded({kind: 'text', text: stdout});
}

type ReportedError = {
	code: string | null;
	message: string;
	hint: string | null;
};

function errorIn(document: unknown): ReportedError | null {
	if (typeof document !== 'object' || document === null) return null;
	const {error} = document as {error?: unknown};
	if (typeof error === 'string')
		return {code: null, message: error, hint: null};
	if (typeof error !== 'object' || error === null) return null;
	const {code, kind, message, hint} = error as Record<string, unknown>;
	const named = typeof code === 'string' ? code : kind;
	return {
		code: typeof named === 'string' ? named : null,
		message: typeof message === 'string' ? message : 'unknown error',
		hint: typeof hint === 'string' ? hint : null,
	};
}

/** The one JSON document printed, past any warning lines before it. */
function parseDocument(output: string): unknown {
	const trimmed = output.trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {}

	for (const line of trimmed.split('\n')) {
		const candidate = line.trim();
		if (!candidate.startsWith('{')) continue;
		try {
			return JSON.parse(candidate) as unknown;
		} catch {}
	}

	return null;
}
