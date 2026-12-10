import {join} from 'node:path';
import {expect} from 'bun:test';
import {tmuxOn, tmuxTest} from '../test/helpers/tmux-test.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {runStatusTmux, statusTmuxArgs} from './program-status-monitor.ts';

tmuxTest(
	'a tab-separated listing reads the same with no UTF-8 locale, as under cron or env -i',
	async () => {
		const socket = join(tempDir('pappardelle-tmux-'), 's');
		const tmux = tmuxOn(socket);
		teardown(() => tmux('kill-server'));
		expect(tmux('new-session', '-d', '-s', 'agent', 'sleep 30').status).toBe(0);
		for (const name of ['LANG', 'LC_ALL', 'LC_CTYPE'])
			setTestEnv(name, undefined);

		const listing = await runStatusTmux(
			statusTmuxArgs(
				['list-sessions', '-F', '#{session_name}\t#{session_id}'],
				socket,
			),
		);

		expect(
			listing.status !== null && listing.stdout.trim().split('\t'),
		).toEqual(['agent', '$0']);
	},
);
