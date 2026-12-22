import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';

function writeScript(filename: string, script: string) {
	execFileSync('shellcheck', ['-s', 'bash', '-'], {input: script});
	fs.writeFileSync(filename, script, {mode: 0o755});
}

for (const scenario of [
	{
		title: 'fresh workspace launches the agent once',
		fresh: true,
		resume: false,
	},
	{title: 'existing conversation resumes', fresh: false, resume: true},
	{
		title: 'missing conversation falls back to the prompt',
		fresh: false,
		resume: false,
	},
]) {
	test(scenario.title, () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-launch-'));
		teardown(() => fs.rmSync(root, {recursive: true, force: true}));
		const bin = path.join(root, 'bin');
		fs.mkdirSync(bin);
		const log = path.join(root, 'claude-args');
		// Execute the pane command synchronously, without a real tmux server or
		// interactive shell. The companion is configured as an empty shell.
		writeScript(
			path.join(bin, 'tmux'),
			`#!/bin/bash
case "$3" in
    has-session) exit 1 ;;
    new-session)
        while (( $# > 0 )); do
            if [[ "$1" == /bin/sh && "\${2:-}" == -c && "\${3:-}" == *'-ic'* ]]; then
                # A pane's command has a terminal.
                python3 -c 'import pty, sys; pty.spawn(sys.argv[1:])' /bin/bash -c "$6" < /dev/null
                exit
            fi
            shift
        done
        ;;
esac
`,
		);
		writeScript(
			path.join(bin, 'claude'),
			`#!/bin/bash
printf '%s\\n' "$*" >> "$CLAUDE_TEST_LOG"
if [[ "$*" == *--continue* ]]; then
    exit "$CLAUDE_TEST_RESUME_EXIT"
fi
`,
		);
		execFileSync(
			'bash',
			[
				path.resolve(import.meta.dirname, '../scripts/start-agent-session.sh'),
				'--issue-key',
				'TEST-123',
				'--repo-name',
				'test',
				'--worktree',
				root,
				'--agent-session',
				'agent-test-TEST-123',
				'--companion-session',
				'companion-test-TEST-123',
				'--legacy-agent-session',
				'claude-test-TEST-123',
				'--companion-command',
				'',
				'--init-cmd',
				'/do',
				'--agent-command',
				'claude',
				'--agent-is-claude',
				'true',
				'--agent-launch-flags',
				"--model 'claude-opus-5[1m]' --effort high",
				// idow passes no resume args for a newly created issue.
				'--agent-resume-args',
				scenario.fresh ? '' : '--continue',
			],
			{
				stdio: 'pipe',
				env: {
					...process.env,
					HOME: root,
					PATH: `${bin}:${process.env['PATH']!}`,
					PAPPARDELLE_TMUX_SOCKET: 'pappardelle_inner',
					CLAUDE_TEST_LOG: log,
					CLAUDE_TEST_RESUME_EXIT: scenario.resume ? '0' : '1',
				},
			},
		);
		const base = '--model claude-opus-5[1m] --effort high --name TEST-123';
		const expected = scenario.fresh
			? [`${base} /do TEST-123`]
			: scenario.resume
				? [`${base} --continue /do TEST-123`]
				: [`${base} --continue /do TEST-123`, `${base} /do TEST-123`];
		expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toStrictEqual(
			expected,
		);
	});
}
