// `--internal-codex-daemon <worktree> <agent command> [--env K=V]...`: prints
// the args start-agent-session.sh adds to a Codex launch, or nothing.

// eslint-disable-next-line import-x/no-unassigned-import
import './resume-token.ts';
import {parseArgs} from 'node:util';
import {codexRemoteArgs} from './codex-daemon.ts';

const {values, positionals} = parseArgs({
	allowPositionals: true,
	options: {env: {type: 'string', multiple: true}},
});
const [worktree, command] = positionals;
if (worktree && command && positionals.length === 2) {
	const env = {...process.env};
	for (const entry of values.env ?? []) {
		const index = entry.indexOf('=');
		if (index > 0) env[entry.slice(0, index)] = entry.slice(index + 1);
	}

	const args = await codexRemoteArgs(command, worktree, env);
	if (args) console.log(args);
} else {
	console.error(
		'pappardelle --internal-codex-daemon: needs <worktree> <agent command>',
	);
	process.exitCode = 2;
}
