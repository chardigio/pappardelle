import {existsSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {stopProcessesNaming} from './processes.ts';
import {teardown} from './teardown.ts';
import {tempDir} from './temp-dir.ts';
import {until} from './wait.ts';

/**
 * Runs a program that writes 2 MB through `relay`, into a pipe not read before
 * `read` is called. The program gets to the end before that only if the
 * relay keeps what the pipe doesn't take.
 */
export function unreadOutput(
	relay: string[],
	env: Record<string, string> = {},
) {
	const dir = tempDir('unread-output-');
	const [started, written, reading] = ['started', 'written', 'reading'].map(
		name => path.join(dir, name),
	) as [string, string, string];
	const pipeline = Bun.spawn(
		[
			'/bin/sh',
			'-c',
			`"$@" | { until [ -e ${reading} ]; do sleep 0.05; done; cat >/dev/null; }`,
			'sh',
			...relay,
			'--',
			'/bin/sh',
			'-c',
			`touch ${started}; head -c 2000000 /dev/zero; touch ${written}`,
		],
		// A relay takes the end of its input for its terminal closing.
		{env: {...process.env, ...env}, stdin: 'pipe', stderr: 'ignore'},
	);
	teardown(async () => {
		pipeline.kill();
		await stopProcessesNaming(dir, 0);
	});
	return {
		started: async () =>
			until(() => existsSync(started), {
				what: 'the program to start',
				timeoutMs: 20_000,
			}),
		isAllWritten: () => existsSync(written),
		async read() {
			writeFileSync(reading, '');
			await until(() => existsSync(written), {
				what: 'the program to write the rest',
				timeoutMs: 10_000,
			});
		},
	};
}
