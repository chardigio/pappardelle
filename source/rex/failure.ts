// How a call to the Rex CLI or server API failed, as one closed type.
// `kind` holds only what some caller decides on; every other server error code
// is folded into `other`, with the code kept in `message`.

import type {Failed, Unavailable} from '../backend-port.ts';

export const REX_INSTALL_HINT =
	'https://www.superlogical.com/rex/docs/installation';

export const HANDLED_KINDS = [
	'not_found',
	'session_not_found',
	'bad_request',
	'conflict',
	'method_not_found',
	'too_large',
	'rex_missing',
] as const;

export type RexFailureKind =
	| (typeof HANDLED_KINDS)[number]
	| 'transport'
	| 'other';

/** Set only for `kind: 'transport'`: the server never answered or the answer was unreadable. */
export type RexTransportFailure =
	| 'timeout'
	| 'connect'
	| 'closed'
	| 'spawn'
	| 'unreadable';

export type RexFailure = {
	kind: RexFailureKind;
	transport: RexTransportFailure | null;
	/** The API method or CLI subcommand that failed, e.g. `session.view`. */
	call: string;
	message: string;
	hint: string | null;
};

export type RexResult<T> =
	| {ok: true; value: T}
	| {ok: false; failure: RexFailure};

export function succeeded<T>(value: T): RexResult<T> {
	return {ok: true, value};
}

export function failed<T>(failure: RexFailure): RexResult<T> {
	return {ok: false, failure};
}

export function reportedFailure({
	call,
	code,
	message,
	hint = null,
}: {
	call: string;
	code: string | null;
	message: string;
	hint?: string | null;
}): RexFailure {
	const handled = HANDLED_KINDS.find(kind => kind === code);
	return {
		kind: handled ?? 'other',
		transport: null,
		call,
		message: handled || code === null ? message : `${code}: ${message}`,
		hint,
	};
}

export function transportFailure(
	call: string,
	transport: RexTransportFailure,
	message: string,
	hint: string | null = null,
): RexFailure {
	return {kind: 'transport', transport, call, message, hint};
}

/** Only that the session or block asked about is gone; never that Rex was unreachable. */
export function isAbsent(failure: RexFailure): boolean {
	return failure.kind === 'not_found' || failure.kind === 'session_not_found';
}

export function isUnreachable(failure: RexFailure): boolean {
	return failure.kind === 'transport' || failure.kind === 'rex_missing';
}

export function describeFailure(failure: RexFailure): string {
	const kind =
		failure.kind === 'transport'
			? `transport ${failure.transport}`
			: failure.kind;
	const hint = failure.hint ? ` (${failure.hint})` : '';
	return `rex ${failure.call} failed (${kind}): ${failure.message}${hint}`;
}

export function outcomeOf(failure: RexFailure): Failed | Unavailable {
	return {
		kind: isUnreachable(failure) ? 'unavailable' : 'failed',
		reason: describeFailure(failure),
	};
}
