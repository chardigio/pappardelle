import fs from 'node:fs';
import path from 'node:path';
import {tempDir} from './temp-dir.ts';

/**
 * A `rex` whose `do` worker answers every request with an empty result and,
 * like the real one, runs until its stdin closes. It logs the server each
 * run was pointed at, `default` for none.
 */
export function stubRex(): {bin: string; servers: () => string[]} {
	const bin = tempDir('stub-rex-');
	const log = path.join(bin, 'servers');
	fs.writeFileSync(
		path.join(bin, 'rex'),
		[
			'#!/bin/sh',
			`if [ "$1" = -S ]; then echo "$2"; else echo default; fi >>'${log}'`,
			'while [ "$1" != do ]; do shift; done',
			'while IFS= read -r len; do',
			'  id=$(head -c "$len" | sed \'s/.*"id":\\([0-9]*\\).*/\\1/\')',
			'  printf \'{"id":%s,"ok":true,"result":{}}\\n\' "$id"',
			'done',
		].join('\n'),
		{mode: 0o755},
	);
	return {
		bin,
		servers: () =>
			fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
	};
}
