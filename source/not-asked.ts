/**
 * Why something was not read: `what`, the backend's runtime or the state
 * database, could not be asked. Never that the thing is absent.
 */
export type NotAsked = {kind: 'unavailable'; what: string; reason: string};

export const notAskedMessage = ({what, reason}: NotAsked) =>
	`Could not reach ${what}: ${reason}`;

export function isNotAsked<T>(read: T | NotAsked): read is NotAsked {
	return (
		typeof read === 'object' &&
		read !== null &&
		'kind' in read &&
		read.kind === 'unavailable'
	);
}
