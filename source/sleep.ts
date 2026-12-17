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
