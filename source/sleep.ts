/**
 * Resolves after `ms`, or rejects with the signal's reason once it aborts,
 * with its timer cleared so a sleep that lost a race keeps nothing waiting.
 */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			const {reason}: {reason: unknown} = signal;
			reject(reason);
		};

		const timer = setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, ms);
		signal.addEventListener('abort', abort, {once: true});
	});
}

/** What `raceTimeout` gives when the time ran out first. */
export const TIMED_OUT = Symbol('timed out');

/**
 * `work`'s value, or TIMED_OUT once `ms` pass first. The timer goes with
 * the race, so `work` winning leaves nothing waiting.
 */
export async function raceTimeout<T>(
	work: Promise<T> | T,
	ms: number,
): Promise<T | typeof TIMED_OUT> {
	const timer = new AbortController();
	try {
		return await Promise.race([
			work,
			sleep(ms, timer.signal).then((): typeof TIMED_OUT => TIMED_OUT),
		]);
	} finally {
		timer.abort();
	}
}
