import type {createLogger} from '../logger.ts';
import {isTimeout} from '../subprocess.ts';
import type {OnTimeout} from './types.ts';

export const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;

export type SleepFn = (ms: number) => Promise<void>;

type RetryOptions = {
	/** The call, as the log names it. */
	what: string;
	log: Pick<ReturnType<typeof createLogger>, 'debug'>;
	sleepFn: SleepFn;
	onTimeout?: OnTimeout;
	/** Whether an error is the tracker's answer, so asking again is no use. */
	isFinal?: (error: unknown) => boolean;
};

/**
 * What a tracker CLI call resolves to, tried up to `MAX_RETRIES` times. Throws
 * the last error once the attempts are spent, or at the first one that is final
 * or is a timeout when `onTimeout` is `give-up`.
 */
export async function withRetries<T>(
	run: () => Promise<T>,
	{what, log, sleepFn, onTimeout = 'retry', isFinal}: RetryOptions,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await run();
		} catch (err) {
			if (attempt === MAX_RETRIES || isFinal?.(err)) throw err;
			if (onTimeout === 'give-up' && isTimeout(err)) throw err;
			log.debug(
				`${what} failed (attempt ${attempt}/${MAX_RETRIES}), retrying…`,
			);
			await sleepFn(RETRY_DELAY_MS);
		}
	}
}
