import {stripVTControlCharacters} from 'node:util';
import {expect, test} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import type {ShownPrompt} from './agent-prompts.ts';
import {parseAgentScreen} from './agent-screen.ts';
import {
	answersByApi,
	fitsScreen,
	mergePrompt,
	newestShown,
	promptFromScreen,
	screenReadings,
	type AskedQuestion,
	type PendingPrompt,
	type PromptSource,
} from './pending-prompt.ts';

function shown(name: string): ShownPrompt {
	const screen = parseAgentScreen(agentScreenFixture(name), new Date(0), {
		styled: true,
	});
	return {permission: screen.permission, question: screen.question};
}

type Approval = Extract<PendingPrompt, {kind: 'approval'}>;

const nothing: ShownPrompt = {permission: null, question: null};
const screen = (because: string): PromptSource => ({kind: 'screen', because});
const hook = (id: string): PromptSource => ({
	kind: 'structured',
	from: 'claude-hook',
	id,
});

function bash(command: string, cwd = '/Users/someone/project'): Approval {
	return {
		kind: 'approval',
		source: hook('toolu_bash'),
		tool: 'Bash',
		subagent: null,
		description: '',
		action: {kind: 'command', command, cwd, joined: null},
	};
}

function edit(file: string): Approval {
	return {
		kind: 'approval',
		source: hook('toolu_edit'),
		tool: 'Edit',
		subagent: null,
		description: '',
		action: {kind: 'files', files: [file], reading: false},
	};
}

// The AskUserQuestion call behind claude-341-ask-multi, from its transcript.
const reviewers: AskedQuestion = {
	header: 'Reviewers',
	question:
		'The STE-114 commit (03002f7e, shown in Hunk: provider-helpers.sh + its test) is ready for /bulk-review against upstream/main. Which reviewers should run?',
	options: [
		{label: 'Claude', description: "Claude Code's /code-review"},
		{label: 'Codex', description: "Codex's native review"},
		{label: 'Standards', description: 'Two-axis standards + spec review'},
	],
	multiSelect: true,
	other: true,
};
const effort: AskedQuestion = {
	header: 'Effort',
	question: 'Effort level for /code-review on this ~100-line change?',
	options: [
		{label: 'medium', description: 'Few high-confidence findings'},
		{label: 'high', description: 'More findings, some less certain'},
		{label: 'xhigh', description: 'Most thorough short of max'},
	],
	multiSelect: false,
	other: true,
};
const asked = (questions: AskedQuestion[]): PendingPrompt => ({
	kind: 'question',
	source: hook('toolu_ask'),
	questions,
});

test('the screen reads a command with no cwd, joined only where it may wrap', () => {
	expect(promptFromScreen(shown('claude-permission-multiline'), 'x')).toEqual({
		kind: 'approval',
		source: screen('x'),
		tool: 'Bash command',
		subagent: null,
		description: 'Remove old scratch directory and print done',
		action: {
			kind: 'command',
			command: 'SP=/tmp/q-sasrepro2/scratch\nrm -rf "$SP/old"\necho done',
			cwd: null,
			joined: null,
		},
	});

	const codex = shown('codex-permission-command');
	const wrapped = {
		...codex,
		permission: {
			...codex.permission!,
			command: 'git commit -m "a long\nmessage"',
		},
	};
	expect(promptFromScreen(wrapped, 'x')).toMatchObject({
		action: {
			kind: 'command',
			command: 'git commit -m "a long\nmessage"',
			joined: 'git commit -m "a long message"',
		},
	});
	const heredoc = {
		...codex,
		permission: {...codex.permission!, command: 'cat <<EOF\nhi\nEOF'},
	};
	expect(promptFromScreen(heredoc, 'x')).toMatchObject({
		action: {kind: 'command', joined: null},
	});
});

test('the screen reads the files of a Codex patch and of an agy file prompt', () => {
	expect(promptFromScreen(shown('codex-permission-patch'), 'x')).toMatchObject({
		tool: 'Codex edits',
		action: {
			kind: 'files',
			reading: false,
			files: [
				expect.stringMatching(/\/capture\/repo\/README\.md$/),
				expect.stringMatching(/\/capture\/repo\/greet\.js$/),
			],
		},
	});
	expect(
		promptFromScreen(shown('agy-permission-read-outside'), 'x'),
	).toMatchObject({
		tool: 'Read file',
		action: {kind: 'files', files: ['/etc/hostname'], reading: true},
	});
	expect(promptFromScreen(shown('agy-permission-edit'), 'x')).toMatchObject({
		tool: 'Create file',
		action: {
			kind: 'files',
			files: ['/tmp/q-agy-d/home/.worktrees/qagy-d/qa-b2/x.txt'],
			reading: false,
		},
	});
});

test("the screen can't read a Claude file prompt's path, a cut-off call or an MCP call's file", () => {
	expect(promptFromScreen(shown('claude-permission-edit'), 'x')).toMatchObject({
		tool: 'Edit file',
		action: {
			kind: 'unreadable',
			reason: "the file this prompt is for isn't known",
		},
	});
	expect(
		promptFromScreen(shown('claude-permission-cut-off'), 'x'),
	).toMatchObject({
		action: {
			kind: 'unreadable',
			reason:
				"the top of the prompt is off the screen, so the call can't be read",
		},
	});
	expect(
		promptFromScreen(shown('agy-permission-shell-truncated'), 'x'),
	).toMatchObject({
		action: {
			kind: 'unreadable',
			reason:
				"part of the command is hidden on screen, so the call can't be read",
		},
	});
	expect(promptFromScreen(shown('codex-mcp-approval'), 'x')).toMatchObject({
		tool: 'MCP',
		description: 'qaecho/echo_text',
		action: {kind: 'call', input: 'text: hello pappardelle'},
	});
});

test('the screen reads a plan approval and its plan file', () => {
	expect(promptFromScreen(shown('claude-341-plan-approval'), 'x')).toEqual({
		kind: 'plan_approval',
		source: screen('x'),
		planPath: null,
	});
});

test('the screen reads the open question, headed by the tab it shows', () => {
	expect(promptFromScreen(shown('claude-question-one'), 'x')).toEqual({
		kind: 'question',
		source: screen('x'),
		questions: [
			{
				header: 'Color',
				question: 'What is your favorite color?',
				options: [
					{label: 'Red', description: 'Red'},
					{label: 'Blue', description: 'Blue'},
					{label: 'Green', description: 'Green'},
				],
				multiSelect: false,
				other: true,
			},
		],
	});
	expect(promptFromScreen(shown('claude-341-ask-tab2'), 'x')).toMatchObject({
		questions: [
			{
				header: 'Effort',
				question: effort.question,
				options: [{label: 'medium'}, {label: 'high'}, {label: 'xhigh'}],
			},
		],
	});
	// Without styles a question tab doesn't say which it is.
	const plain = parseAgentScreen(
		stripVTControlCharacters(agentScreenFixture('claude-341-ask-tab2')),
		new Date(0),
		{styled: false},
	);
	expect(
		promptFromScreen({permission: null, question: plain.question}, 'x'),
	).toMatchObject({questions: [{header: '', question: effort.question}]});
	expect(promptFromScreen(shown('claude-341-ask-review'), 'x')).toEqual({
		kind: 'question',
		source: screen('x'),
		questions: [],
	});
	expect(promptFromScreen(nothing, 'x')).toBe(null);
});

const question = (header: string, text: string): AskedQuestion => ({
	header,
	question: text,
	options: [{label: 'Yes'}, {label: 'No'}],
	multiSelect: false,
	other: true,
});

test('recorded questions fit a dialog whose tabs Claude cut short or headed Submit', () => {
	const long = asked([
		question(
			'Configuration reload behaviour for partners',
			'Reload partners on config change?',
		),
		question('Ok', 'Is this ok?'),
		question('Viewer', 'Attach the viewer?'),
	]);
	expect(fitsScreen(long, shown('claude-353-ask-long-header-30'))).toBe(true);
	const other = asked([
		question('Cache policy for partners', 'Reload partners on config change?'),
		question('Ok', 'Is this ok?'),
		question('Viewer', 'Attach the viewer?'),
	]);
	expect(fitsScreen(other, shown('claude-353-ask-long-header-30'))).toBe(false);
	const submit = asked([
		question('Alpha', 'First paragraph here.\n\nSecond paragraph: pick alpha?'),
		question('Beta', 'Pick beta?'),
		question('Submit', 'Pick gamma?'),
		question('Delta', 'Pick delta?'),
	]);
	expect(fitsScreen(submit, shown('claude-353-ask-submit-tab-80'))).toBe(true);
});

test('a recorded command fits the screen however it wraps, and a cut-off one by the lines that show', () => {
	expect(
		fitsScreen(bash('touch x'), shown('claude-341-permission-bash-80')),
	).toBe(true);
	expect(
		fitsScreen(bash('touch y'), shown('claude-341-permission-bash-80')),
	).toBe(false);
	expect(
		fitsScreen(
			bash('rm -rf node_modules'),
			shown('codex-permission-command-narrow'),
		),
	).toBe(true);

	const report = [
		"cat > notes.md <<'EOF'",
		'# Notes',
		'The rail creates them.',
		'',
		'## Cleanup',
		'Killed the inner server (via -S), stub sleeps killed, temp homes and copies removed. Kept: this file and transcripts in scratch.',
		'',
		'## Notes',
		'- one',
		'- two',
		'- three',
		'EOF',
	].join('\n');
	expect(fitsScreen(bash(report), shown('claude-permission-cut-off'))).toBe(
		true,
	);
	expect(
		fitsScreen(
			bash(report.replace('- two', '- deux')),
			shown('claude-permission-cut-off'),
		),
	).toBe(false);

	const tall = Array.from(
		{length: 30},
		(_, index) => `printf ${index + 1} >> tall.txt`,
	).join('\n');
	expect(fitsScreen(bash(tall), shown('agy-permission-shell-truncated'))).toBe(
		true,
	);
	expect(
		fitsScreen(
			bash('printf 9 >> tall.txt'),
			shown('agy-permission-shell-truncated'),
		),
	).toBe(false);

	const commented = [
		'true',
		"echo '",
		...Array.from({length: 40}, (_, index) => `# line ${index}`),
		"'; echo ran >> ran.txt",
	].join('\n');
	const cut = shown('codex-179-permission-command-cut');
	expect(fitsScreen(bash(commented), cut)).toBe(true);
	expect(fitsScreen(bash(commented.replace('# line 9\n', '')), cut)).toBe(
		false,
	);
});

test("a line of an agy command that starts like Codex's mark for hidden lines is still part of it", () => {
	const text = agentScreenFixture('agy-permission-shell').replace(
		/^(\s*(?:\u001B\[[\d;]*m)*\s*)printf qa > qa\.txt(?!\))/m,
		'$1ls\n   [… 1 line]; rm -rf /srv',
	);
	const {permission, question} = parseAgentScreen(text, new Date(0), {
		styled: true,
	});
	expect(permission).toMatchObject({
		command: 'ls\n[… 1 line]; rm -rf /srv',
		cutOff: false,
	});
	expect(fitsScreen(bash('ls'), {permission, question})).toBe(false);
});

test('a recorded file call fits the prompt that names its file', () => {
	const greet = shown('claude-permission-edit');
	expect(fitsScreen(edit('/Users/someone/project/greet.js'), greet)).toBe(true);
	expect(fitsScreen(edit('/Users/someone/project/greet.ts'), greet)).toBe(
		false,
	);
	expect(fitsScreen(edit('/Users/someone/project/reet.js'), greet)).toBe(false);
	expect(
		fitsScreen(
			{
				...edit(
					'/tmp/claude-1000/-home-sddamico--worktrees-pappardelle-pappardelle-l4cy/3faba3cb-b7e7-44c2-b91f-6d5aef97dce5/scratchpad/capture/outside.txt',
				),
				tool: 'Read',
			},
			shown('claude-permission-read'),
		),
	).toBe(true);
	// A command naming the file is still a command's prompt.
	const bash = shown('claude-341-permission-bash-80');
	expect(
		fitsScreen(edit('/Users/someone/project/greet.js'), {
			...bash,
			permission: {...bash.permission!, command: 'cat greet.js'},
		}),
	).toBe(false);
});

test('a recorded file call fits a prompt that shows a whole path only when it is that path', () => {
	const capture =
		'/tmp/claude-1000/-home-sddamico--worktrees-pappardelle-pappardelle-l4cy/3faba3cb-b7e7-44c2-b91f-6d5aef97dce5/scratchpad/capture';
	const read = (file: string) => ({...edit(file), tool: 'Read'});
	expect(
		fitsScreen(
			read('/Users/someone/project/outside.txt'),
			shown('claude-permission-read'),
		),
	).toBe(false);
	expect(
		fitsScreen(
			read(`${capture}/repo/outside.txt`),
			shown('claude-permission-read'),
		),
	).toBe(false);
	const agyEdit = shown('agy-permission-edit');
	expect(
		fitsScreen(
			edit('/tmp/q-agy-d/home/.worktrees/qagy-d/qa-b2/x.txt'),
			agyEdit,
		),
	).toBe(true);
	expect(fitsScreen(edit('/Users/someone/project/x.txt'), agyEdit)).toBe(false);
	// A path from the cwd: a file of that name elsewhere isn't it.
	const relative: ShownPrompt = {
		...shown('claude-permission-edit'),
		permission: {
			...shown('claude-permission-edit').permission!,
			description: 'src/greet.js',
			question: 'Do you want to make this edit to src/greet.js?',
		},
	};
	expect(
		fitsScreen(edit('/Users/someone/project/src/greet.js'), relative),
	).toBe(true);
	expect(
		fitsScreen(edit('/Users/someone/project/lib/greet.js'), relative),
	).toBe(false);
});

test("a recorded tool call fits only a prompt that names its tool and its tool's server", () => {
	const mcp = (tool: string): Approval => ({
		kind: 'approval',
		source: hook('toolu_mcp'),
		tool,
		subagent: null,
		description: '',
		action: {kind: 'call', input: '{"text":"hi"}'},
	});
	const agy = shown('agy-permission-mcp');
	expect(fitsScreen(mcp('mcp__qastub__qa_echo'), agy)).toBe(true);
	expect(fitsScreen(mcp('mcp__qastub__qa_delete'), agy)).toBe(false);
	expect(fitsScreen(mcp('mcp__other__qa_echo'), agy)).toBe(false);
	const codex = shown('codex-mcp-approval');
	expect(fitsScreen(mcp('qaecho.echo_text'), codex)).toBe(true);
	expect(fitsScreen(mcp('qaecho.echo'), codex)).toBe(false);
	expect(fitsScreen(mcp('WebFetch'), codex)).toBe(false);
});

test('of the pending calls that fit the screen, the newest stands only when they all ask the same', () => {
	const greet = shown('claude-permission-edit');
	const at = (prompt: Approval, id: string, time: number) => ({
		prompt: {...prompt, source: hook(id)},
		at: time,
	});
	// Declined, then retried.
	expect(
		newestShown(
			[
				at(edit('/Users/someone/project/greet.js'), 'toolu_1', 2),
				at(edit('/Users/someone/project/greet.js'), 'toolu_2', 1),
			],
			greet,
		),
	).toMatchObject({kind: 'prompt', prompt: {source: {id: 'toolu_1'}}});
	expect(
		newestShown(
			[
				at(edit('/Users/someone/project/greet.js'), 'toolu_1', 1),
				at(edit('/Users/someone/project/lib/greet.js'), 'toolu_2', 2),
			],
			greet,
		),
	).toEqual({
		kind: 'unmatched',
		reason: 'more than one pending call fits the prompt on screen',
	});
	expect(
		newestShown(
			[
				at(edit('/Users/someone/project/greet.js'), 'toolu_1', 1),
				at(edit('/Users/someone/project/notes.md'), 'toolu_2', 2),
			],
			greet,
		),
	).toMatchObject({kind: 'prompt', prompt: {source: {id: 'toolu_1'}}});
});

test('a recorded tool call fits only a prompt the screen reads as a call', () => {
	const call: PendingPrompt = {
		kind: 'approval',
		source: {
			kind: 'structured',
			from: 'codex-daemon',
			id: 'turn/qaecho/echo_text',
		},
		tool: 'qaecho.echo_text',
		subagent: null,
		description: '',
		action: {kind: 'call', input: '{"text":"hello pappardelle"}'},
	};
	expect(fitsScreen(call, shown('codex-mcp-approval'))).toBe(true);
	expect(fitsScreen(call, shown('codex-permission-command'))).toBe(false);
	expect(fitsScreen(call, shown('claude-341-plan-approval'))).toBe(false);
});

test('a recorded question fits a dialog with its headers as tabs, on any page of it', () => {
	const prompt = asked([reviewers, effort]);
	expect(fitsScreen(prompt, shown('claude-341-ask-multi'))).toBe(true);
	expect(fitsScreen(prompt, shown('claude-341-ask-tab2'))).toBe(true);
	expect(fitsScreen(prompt, shown('claude-341-ask-review'))).toBe(true);
	// Another dialog under the same headers.
	expect(
		fitsScreen(
			asked([
				{...reviewers, question: 'Who reviews the docs?'},
				{...effort, question: 'How hard?'},
			]),
			shown('claude-341-ask-multi'),
		),
	).toBe(false);
	expect(fitsScreen(asked([reviewers]), shown('claude-341-ask-multi'))).toBe(
		false,
	);
	expect(fitsScreen(prompt, shown('claude-341-permission-bash-80'))).toBe(
		false,
	);
});

test('an agy question, drawn with no tabs, fits by its text', () => {
	const color: AskedQuestion = {
		header: '',
		question: 'Which color do you choose?',
		options: [{label: 'red'}, {label: 'green'}, {label: 'blue'}],
		multiSelect: false,
		other: true,
	};
	expect(fitsScreen(asked([color]), shown('agy-question'))).toBe(true);
	expect(
		fitsScreen(
			asked([{...color, question: 'Which shape?'}]),
			shown('agy-question'),
		),
	).toBe(false);
});

test('a plan approval fits only a plan approval dialog', () => {
	const plan: PendingPrompt = {
		kind: 'plan_approval',
		source: hook('toolu_plan'),
		planPath: '/Users/someone/.claude/plans/plan.md',
	};
	expect(fitsScreen(plan, shown('claude-341-plan-approval'))).toBe(true);
	expect(fitsScreen(plan, shown('claude-341-permission-bash-80'))).toBe(false);
});

test("the agent's record wins when it fits the screen, else the screen says why", () => {
	const view = shown('claude-341-permission-bash-80');
	const recorded = bash('touch x');
	expect(mergePrompt(view, {kind: 'prompt', prompt: recorded})).toEqual(
		recorded,
	);
	expect(
		mergePrompt(shown('claude-permission-subagent'), {
			kind: 'prompt',
			prompt: bash('cksum greet.js'),
		}),
	).toMatchObject({subagent: 'general-purpose', source: hook('toolu_bash')});
	expect(
		mergePrompt(view, {kind: 'prompt', prompt: bash('touch y')}),
	).toMatchObject({
		source: screen(
			"the prompt Claude's hook has pending isn't the one on screen",
		),
		tool: 'Bash command',
		action: {kind: 'command', command: 'touch x', cwd: null},
	});
	expect(mergePrompt(view, {kind: 'none'})).toMatchObject({
		source: screen('its agent has no prompt on record'),
	});
	expect(
		mergePrompt(view, {
			kind: 'unmatched',
			reason: 'no pending call is the one on screen',
		}),
	).toMatchObject({source: screen('no pending call is the one on screen')});
	expect(
		mergePrompt(view, {
			kind: 'unavailable',
			reason: "the Codex daemon isn't running",
		}),
	).toMatchObject({source: screen("the Codex daemon isn't running")});
});

test("the agent's record stands in for a prompt the screen didn't parse", () => {
	const recorded = bash('touch d.txt');
	expect(mergePrompt(nothing, {kind: 'prompt', prompt: recorded})).toBe(
		recorded,
	);
	expect(mergePrompt(nothing, {kind: 'none'})).toBe(null);
	expect(mergePrompt(nothing, {kind: 'unavailable', reason: 'x'})).toBe(null);
});

test('only prompts from a Codex daemon or an OpenCode server are answered by API', () => {
	const from = (source: PromptSource) => ({...bash('ls'), source});
	expect(
		answersByApi(from({kind: 'structured', from: 'codex-daemon', id: '1'})),
	).toBe(true);
	expect(
		answersByApi(from({kind: 'structured', from: 'opencode-api', id: '1'})),
	).toBe(true);
	expect(answersByApi(from(hook('1')))).toBe(false);
	expect(
		answersByApi(from({kind: 'structured', from: 'agy-hook', id: '1'})),
	).toBe(false);
	expect(answersByApi(from(screen('x')))).toBe(false);
});

test('a break the pane could have made is read as a break, a space and nothing', () => {
	const {permission} = shown('claude-permission-bash');
	const readings = (
		command: string,
		more: {width?: number; drawn?: string[]},
	) => screenReadings({...permission!, width: undefined, ...more, command});

	// A .. and a path segment, each split where the line ran out of room.
	expect(readings('rm -rf /tmp/q-a/.\n./../home', {width: 25})).toStrictEqual([
		'rm -rf /tmp/q-a/.\n./../home',
		'rm -rf /tmp/q-a/. ./../home',
		'rm -rf /tmp/q-a/../../home',
	]);
	expect(readings('rm -rf /tmp/q-a/lo\nng/x', {width: 20})).toContain(
		'rm -rf /tmp/q-a/long/x',
	);
	// Claude would have put a word this short on a line of its own.
	expect(readings('git push origin sd-x\nls', {width: 25})).toStrictEqual([
		'git push origin sd-x\nls',
		'git push origin sd-x ls',
	]);
	// A shell may run what comes before a heredoc with no end, so it is judged.
	expect(readings('cat <<EOF\nrm -rf /tmp/q-a/x', {width: 25})).toContain(
		'cat <<EOF\nrm -rf /tmp/q-a/x',
	);
	// bash runs the lines before one it can't read, and no more.
	expect(
		readings('echo pppppppp #\nrm -rf /tmp/q-a\n)', {width: 25}),
	).toContain('echo pppppppp #\nrm -rf /tmp/q-a');
	expect(readings('cat /tmp/q-a/log.txt\n| head', {width: 25})).toStrictEqual([
		'cat /tmp/q-a/log.txt',
		'cat /tmp/q-a/log.txt | head',
		'cat /tmp/q-a/log.txt| head',
	]);
	// There was room for the next word, so the command has this break.
	expect(readings('cd /tmp/q-a\nrm -rf x', {width: 80})).toStrictEqual([
		'cd /tmp/q-a\nrm -rf x',
	]);
	// With no width, the longest line says how much room there was at least.
	expect(readings('ls\ncat a-longer-line\nls', {})).toStrictEqual([
		'ls\ncat a-longer-line\nls',
		'ls\ncat a-longer-line ls',
		'ls\ncat a-longer-linels',
	]);
	// Codex's indent is taken off the command, but it took up room.
	expect(
		readings('a b\nccccccccccc', {drawn: ['  $ a b', '    ccccccccccc']}),
	).toHaveLength(3);
	expect(
		readings(Array.from({length: 9}, () => 'abc').join('\n'), {}),
	).toBeNull();
});
