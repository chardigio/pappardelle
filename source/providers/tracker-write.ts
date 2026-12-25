import {sanitizeSubprocessError} from '../sanitize-error.ts';
import type {TrackerWrite} from './types.ts';

/**
 * A tracker CLI write as a `TrackerWrite`. `run` resolves undefined when the
 * CLI isn't installed and throws a ProcessError when it failed.
 */
export async function trackerWrite(
	run: () => Promise<string | undefined>,
	cli: string,
): Promise<TrackerWrite> {
	try {
		const output = await run();
		return output === undefined
			? {kind: 'failed', detail: `${cli} is not installed`}
			: {kind: 'written'};
	} catch (error) {
		return {kind: 'failed', detail: sanitizeSubprocessError(error).message};
	}
}
