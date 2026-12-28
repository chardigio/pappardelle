// How long to wait before starting a process again that ended: longer each
// time it ends soon after starting, back to the start once it has run a while.

export type RestartBackoffPolicy = {
	initialMs: number;
	maxMs: number;
	/** A run at least this long counts as healthy, so the next wait is short again. */
	resetAfterMs: number;
};

export type RestartBackoff = {
	/** The wait before the next start, given how long the run that ended lasted. */
	delay(ranMs: number): number;
};

export function restartBackoff(policy: RestartBackoffPolicy): RestartBackoff {
	let next = policy.initialMs;
	return {
		delay(ranMs) {
			const wait = ranMs >= policy.resetAfterMs ? policy.initialMs : next;
			next = Math.min(wait * 2, policy.maxMs);
			return wait;
		},
	};
}
