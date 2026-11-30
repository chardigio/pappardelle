// How a call to herdr-core, the `herdr` CLI or `herdr-app` failed, as one
// closed type. `kind` holds only what some caller decides on; every other code
// a program reports is `other`, with the code kept in `message`.

export type HerdrSource = 'core' | 'herdr' | 'herdr-app';

export const HANDLED_KINDS = [
	'not_found',
	'finished',
	'pane_not_found',
	'live',
	'blocked',
	'server_not_running',
	'no_window',
	'hc_missing',
] as const;

export type HerdrFailureKind =
	| (typeof HANDLED_KINDS)[number]
	| 'transport'
	| 'other';

/** Set only for `kind: 'transport'`: the answer never arrived or was unreadable. */
export type TransportFailure =
	| 'timeout'
	| 'connect'
	| 'closed'
	| 'spawn'
	| 'unreadable';

export type HerdrFailure = {
	kind: HerdrFailureKind;
	transport: TransportFailure | null;
	source: HerdrSource;
	/** The RPC method or CLI command that failed, e.g. `terminal.send`. */
	call: string;
	message: string;
	hint: string | null;
};

export type HerdrResult<T> =
	| {ok: true; value: T}
	| {ok: false; failure: HerdrFailure};

export function succeeded<T>(value: T): HerdrResult<T> {
	return {ok: true, value};
}

export function failed<T>(failure: HerdrFailure): HerdrResult<T> {
	return {ok: false, failure};
}

/** The failure for a code a program reported, folding unhandled codes into `other`. */
export function reportedFailure({
	source,
	call,
	code,
	message,
	hint = null,
}: {
	source: HerdrSource;
	call: string;
	code: string | null;
	message: string;
	hint?: string | null;
}): HerdrFailure {
	const handled = HANDLED_KINDS.find(kind => kind === code);
	return {
		kind: handled ?? 'other',
		transport: null,
		source,
		call,
		message: handled || code === null ? message : `${code}: ${message}`,
		hint,
	};
}

export function transportFailure(
	source: HerdrSource,
	call: string,
	transport: TransportFailure,
	message: string,
): HerdrFailure {
	return {kind: 'transport', transport, source, call, message, hint: null};
}

/** Only that the thing asked about is gone; never that the program was unreachable. */
export function isAbsent(failure: HerdrFailure): boolean {
	return (
		failure.kind === 'not_found' ||
		failure.kind === 'finished' ||
		failure.kind === 'pane_not_found'
	);
}

export function describeFailure(failure: HerdrFailure): string {
	const kind =
		failure.kind === 'transport'
			? `transport ${failure.transport}`
			: failure.kind;
	const hint = failure.hint ? ` (${failure.hint})` : '';
	return `${failure.source} ${failure.call} failed (${kind}): ${failure.message}${hint}`;
}

export type Failed = {kind: 'failed'; reason: string};
export type Unavailable = {kind: 'unavailable'; reason: string};

/** The program could not be asked at all, as opposed to answering with a refusal. */
function isUnreachable(failure: HerdrFailure): boolean {
	return (
		failure.kind === 'transport' ||
		failure.kind === 'server_not_running' ||
		failure.kind === 'hc_missing' ||
		failure.kind === 'no_window'
	);
}

export function outcomeOf(failure: HerdrFailure): Failed | Unavailable {
	return {
		kind: isUnreachable(failure) ? 'unavailable' : 'failed',
		reason: describeFailure(failure),
	};
}
