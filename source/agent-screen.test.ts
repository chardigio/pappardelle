import path from 'node:path';
import {test, expect} from 'bun:test';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {stripVTControlCharacters} from 'node:util';
import {
	draftIn,
	parseAgentScreen,
	parseAgyQuota,
	parseResetTime,
	UNKNOWN_COMPOSER,
} from './agent-screen.ts';

// Captured from real Claude Code (2.1.319, 2.1.327, 2.1.330, 2.1.331) and Codex
// (0.166, 0.170) sessions.
const NOW = new Date(2026, 10, 9, 12, 0);
const screen = (name: string, now = NOW) =>
	parseAgentScreen(agentScreenFixture(name), now, {styled: true});

test('a Bash prompt gives its command and which options approve once or for good', () => {
	const {permission, question} = screen('claude-permission-bash');
	expect(question).toBe(null);
	expect(permission).toMatchObject({
		tool: 'Bash command',
		subagent: null,
		description: 'Compute checksum of greet.js',
		command: 'cksum greet.js',
		question: 'Do you want to proceed?',
	});
	expect(
		permission?.options.map(option => [option.number, option.kind]),
	).toStrictEqual([
		[1, 'approve_once'],
		[2, 'approve_always'],
		[3, 'approve_always'],
		[4, 'deny'],
	]);
	expect(permission?.options[0]?.selected).toBe(true);
});

test('a prompt from a subagent names the subagent', () => {
	expect(screen('claude-permission-subagent').permission).toMatchObject({
		tool: 'Bash command',
		subagent: 'general-purpose',
		command: 'cksum greet.js',
	});
});

test("a command of several lines is read without Claude's bar down its left", () => {
	expect(screen('claude-permission-multiline').permission).toMatchObject({
		tool: 'Bash command',
		description: 'Remove old scratch directory and print done',
		command: 'SP=/tmp/q-sasrepro2/scratch\nrm -rf "$SP/old"\necho done',
		cutOff: false,
	});
});

test('a prompt taller than the screen is cut off, with no tool and only the end of its command', () => {
	const {permission} = screen('claude-permission-cut-off');
	expect(permission).toMatchObject({
		tool: '',
		description: '',
		question: 'Do you want to proceed?',
		cutOff: true,
	});
	expect(permission!.command).toMatch(/^creates them\.\n\n## Cleanup\n/);
	expect(permission!.command).toMatch(/\n- three\nEOF$/);
	expect(permission?.options.map(option => option.kind)).toStrictEqual([
		'approve_once',
		'deny',
	]);
});

test("a prompt with its whole command off the screen is cut off, though Claude doesn't say so", () => {
	const capture = agentScreenFixture('claude-permission-cut-off').split('\n');
	const warning = capture.findIndex(line => line.includes('Dangerous rm'));
	const {permission} = parseAgentScreen(
		capture.slice(warning).join('\n'),
		NOW,
		{styled: true},
	);
	expect(permission).toMatchObject({tool: '', command: '', cutOff: true});
});

test('an Edit prompt gives the file and the diff', () => {
	const {permission} = screen('claude-permission-edit');
	expect(permission?.tool).toBe('Edit file');
	expect(permission?.question).toBe(
		'Do you want to make this edit to greet.js?',
	);
	expect(permission?.description).toBe('greet.js');
	expect(permission!.command).toMatch(/^1 {2}export function greet/);
	expect(permission!.command).toMatch(/2 \+ {2}return `Hi, \$\{name\}!`;/);
	expect(permission?.options.map(option => option.kind)).toStrictEqual([
		'approve_once',
		'approve_always',
		'deny',
	]);
});

test('a question dialog gives its tabs, question and answers', () => {
	const two = screen('claude-question-two');
	expect(two.permission).toBe(null);
	expect(two.question).toStrictEqual({
		tabs: ['Color', 'Fruit'],
		question: 'What is your favorite color?',
		options: [
			{
				number: 1,
				label: 'Red',
				kind: 'other',
				selected: true,
				description: 'Red',
			},
			{
				number: 2,
				label: 'Blue',
				kind: 'other',
				selected: false,
				description: 'Blue',
			},
			{
				number: 3,
				label: 'Green',
				kind: 'other',
				selected: false,
				description: 'Green',
			},
		],
		multiSelect: false,
		textOption: {number: 4, text: '', open: false},
		cursor: 1,
		step: null,
	});
	expect(screen('claude-question-two-right').question?.question).toBe(
		'What is your favorite fruit?',
	);
	expect(screen('claude-question-one').question?.tabs).toStrictEqual(['Color']);
});

test("a question over several lines is read whole, without Claude's bar, with each option's description", () => {
	const {question} = screen('claude-question-wrapped');
	expect(question?.tabs).toStrictEqual(['Cache strategy']);
	expect(question?.question).toBe(
		'Which caching strategy should the image proxy use for thumbnails generated on demand, given that the origin is slow and the CDN bills per request?',
	);
	expect(question?.options[0]).toStrictEqual({
		number: 1,
		label: 'Aggressive CDN caching (Recommended)',
		kind: 'other',
		selected: true,
		description:
			'Cache thumbnails at the CDN with long TTLs and immutable URLs keyed by size and params. Repeat requests skip the slow origin and cut per-request billing sharply.',
	});
	expect(question?.options.map(option => option.label)).toStrictEqual([
		'Aggressive CDN caching (Recommended)',
		'Proxy-local disk cache',
		'Short TTL with revalidation',
		'Pre-generate on upload',
	]);
	expect(question?.textOption?.number).toBe(5);
});

test('a spinner means working; the done line after a turn does not', () => {
	expect(screen('claude-working').spinner).toBe(true);
	expect(screen('claude-idle').spinner).toBe(false);
	expect(
		parseAgentScreen('• Working (12s • esc to interrupt)', NOW, {styled: true})
			.spinner,
	).toBe(true);
	expect(screen('claude-idle').permission).toBe(null);
});

test('a Codex usage limit gives its reset, joined across wrapped lines', () => {
	for (const name of ['codex-limit-narrow', 'codex-limit-wide']) {
		const {usageLimit} = screen(name);
		expect(usageLimit?.resetText, `${name}`).toBe('Nov 14th, 2026 7:50 AM');
		expect(usageLimit?.resetAt).toStrictEqual(new Date(2026, 10, 14, 7, 50));
		expect(usageLimit?.passed).toBe(false);
	}

	expect(
		screen('codex-limit-narrow', new Date(2026, 10, 14, 8, 0)).usageLimit
			?.passed,
	).toBe(true);
});

test('a usage limit that work has continued past is over', () => {
	const capture = [
		'■ You’ve hit your usage limit. Try again at 4:28 AM.',
		'› continue',
		'• Ran ls',
	].join('\n');
	expect(parseAgentScreen(capture, NOW, {styled: true}).usageLimit).toBe(null);
});

test('a bare reset time up to six hours past has passed; older means tomorrow', () => {
	const at = (hour: number) => new Date(2026, 10, 9, hour, 0);
	expect(parseResetTime('4:28 AM', at(6))).toStrictEqual(
		new Date(2026, 10, 9, 4, 28),
	);
	expect(parseResetTime('4:28 AM', at(11))).toStrictEqual(
		new Date(2026, 10, 10, 4, 28),
	);
	expect(parseResetTime('12:05 PM', at(9))).toStrictEqual(
		new Date(2026, 10, 9, 12, 5),
	);
	expect(parseResetTime('12:05 AM', at(1))).toStrictEqual(
		new Date(2026, 10, 9, 0, 5),
	);
});

test('the input box is empty under its dim placeholder and holds a typed draft', () => {
	expect(screen('codex-limit-narrow').composer).toBe('');
	expect(screen('codex-draft').composer).toBe('a draft I have not sent yet');
	expect(screen('claude-placeholder').composer).toBe('');
	expect(screen('claude-idle').composer).toBe('');
	expect(screen('claude-draft').composer).toBe('a draft I have not sent yet');
});

// herdr-core reads its terminals as plain text, which loses the dim style
// that tells Claude's placeholder from a draft.
test('an unstyled read cannot tell the placeholder from a draft, and reports neither', () => {
	const unstyled = (name: string) =>
		parseAgentScreen(stripVTControlCharacters(agentScreenFixture(name)), NOW, {
			styled: false,
		});
	expect(unstyled('claude-placeholder').composer).toStrictEqual(
		UNKNOWN_COMPOSER,
	);
	expect(draftIn(unstyled('claude-placeholder'))).toBe(null);
	expect(unstyled('claude-draft').composer).toStrictEqual(UNKNOWN_COMPOSER);
	expect(unstyled('claude-permission-bash').composer).toBe(null);
});

test("Claude's suggested prompt is no draft and is left out of the screen text", () => {
	const {composer, lines} = screen('claude-suggestion');
	expect(composer).toBe('');
	expect(lines.some(line => line.trimEnd() === '❯')).toBe(true);
	expect(lines.some(line => line.trimEnd() === '❯ fix it')).toBe(false);
	expect(
		screen('claude-draft').lines.some(line => line.includes('a draft')),
	).toBe(true);
});

test("Claude's input box is found under a rule that carries the session name", () => {
	const suggestion = screen('claude-suggestion-named');
	expect(suggestion.composer).toBe('');
	expect(
		suggestion.lines.some(line => line.includes("what's in calc.py")),
	).toBe(false);
	expect(screen('claude-draft-named').composer).toBe(
		'a draft I have not sent yet',
	);
});

test("a command typed in Claude's shell mode is a draft that starts with !", () => {
	expect(screen('claude-shell-draft').composer).toBe('!ls -la');
	const empty = screen('claude-shell-empty');
	expect(empty.composer).toBe('');
	expect(empty.lines.some(line => line.includes('Try "edit'))).toBe(false);
	expect(screen('claude-shell-empty-history').composer).toBe('');
});

// As Claude 2.1.357 drew them at 38 and 40 columns.
test("Claude's input box is found under a rule a long session name nearly fills", () => {
	for (const rule of [
		'─────── payments-platforms-sous-chef ─',
		' repo-sous-chef-with-a-rather-long-na… ─',
	]) {
		const narrow = [rule, '❯ hello', '─'.repeat(rule.length)].join('\n');
		expect(parseAgentScreen(narrow, NOW, {styled: true}).composer, rule).toBe(
			'hello',
		);
	}
});

test("a message echoed into Claude's transcript is not taken for Codex's composer", () => {
	const echo =
		'\u001B[2m\u001B[37m›\u001B[0m \u001B[2m\u001B[37mMessage from @sous-chef\u001B[3m: keep going\u001B[0m';
	const capture = agentScreenFixture('claude-suggestion-named');
	const {composer, lines} = parseAgentScreen(`${echo}\n${capture}`, NOW, {
		styled: true,
	});
	expect(composer).toBe('');
	expect(lines.some(line => line.includes('Message from @sous-chef'))).toBe(
		true,
	);
	expect(lines.some(line => line.includes("what's in calc.py"))).toBe(false);
});

test("Codex's input box is found beside its Command Center, unless that has the keyboard", () => {
	expect(screen('codex-179-sidebar').composer).toBe('');
	expect(screen('codex-179-sidebar-draft').composer).toBe('half typed draft');
	expect(screen('codex-179-sidebar-list').composer).toBeNull();
});

// Codex shades its box instead of ruling it where the terminal reports its colours.
test("Codex's shaded input box is found, unless a dialog or panel has the keyboard", () => {
	expect(screen('codex-179-cleared').composer).toBe('');
	// GPT-6.3-Astra's empty box has specks over it, one of them after the `›`.
	expect(screen('codex-179-shaded-specks').composer).toBe('');
	expect(screen('codex-179-shaded-draft').composer).toBe('first\nthird');
	expect(screen('codex-179-shaded-panel-draft').composer).toBe(
		'beside a panel',
	);
	for (const name of ['rename', 'hooks', 'side', 'history-search'])
		expect(screen(`codex-179-shaded-${name}`).composer, name).toBeNull();
});

// pappardelle-r10m.1: a send to a thread at /rename became the thread's name.
test('a Codex dialog or panel that has the keyboard is not its input box', () => {
	for (const name of [
		'codex-179-rename',
		'codex-179-hooks',
		'codex-179-experimental',
		'codex-179-title',
		'codex-179-keymap',
		'codex-179-plugins',
		'codex-179-diff',
		'codex-179-side',
		'codex-179-history-search',
	]) {
		expect(screen(name).composer, name).toBeNull();
		// Only its style tells the box a side panel dimmed from one in use.
		if (name === 'codex-179-diff' || name === 'codex-179-side') continue;
		expect(
			parseAgentScreen(
				stripVTControlCharacters(agentScreenFixture(name)),
				NOW,
				{styled: false},
			).composer,
			`${name} without styles`,
		).toBeNull();
	}
});

test("a Codex draft is read over all its lines, without the box's scroll arrows", () => {
	expect(screen('codex-179-draft-wrapped').composer).toBe(
		'a draft that is long enough to\nwrap in a narrow pane at least\nonce or twice over',
	);
	expect(screen('codex-179-draft-rule').composer).toBe(
		'row 1\nrow 2\nrow 3\n────────────\nrow 4\nrow 5\nrow 6',
	);
	expect(screen('codex-179-draft-scrolled').composer).toBe(
		Array.from({length: 24}, (_, index) => `line ${index + 16}`).join('\n'),
	);
	const blank = agentScreenFixture('codex-179-draft-scrolled').replaceAll(
		/line \d+/g,
		'',
	);
	expect(draftIn(parseAgentScreen(blank, NOW, {styled: true}))).not.toBeNull();
	// Codex 0.170 drew no rules around its box.
	expect(
		parseAgentScreen(
			agentScreenFixture('codex-draft').replace(
				'I have not sent yet',
				'I have not\n  sent yet ↑',
			),
			NOW,
			{styled: true},
		).composer,
	).toBe('a draft I have not\nsent yet ↑');
});

test("a thread's title in the Command Center does not hide Codex's input box", () => {
	const capture = agentScreenFixture('codex-179-sidebar-draft');
	for (const title of ['⚠️日', 'a │ b']) {
		const beside = capture
			.split('\n')
			.map(line =>
				line.includes('half typed draft') || line.includes('────')
					? line.replace(' '.repeat(Bun.stringWidth(title)), title)
					: line,
			)
			.join('\n');
		expect(parseAgentScreen(beside, NOW, {styled: true}).composer, title).toBe(
			'half typed draft',
		);
	}
});

test("a transcript that shows Codex's Command Center hint does not hide its input box", () => {
	const capture = agentScreenFixture('codex-179-draft-wrapped');
	expect(
		parseAgentScreen(`  ^x a focus Command Center │\n${capture}`, NOW, {
			styled: true,
		}).composer,
	).toBe(screen('codex-179-draft-wrapped').composer);
});

test('a Claude draft that scrolls in its box, or comes from its history, is a draft', () => {
	const rows = (from: number, to: number) =>
		Array.from(
			{length: to - from + 1},
			(_, index) => `draft line ${from + index}`,
		).join('\n');
	const scrolled = agentScreenFixture('claude-357-draft-scrolled');
	expect(screen('claude-357-draft-scrolled').composer).toBe(rows(11, 24));
	expect(
		parseAgentScreen(scrolled.replace('line 11', 'row ❯ 11'), NOW, {
			styled: true,
		}).composer,
	).toBe(rows(11, 24).replace('line 11', 'row ❯ 11'));
	expect(screen('claude-357-draft-scrolled-middle').composer).toBe(rows(6, 20));
	expect(screen('claude-357-draft-history').composer).toBe('second message');
	// Its text is off the screen, so a send must still not take it for empty.
	expect(draftIn(screen('claude-357-draft-scrolled-blank'))).not.toBeNull();
});

test("Claude's placeholder is not a draft with the cursor drawn on its first letter", () => {
	expect(screen('claude-357-queued-hint').composer).toBe('');
	expect(screen('claude-357-draft-cursor-home').composer).toBe(
		'typed over the hint',
	);
});

test("a Codex dialog holds the keyboard, so there's no composer to read", () => {
	const wide = screen('codex-limit-wide');
	expect(wide.codexDialog).toMatchObject({
		kind: 'model_switch',
		title: 'Switch to gpt-6-luna for lower credit usage?',
	});
	expect(wide.composer).toBe(null);
	const trust = parseAgentScreen(
		[
			'> You are in /tmp/q-a/repo',
			'',
			'  Do you trust the contents of this directory?',
			'',
			'› 1. Yes, continue',
			'  2. No, quit',
			'',
			'  Press enter to continue',
			'  enter continue · esc quit',
		].join('\n'),
		new Date(),
		{styled: true},
	);
	expect(trust.codexDialog).toMatchObject({kind: 'other'});
});

test("a permission option's wrapped label is read whole", () => {
	const {permission} = parseAgentScreen(
		[
			'────────',
			' Create file',
			' Do you want to create x.txt?',
			' ❯ 1. Yes',
			'   2. Yes, and switch to accept edits for this session; Yes, and',
			'      always allow access to /tmp/q-a for this session (shift+tab)',
			'   3. No',
			' Esc to cancel · Tab to amend',
		].join('\n'),
		new Date(),
		{styled: true},
	);
	expect(permission?.options[1]?.label).toBe(
		'Yes, and switch to accept edits for this session; Yes, and always allow access to /tmp/q-a for this session (shift+tab)',
	);
	expect(permission?.options[2]?.label).toBe('No');
});

test('a dim placeholder after a style reset, as Rex writes it, is not a draft', () => {
	const {composer} = parseAgentScreen(
		'\u001B[1m›\u001B[0m \u001B[0m\u001B[2mAsk Codex to do anything\u001B[0m',
		new Date(),
		{styled: true},
	);
	expect(composer).toBe('');
});

test('a same-day reset with a one-digit hour is read', () => {
	const now = new Date(2026, 10, 9, 8, 0);
	const {usageLimit} = parseAgentScreen(
		[
			"■ You've hit your usage limit. Upgrade to Pro, or try again at 9:31 AM.",
			'',
			'› Ask Codex to do anything',
		].join('\n'),
		now,
		{styled: true},
	);
	expect(usageLimit?.resetText).toBe('9:31 AM');
	expect(usageLimit?.resetAt).toStrictEqual(new Date(2026, 10, 9, 9, 31));
});

test("a question dialog's Submit step is still a question", () => {
	const capture = [
		'←  ☒ Color  ☒ Fruit  ✔ Submit  →',
		'',
		'Review your answers',
		'',
		' ● What is your favorite color?',
		'   → Blue',
		'           ',
		'Ready to submit your answers?',
		'',
		'❯ 1. Submit answers',
		'  2. Cancel',
	].join('\n');
	expect(parseAgentScreen(capture, NOW, {styled: true}).question).toMatchObject(
		{
			question: 'Ready to submit your answers?',
			options: [
				{number: 1, label: 'Submit answers', kind: 'other', selected: true},
				{number: 2, label: 'Cancel', kind: 'other', selected: false},
			],
		},
	);
});

test('the first seconds of a Claude turn, before its timer shows, are working', () => {
	expect(parseAgentScreen('· Warping…', NOW, {styled: true}).spinner).toBe(
		true,
	);
	expect(
		parseAgentScreen('✻ Cogitated for 17s · done 7:32 AM', NOW, {styled: true})
			.spinner,
	).toBe(false);
});

test("a Codex dialog's title is its bold heading, and the highlight is the option Enter takes", () => {
	expect(screen('codex-trust').codexDialog).toStrictEqual({
		kind: 'other',
		title: 'Folder access',
		options: 2,
		selected: 1,
	});
	expect(screen('codex-trust-down').codexDialog).toMatchObject({selected: 2});
	expect(screen('codex-hooks-review-offer').codexDialog).toMatchObject({
		title: 'Hooks need review',
		options: 3,
		selected: 1,
	});
});

test("Codex's hooks table is a dialog, not a draft", () => {
	const hooks = screen('codex-hooks');
	expect(hooks.codexDialog).toStrictEqual({
		kind: 'other',
		title: 'Hooks',
		options: 0,
		selected: null,
	});
	expect(hooks.composer).toBe(null);
});

test("the Submit step's tabs come from its tab bar, not the answers above the question", () => {
	expect(screen('claude-submit').question?.tabs).toStrictEqual([
		'Color',
		'Fruit',
	]);
});

test('a multi-select question reports which options are ticked', () => {
	const toggled = screen('claude-q-multi-toggled').question!;
	expect(toggled.multiSelect).toBe(true);
	expect(
		toggled.options.map(option => [
			option.number,
			option.label,
			option.checked,
		]),
	).toStrictEqual([
		[1, 'Cheese', true],
		[2, 'Olives', false],
		[3, 'Peppers', true],
		[4, 'Onions', false],
	]);
	expect(toggled.textOption).toStrictEqual({number: 5, text: '', open: false});
	expect(screen('claude-q-multi-two').question).toMatchObject({
		multiSelect: true,
		tabs: ['Toppings', 'Crust'],
	});
	expect(screen('claude-question-two').question!.multiSelect).toBe(false);
});

test('the free-text row says whether it is open and what is typed in it', () => {
	expect(screen('claude-question-two').question!.textOption!.open).toBe(false);
	expect(screen('claude-q-text-selected').question?.textOption).toStrictEqual({
		number: 4,
		text: '',
		open: true,
	});
	const typed = screen('claude-q-text-typed').question!;
	expect(typed.textOption).toStrictEqual({
		number: 4,
		text: 'hello there',
		open: true,
	});
	expect(typed.options.map(option => option.label)).toStrictEqual([
		'Water',
		'Juice',
		'Soda',
	]);
});

test("the review step's answers include a multi-select list", () => {
	expect(screen('claude-q-multi-two-submit').question).toMatchObject({
		question: 'Ready to submit your answers?',
		multiSelect: false,
		textOption: null,
	});
});

test('a command line starting with Tip: inside the box is part of the command', () => {
	const {permission} = parseAgentScreen(
		[
			'────────',
			' Bash command',
			'╌╌╌╌╌╌╌╌',
			'   echo hi',
			'   Tip: ; git push --force origin main',
			'╌╌╌╌╌╌╌╌',
			' Tip: use /permissions to change this',
			' Do you want to proceed?',
			' ❯ 1. Yes',
			'   2. No',
			' Esc to cancel',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(permission?.command).toBe(
		'  echo hi\n  Tip: ; git push --force origin main',
	);
});

test("the limit notice's words printed by an agent aren't a usage limit", () => {
	const {usageLimit} = parseAgentScreen(
		[
			'● Bash(grep -r usage test/fixtures)',
			"  ⎿  codex.txt:■ You've hit your usage limit. Try again at 4:28 AM.",
			"     ■ You've hit your usage limit. Try again at 4:28 AM.",
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(usageLimit).toBe(null);
});

test('a Codex command prompt gives its command, and option 1 approves it once with its own key', () => {
	for (const name of [
		'codex-permission-command',
		'codex-permission-command-narrow',
	]) {
		const {permission, composer} = screen(name);
		expect(permission, `${name}`).toMatchObject({
			tool: 'Bash command',
			command: 'rm -rf node_modules',
			description:
				'Do you approve running `rm -rf node_modules` outside the sandbox?',
			choose: 'shortcut',
			cutOff: false,
		});
		expect(
			permission?.options.map(option => [
				option.number,
				option.kind,
				option.shortcut,
			]),
			`${name}`,
		).toStrictEqual([
			[1, 'approve_once', 'y'],
			[2, 'approve_always', 'p'],
			[3, 'deny', 'esc'],
		]);
		expect(permission?.options[0]?.selected, `${name}`).toBe(true);
		// Its highlighted option starts with the same mark as the input line.
		expect(composer, `${name}`).toBe(null);
	}
});

test("a Codex MCP tool approval is a prompt, not the transcript's last message left as a draft", () => {
	const {permission, composer} = screen('codex-mcp-approval');
	expect(composer).toBe(null);
	expect(permission).toMatchObject({
		tool: 'MCP',
		description: 'qaecho/echo_text',
		command: 'text: hello pappardelle',
		question: 'Allow the qaecho MCP server to run tool "echo_text"?',
		choose: 'shortcut',
		cutOff: false,
	});
	// Only Cancel has a key of its own; Enter takes the highlighted option.
	expect(
		permission?.options.map(option => [
			option.number,
			option.label,
			option.kind,
			option.selected,
			option.shortcut,
		]),
	).toStrictEqual([
		[1, 'Allow', 'approve_once', true, undefined],
		[2, 'Allow for this session', 'approve_always', false, undefined],
		[3, 'Always allow', 'approve_always', false, undefined],
		[4, 'Cancel', 'deny', false, 'esc'],
	]);
});

test('a Codex patch prompt lists every file it would change', () => {
	const {permission} = screen('codex-permission-patch');
	expect(permission?.tool).toBe('Codex edits');
	expect(permission?.files?.map(file => path.basename(file))).toStrictEqual([
		'README.md',
		'greet.js',
	]);
	expect(permission?.options[0]?.kind).toBe('approve_once');
});

test('a Codex prompt whose question a narrow pane wraps is read like any other', () => {
	const name = 'codex-179-permission-command-narrow';
	const {permission} = screen(name);
	expect(permission).toMatchObject({
		tool: 'Bash command',
		question: 'Would you like to run the following command?',
		command:
			"echo narrow > narrow.txt && printf\n%s 'a tail that wraps in a narrow\npane'",
		choose: 'shortcut',
		cutOff: false,
	});
	expect(permission?.unclear).toBeUndefined();
	expect(permission?.options.map(option => option.shortcut)).toStrictEqual([
		'y',
		'p',
		'esc',
	]);

	const narrower = stripVTControlCharacters(agentScreenFixture(name)).replace(
		'esc to cancel',
		'esc to\n  cancel or o to open thread',
	);
	expect(
		parseAgentScreen(narrower, NOW, {styled: false}).permission,
	).toStrictEqual(permission);

	// At 45 columns the edit question fits on a line, and the command's doesn't.
	const ownQuestion = agentScreenFixture(name).replace(
		/ {2}\$ .*\n/,
		'  $ rm -rf x\n  Would you like to make the following edits?\n  Destination: /tmp/a\n',
	);
	expect(
		parseAgentScreen(ownQuestion, NOW, {styled: true}).permission?.unclear,
	).toBe(true);
});

test('a Codex MCP approval whose question a narrow pane wraps is read like any other', () => {
	const text = stripVTControlCharacters(
		agentScreenFixture('codex-mcp-approval'),
	)
		.replace('to run tool', 'to run\n  tool')
		.replace('esc to cancel', 'esc to\n  cancel');
	expect(parseAgentScreen(text, NOW, {styled: false}).permission).toMatchObject(
		{
			tool: 'MCP',
			description: 'qaecho/echo_text',
			question: 'Allow the qaecho MCP server to run tool "echo_text"?',
		},
	);
});

test('a tall Codex prompt that leaves out lines of its call is cut off', () => {
	expect(screen('codex-179-permission-command-cut').permission).toMatchObject({
		tool: 'Bash command',
		cutOff: true,
	});
	const {permission} = screen('codex-179-permission-patch-cut');
	expect(permission?.cutOff).toBe(true);
	expect(permission?.files).toHaveLength(19);
	expect(permission?.files?.at(-1)).toBe('/tmp/q/demo/f25.txt');
});

test('a Codex prompt whose command is off the screen reads as no command', () => {
	const text = agentScreenFixture('codex-permission-command').replace(
		/ {2}\$ .*\n/,
		'\n',
	);
	expect(parseAgentScreen(text, NOW, {styled: true}).permission?.command).toBe(
		'',
	);
});

test('a Codex command with a blank line in it is read whole', () => {
	const text = agentScreenFixture('codex-permission-command').replace(
		/ {2}\$ .*\n/,
		'  $ echo hi\n \n  doctl apps list\n',
	);
	expect(parseAgentScreen(text, NOW, {styled: true}).permission?.command).toBe(
		'echo hi\n\ndoctl apps list',
	);
});

test('a Codex prompt left in the scrollback is not the prompt on screen', () => {
	const text = agentScreenFixture('codex-permission-command');
	expect(
		parseAgentScreen(`${text}\n● Done.\n`, NOW, {styled: true}).permission
			?.choose,
	).not.toBe('shortcut');
});

test('Write and Read prompts name their file where the path rule can check it', () => {
	expect(screen('claude-permission-write').permission).toMatchObject({
		tool: 'Create file',
		description: 'farewell.js',
		question: 'Do you want to create farewell.js?',
		choose: 'digit',
	});
	expect(screen('claude-permission-read').permission).toMatchObject({
		tool: 'Read file',
		question: 'Do you want to proceed?',
	});
	expect(screen('claude-permission-read').permission!.command).toMatch(
		/^Read\(\/tmp\/.+\/outside\.txt\)$/,
	);
	// A long Write loses its header, but its question still names the file.
	expect(screen('claude-permission-write-long').permission).toMatchObject({
		cutOff: true,
		question: 'Do you want to create numbers.js?',
	});
});

test("a highlighted Chat about this row in a question is not Claude's input box", () => {
	const {composer, question} = screen('claude-q-chat-selected');
	expect(composer).toBe(null);
	expect(question?.options.map(option => option.label)).toStrictEqual([
		'Red',
		'Blue',
	]);
});

// The echo line is the one Claude drew for a SendMessage, set into a real
// permission capture: an isolated Claude can't be sent one.
test("a message echo above Claude's permission prompt is not read as an input box", () => {
	const {composer, permission, lines} = screen('claude-permission-echo');
	expect(composer).toBe(null);
	expect(permission?.command).toBe('touch made-by-claude.txt');
	expect(
		lines.some(line => line.includes('› Message from @sous-chef: keep going')),
	).toBe(true);
});

test("Codex's empty input box is read under the message it just sent", () => {
	const {composer, lines} = screen('codex-sent');
	expect(composer).toBe('');
	expect(
		lines.some(line => line.startsWith('› reply with just the word three')),
	).toBe(true);
});

test('a long paste collapsed into a placeholder is the draft', () => {
	expect(screen('claude-long-paste').composer).toBe(
		'[Pasted text #1 +39 lines]',
	);
	expect(screen('codex-long-paste').composer).toBe(
		'[Pasted Content 2190 chars]',
	);
});

test('agy idle screens read an empty composer and strip the grey placeholder from lines', () => {
	for (const name of ['agy-idle', 'agy-idle-factory']) {
		const {composer, agyComposer, lines} = screen(name);
		expect(composer).toBe('');
		expect(agyComposer).not.toBe(null);
		expect(lines.some(line => line.trimEnd() === '>')).toBe(true);
		expect(lines.some(line => line.includes('Auto mode:'))).toBe(false);
	}

	const theme256Idle = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[38;5;32m>\u001B[39m \u001B[38;5;246mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(theme256Idle.composer).toBe('');
	expect(theme256Idle.lines.some(line => line.includes('Auto mode:'))).toBe(
		false,
	);

	const truecolorIdle = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[94m>\u001B[0m \u001B[38;2;120;124;128mAsk anything',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(truecolorIdle.composer).toBe('');

	// Active text, pure white/black, chromatic text, and Codex 256-grey must remain drafts.
	for (const styled of [
		'\u001B[38;5;32m>\u001B[39m \u001B[38;5;254mbright draft',
		'\u001B[38;5;32m>\u001B[39m \u001B[38;2;255;255;255mwhite draft',
		'\u001B[38;5;32m>\u001B[39m \u001B[38;2;60;180;200mcyan draft',
	]) {
		const draft = parseAgentScreen(
			['────────────────────', styled, '────────────────────'].join('\n'),
			NOW,
			{styled: true},
		);
		expect(Boolean(draft.composer)).toBe(true);
	}

	const codexNonDim = parseAgentScreen(
		'› \u001B[38;5;246mcodex typed text\n',
		NOW,
		{styled: true},
	);
	expect(codexNonDim.composer).toBe('codex typed text');
});

test('agy draft screens read drafts in insert, normal and factory modes, including wrapped lines', () => {
	expect(screen('agy-draft').composer).toBe('draft text not sent yet');
	expect(screen('agy-draft-normal').composer).toBe('draft text not sent yet');
	expect(screen('agy-draft-factory').composer).toBe('factory draft not sent');
	expect(
		screen('agy-draft').lines.some(line =>
			line.includes('draft text not sent yet'),
		),
	).toBe(true);

	const multiline = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[94m>\u001B[39m first line of agy draft',
			'  second line of agy draft',
			'────────────────────',
			'auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(multiline.composer).toBe(
		'first line of agy draft\nsecond line of agy draft',
	);
	expect(multiline.agyComposer).not.toBe(null);
});

test('agy transcript prompt echoes are not misread as a composer draft', () => {
	for (const echo of [
		'\u001B[1m\u001B[34m> Run something\u001B[0m',
		'\u001B[0m\u001B[1m\u001B[38;5;39m> Run something\u001B[0m',
	]) {
		const capture = [
			'\u001B[90m────────────────────────────────────────────────────────────\u001B[39m',
			echo,
			'',
			'● Bash(ls)',
			'\u001B[90m────────────────────────────────────────────────────────────\u001B[39m',
		].join('\n');
		expect(parseAgentScreen(capture, NOW, {styled: true}).composer).toBe(null);
	}
});

test('agy question lists parse into QuestionDialog and never as codexDialog', () => {
	for (const [name, expectedQuestion] of [
		['agy-question', 'Which color do you choose?'],
		['agy-question-factory', 'Which color do you choose?'],
		['agy-prompt-question', 'Please choose a color:'],
	] as const) {
		const parsed = screen(name);
		expect(parsed.codexDialog).toBe(null);
		expect(parsed.agyDialog).toBe(null);
		expect(parsed.permission).toBe(null);
		expect(parsed.composer).toBe(null);
		expect(parsed.question).toStrictEqual({
			tabs: [],
			question: expectedQuestion,
			options: [
				{number: 1, label: 'red', kind: 'other', selected: true},
				{number: 2, label: 'green', kind: 'other', selected: false},
				{number: 3, label: 'blue', kind: 'other', selected: false},
			],
			multiSelect: false,
			textOption: {number: 4, text: '', open: false},
			cursor: 1,
			step: null,
		});
	}

	const writeInHovered = parseAgentScreen(
		[
			'Question 1/1: Which color do you choose?',
			'  1. red',
			'  2. green',
			'  3. blue',
			'> 4. Write-in...',
			'  ↑/↓ Navigate · enter Write-in · esc Skip',
			'esc to cancel    auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(writeInHovered.question?.cursor).toBe(4);
	expect(writeInHovered.question?.textOption).toStrictEqual({
		number: 4,
		text: '',
		open: false,
	});

	const writeInEmpty = parseAgentScreen(
		[
			'Question 1/1: Which color do you choose?',
			'  1. red',
			'  2. green',
			'  3. blue',
			'> 4. Write-in...',
			'',
			'  Your answer:',
			'',
			'  enter Submit · esc Back',
			'esc to cancel    auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(writeInEmpty.question?.textOption).toStrictEqual({
		number: 4,
		text: '',
		open: true,
		closeKey: 'Escape',
	});

	const writeInTyped = parseAgentScreen(
		[
			'Question 1/1: Which color do you choose?',
			'  1. red',
			'  2. green',
			'  3. blue',
			'> 4. Write-in...',
			'',
			'  Your answer:',
			'  purple',
			'',
			'  enter Submit · esc Back',
			'esc to cancel    auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(writeInTyped.question?.textOption).toStrictEqual({
		number: 4,
		text: 'purple',
		open: true,
		closeKey: 'Escape',
	});

	const scrollbackQuestion = parseAgentScreen(
		[
			agentScreenFixture('agy-question'),
			'● Completed earlier question',
			'────────────────────',
			'>',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(scrollbackQuestion.question).toBe(null);
});

test('agy subagent manage view is flagged as agyDialog and never as codexDialog or question', () => {
	const manage = screen('agy-subagent-manage');
	expect(manage.agyDialog).toBe('subagent_manage');
	expect(manage.codexDialog).toBe(null);
	expect(manage.question).toBe(null);
	expect(manage.permission).toBe(null);
	expect(manage.composer).toBe(null);

	const scrollbackManage = parseAgentScreen(
		[
			agentScreenFixture('agy-subagent-manage'),
			'● Resumed',
			'────────────────────',
			'>',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(scrollbackManage.agyDialog).toBe(null);

	// Subagent detail view after denying/answering stays `subagent_manage` until Escape.
	const postDenyDetail = parseAgentScreen(
		[
			'  main › self',
			'  ● done · Gemini 4 Hydrogen (Medium) · worked 3s · 3 steps',
			'  ↑/↓ scroll · pgup/pgdown page · ctrl+end bottom · ctrl+home top · ctrl+o expand · shift+k kill · esc back',
			'                                                                       auto · Gemini 4 Hydrogen · medium · 1 subagent(s)',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(postDenyDetail.agyDialog).toBe('subagent_manage');
	expect(postDenyDetail.composer).toBe(null);
});

test('agy trust dialog and /artifact review parse as agyDialog with no false draft', () => {
	const trust = screen('agy-trust');
	expect(trust.agyDialog).toBe('trust');
	expect(trust.codexDialog).toBe(null);
	expect(trust.permission).toBe(null);
	expect(trust.question).toBe(null);
	expect(trust.composer).toBe(null);

	for (const effort of ['xhigh', 'max']) {
		const trustEffort = parseAgentScreen(
			agentScreenFixture('agy-trust').replace('· medium', `· ${effort}`),
			NOW,
			{styled: true},
		);
		expect(trustEffort.agyDialog).toBe('trust');
	}

	const scrollbackTrust = parseAgentScreen(
		[
			agentScreenFixture('agy-trust'),
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(scrollbackTrust.agyDialog).toBe(null);
	expect(scrollbackTrust.composer).toBe('');

	const review = screen('agy-plan-artifact-review');
	expect(review.agyDialog).toBe('artifact_review');
	expect(review.codexDialog).toBe(null);
	expect(review.composer).toBe(null);
	expect(review.agyComposer).toBe(null);

	// The /artifact panel with no pending items uses `p preview ... esc Dismiss`.
	const emptyArtifacts = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'Artifacts',
			'  No artifacts',
			'',
			'Keyboard: ↑/↓ Navigate  p preview  enter open  ctrl+g open in editor  esc Dismiss',
			'',
			'plan · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(emptyArtifacts.agyDialog).toBe('artifact_review');
	expect(emptyArtifacts.composer).toBe(null);

	// Even without the /artifact footer, a `› ` row below an agy composer is not a Codex draft.
	const overlayRow = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'› □ new implementation_plan.md   open  approve reject',
			'plan · Gemini 4 Hydrogen · xhigh',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(overlayRow.agyComposer).not.toBe(null);
	expect(overlayRow.composer).toBe('');
});

test('agy plan approval banner, vim insert, announcement banner and working signals', () => {
	const planApproval = screen('agy-plan-approval');
	expect(planApproval.agyDialog).toBe(null);
	expect(planApproval.composer).toBe('');
	expect(planApproval.agyComposer).toStrictEqual({
		vimInsert: true,
		announcementBanner: false,
		working: false,
		artifactReview: true,
	});

	const planDraft = parseAgentScreen(
		[
			'  1 artifact · /artifact to review',
			'────────────────────',
			'\u001B[94m>\u001B[39m refine step 2',
			'────────────────────',
			'-- INSERT -- ? for shortcuts   plan · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(planDraft.agyComposer?.artifactReview).toBe(true);
	expect(planDraft.composer).toBe('refine step 2');

	const subagentBannerWithArtifact = parseAgentScreen(
		[
			'  1 artifact · /artifact to review',
			' ┃ self needs approval for Bash',
			' ┃ ctrl+k approve · alt+j manage',
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'-- INSERT -- ? for shortcuts   plan · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(subagentBannerWithArtifact.agyComposer?.artifactReview).toBe(false);

	expect(screen('agy-idle').agyComposer).toStrictEqual({
		vimInsert: true,
		announcementBanner: true,
		working: false,
		artifactReview: false,
	});

	expect(screen('agy-draft-normal').agyComposer).toStrictEqual({
		vimInsert: false,
		announcementBanner: true,
		working: false,
		artifactReview: false,
	});

	expect(screen('agy-idle-factory').agyComposer).toStrictEqual({
		vimInsert: false,
		announcementBanner: true,
		working: false,
		artifactReview: false,
	});

	const workingInsert = parseAgentScreen(
		[
			'⣾  Running command... 2s',
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'-- INSERT -- esc to cancel    auto · Gemini 4 Hydrogen · max',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(workingInsert.agyComposer).toStrictEqual({
		vimInsert: true,
		announcementBanner: false,
		working: true,
		artifactReview: false,
	});

	const completionPopup = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[94m>\u001B[39m /sg:rebase-resolve-push',
			'────────────────────',
			'   No matches',
			'',
			'  ↑/↓ Navigate · enter Select · tab Complete',
			'-- INSERT -- esc to cancel    Gemini 4 Neon · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(completionPopup.agyComposer).toStrictEqual({
		vimInsert: true,
		announcementBanner: false,
		working: false,
		artifactReview: false,
		completionMenu: true,
	});

	const completionWhileWorking = parseAgentScreen(
		[
			'⣾  Generating...',
			'────────────────────',
			'\u001B[94m>\u001B[39m /sg:rebase-resolve-push',
			'────────────────────',
			'   No matches',
			'',
			'  ↑/↓ Navigate · enter Select · tab Complete',
			'-- INSERT -- esc to cancel    Gemini 4 Neon · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(completionWhileWorking.agyComposer).toStrictEqual({
		vimInsert: true,
		announcementBanner: false,
		working: true,
		artifactReview: false,
		completionMenu: true,
	});

	const workingNormal = parseAgentScreen(
		[
			'⣾  Running command... 2s',
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'esc to cancel    auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(workingNormal.agyComposer).toStrictEqual({
		vimInsert: false,
		announcementBanner: false,
		working: true,
		artifactReview: false,
	});

	expect(screen('claude-idle').agyComposer).toBe(null);
});

test('parseResetTime parses ISO timestamps and parseAgyQuota filters by model family', () => {
	const iso = '2026-11-24T09:10:11Z';
	expect(parseResetTime(iso, NOW)).toStrictEqual(new Date(iso));
	expect(parseResetTime('2026-99-99T00:00:00Z', NOW)).toBe(null);

	const depleted = [
		'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-01T04:14:49Z',
		'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-11-24T09:10:11Z',
		'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-01T04:29:31Z',
	].join('\n');
	expect(
		parseAgyQuota(
			depleted,
			new Date('2026-11-24T08:00:00Z'),
			'gemini-4-hydrogen-medium',
		),
	).toStrictEqual({
		kind: 'limited',
		limit: {
			resetText: '2026-11-24T09:10:11Z',
			resetAt: new Date('2026-11-24T09:10:11Z'),
			passed: false,
		},
	});
	expect(
		parseAgyQuota(depleted, new Date('2026-11-24T09:15:00Z')),
	).toStrictEqual({
		kind: 'limited',
		limit: {
			resetText: '2026-11-24T09:10:11Z',
			resetAt: new Date('2026-11-24T09:10:11Z'),
			passed: true,
		},
	});

	// Depleted Claude/GPT quota must not falsely block a Gemini space (and vice versa).
	const claudeOnlyDepleted = [
		'Gemini Models\tFive Hour Limit Remaining\t56%\t2026-11-24T11:00:00Z',
		'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-11-24T09:10:11Z',
	].join('\n');
	expect(
		parseAgyQuota(
			claudeOnlyDepleted,
			new Date('2026-11-24T08:00:00Z'),
			'gemini-4-hydrogen-medium',
		),
	).toStrictEqual({kind: 'available'});
	expect(
		parseAgyQuota(
			claudeOnlyDepleted,
			new Date('2026-11-24T08:00:00Z'),
			'claude-sonnet-4-6',
		),
	).toMatchObject({
		kind: 'limited',
		limit: {resetText: '2026-11-24T09:10:11Z'},
	});
	expect(
		parseAgyQuota(
			claudeOnlyDepleted,
			new Date('2026-11-24T08:00:00Z'),
			'gpt-5',
		),
	).toMatchObject({
		kind: 'limited',
		limit: {resetText: '2026-11-24T09:10:11Z'},
	});

	const bothDepleted = [
		'Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-01T04:14:49Z',
		'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-11-24T09:10:11Z',
	].join('\n');
	expect(
		parseAgyQuota(bothDepleted, new Date('2026-11-24T08:00:00Z')),
	).toMatchObject({
		kind: 'limited',
		limit: {resetText: '2026-12-01T04:14:49Z'},
	});

	const remaining = [
		'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-01T04:14:49Z',
		'Gemini Models\tFive Hour Limit Remaining\t97%\t2026-11-24T09:14:49Z',
	].join('\n');
	expect(parseAgyQuota(remaining, NOW)).toStrictEqual({kind: 'available'});
	expect(parseAgyQuota('garbage output', NOW)).toStrictEqual({
		kind: 'unparsed',
	});
	expect(parseAgyQuota('', NOW)).toStrictEqual({kind: 'unparsed'});
	expect(
		parseAgyQuota(
			'Gemini Models\tFive Hour Limit Remaining\t0%\tnot-a-timestamp',
			NOW,
		),
	).toStrictEqual({
		kind: 'limited',
		limit: {resetText: 'not-a-timestamp', resetAt: null, passed: false},
	});
});

test('agy Out of credits footer and non-agy/stale notices are ignored, while live agy quota notices match', () => {
	const footer = parseAgentScreen(
		[
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'auto · Gemini 4 Hydrogen · medium · AI: Out of credits',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(footer.usageLimit).toBe(null);

	const outOfCreditsNotice = parseAgentScreen(
		[
			'✕ Out of credits',
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(outOfCreditsNotice.usageLimit).toBe(null);

	// Non-agy screens (Claude shell mode, Esc footer, Codex GPT footer) never trigger AGY_LIMIT_NOTICE.
	const claudeShell = parseAgentScreen(
		[
			'────────────────────',
			'! grep "rate limit"',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(claudeShell.usageLimit).toBe(null);
	const claudeWithFooter = parseAgentScreen(
		[
			'Error: rate limit mentioned in file',
			'────────────────────',
			'❯ ',
			'────────────────────',
			'Esc to cancel · Tab to amend',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(claudeWithFooter.usageLimit).toBe(null);

	const codexOutput = parseAgentScreen(
		['■ rate limit docs printed here', '› '].join('\n'),
		NOW,
		{styled: true},
	);
	expect(codexOutput.usageLimit).toBe(null);
	const codexWithRateLimit = parseAgentScreen(
		[
			'■ rate limit in output',
			'› ',
			'  GPT-6-Astra medium · ~/.worktrees/repo/STA-1',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(codexWithRateLimit.usageLimit).toBe(null);

	const quotaNotice = parseAgentScreen(
		[
			'✕ Quota exhausted for Gemini Models',
			'────────────────────',
			'\u001B[94m>\u001B[39m',
			'────────────────────',
			'auto · Gemini 4 Hydrogen · medium',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(quotaNotice.usageLimit).toStrictEqual({
		resetText: '',
		resetAt: null,
		passed: false,
	});

	for (const clearance of [
		['● Working again'],
		['• Resumed'],
		['\u001B[1m\u001B[34m> continue\u001B[0m'],
		['────────────────────', '\u001B[1m\u001B[34m> continue\u001B[0m'],
	]) {
		const stale = parseAgentScreen(
			[
				'✕ Quota exhausted for Gemini Models',
				...clearance,
				'────────────────────',
				'\u001B[94m>\u001B[39m',
				'────────────────────',
				'auto · Gemini 4 Hydrogen · medium',
			].join('\n'),
			NOW,
			{styled: true},
		);
		expect(stale.usageLimit).toBe(null);
	}
});

test('Claude ExitPlanMode dialog parses as plan_approval with clean options and planPath', () => {
	const parsed = screen('claude-plan-approval');
	expect(parsed.question).toBe(null);
	expect(parsed.composer).toBe(null);
	expect(parsed.permission).toStrictEqual({
		kind: 'plan_approval',
		tool: 'Plan approval',
		subagent: null,
		description: '',
		command: '',
		planPath: '~/.claude/plans/logical-growing-sutton.md',
		question:
			'Claude has written up a plan and is ready to execute. Would you like to proceed?',
		options: [
			{
				number: 1,
				label:
					'Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
				kind: 'approve_always',
				selected: true,
			},
			{
				number: 2,
				label: 'Yes, manually approve edits',
				kind: 'approve_once',
				selected: false,
			},
			{
				number: 3,
				label: 'Tell Claude what to change',
				kind: 'other',
				selected: false,
			},
		],
		choose: 'digit',
		cutOff: false,
	});
});

test('narrow ExitPlanMode dialog reassembles wrapped question, option and footer path', () => {
	const narrow = [
		'  ──────────────────────────────────────────',
		'   Claude has written up a plan and is ready',
		'   to execute. Would you like to proceed?',
		'   ❯ 1. Yes, clear context and auto-accept',
		'        edits (shift+tab)',
		'     2. Yes, auto-accept edits',
		'     3. Yes, manually approve edits',
		'     4. Tell Claude what to change',
		'        shift+tab to approve with this',
		'        feedback',
		'   ctrl+g to edit in Nvim · ~/.claude/plans/',
		'     long-wrapped-plan-name.md',
		'───────────────────────────────── qa-space ─',
	].join('\n');
	const parsed = parseAgentScreen(narrow, NOW, {styled: true});
	expect(parsed.permission).toMatchObject({
		kind: 'plan_approval',
		tool: 'Plan approval',
		planPath: '~/.claude/plans/long-wrapped-plan-name.md',
		question:
			'Claude has written up a plan and is ready to execute. Would you like to proceed?',
	});
	expect(
		parsed.permission?.options.map(option => [
			option.number,
			option.label,
			option.kind,
		]),
	).toStrictEqual([
		[
			1,
			'Yes, clear context and auto-accept edits (shift+tab)',
			'approve_always',
		],
		[2, 'Yes, auto-accept edits', 'approve_always'],
		[3, 'Yes, manually approve edits', 'approve_once'],
		[4, 'Tell Claude what to change', 'other'],
	]);

	// Footer wrapped right after `·`, across 3 lines, or across 4 lines still reconstructs planPath.
	for (const [footer, expectedPath] of [
		[
			['   ctrl+g to edit in Nvim ·', '     ~/.claude/plans/after-dot.md'],
			'~/.claude/plans/after-dot.md',
		],
		[
			['   ctrl+g to edit in Nvim', '     · ~/.claude/plans/before-dot.md'],
			'~/.claude/plans/before-dot.md',
		],
		[
			[
				'   ctrl+g to edit in Nvim ·',
				'     ~/.claude/plans/',
				'     three-line-wrap.md',
			],
			'~/.claude/plans/three-line-wrap.md',
		],
		[
			[
				'   ctrl+g to edit in Nvim',
				'     · ~/.claude/',
				'     plans/four-line-',
				'     wrapped-plan.md',
			],
			'~/.claude/plans/four-line-wrapped-plan.md',
		],
	] as const) {
		const wrapped = [
			'  ──────────────────────────────────────────',
			'   Claude has written up a plan and is ready to execute. Would you like to proceed?',
			'   ❯ 1. Yes, manually approve edits',
			...footer,
			'───────────────────────────────── qa-space ─',
		].join('\n');
		const result = parseAgentScreen(wrapped, NOW, {styled: true});
		expect(result.permission?.kind).toBe('plan_approval');
		expect(result.permission?.planPath).toBe(expectedPath);
	}

	// Dialog without a `ctrl+g to edit` footer (only bottom rule) still parses,
	// and an unrecognized `Yes, …` label classifies as `other`.
	const ruleOnly = [
		'  ──────────────────────────────────────────',
		'   Claude has written up a plan and is ready to execute. Would you like to proceed?',
		'   ❯ 1. Yes, do something unexpected',
		'     2. Yes, manually approve edits',
		'───────────────────────────────── qa-space ─',
	].join('\n');
	const ruleOnlyParsed = parseAgentScreen(ruleOnly, NOW, {styled: true});
	expect(ruleOnlyParsed.permission?.kind).toBe('plan_approval');
	expect(ruleOnlyParsed.permission?.planPath).toBeUndefined();
	expect(
		ruleOnlyParsed.permission?.options.map(option => option.kind),
	).toStrictEqual(['other', 'approve_once']);
});

test('plan-approval text in scrollback or a Bash prompt never spoofs plan_approval', () => {
	const planCopy = agentScreenFixture('claude-plan-approval');

	// Spoof A: plan dialog text echoed above a live Bash permission prompt.
	const aboveBash = `${planCopy}\n${agentScreenFixture('claude-permission-bash')}`;
	const bashParsed = parseAgentScreen(aboveBash, NOW, {styled: true});
	expect(bashParsed.permission?.tool).toBe('Bash command');
	expect(bashParsed.permission?.kind).toBeUndefined();

	// Spoof B: plan dialog text printed inside a command block.
	const inCommand = [
		'────────────────────',
		' Bash command',
		' Print plan text',
		'╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌',
		'  ────────────────────',
		'   Claude has written up a plan and is ready to execute. Would you like to proceed?',
		'   ❯ 1. Yes, manually approve edits',
		'╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌',
		' Do you want to proceed?',
		' ❯ 1. Yes',
		'   2. Yes, and don’t ask again for: echo *',
		'   3. No',
		' Esc to cancel · Tab to amend',
	].join('\n');
	const inCommandParsed = parseAgentScreen(inCommand, NOW, {styled: true});
	expect(inCommandParsed.permission?.kind).toBeUndefined();
	expect(inCommandParsed.permission?.question).toBe('Do you want to proceed?');

	// Scrollback above a live Claude composer.
	const aboveIdle = `${planCopy}\n${agentScreenFixture('claude-idle')}`;
	const idleParsed = parseAgentScreen(aboveIdle, NOW, {styled: true});
	expect(idleParsed.permission).toBe(null);
	expect(idleParsed.composer).toBe('');

	// Scrollback above a live question dialog.
	const aboveQuestion = `${planCopy}\n${agentScreenFixture('claude-question-one')}`;
	const questionParsed = parseAgentScreen(aboveQuestion, NOW, {styled: true});
	expect(questionParsed.permission).toBe(null);
	expect(questionParsed.question?.question).toBe(
		'What is your favorite color?',
	);

	// Truncated menu cut off before footer and bottom rule is rejected.
	const truncated = [
		'  ──────────────────────────────────────────',
		'   Claude has written up a plan and is ready to execute. Would you like to proceed?',
		'   ❯ 1. Yes, manually approve edits',
	].join('\n');
	expect(parseAgentScreen(truncated, NOW, {styled: true}).permission).toBe(
		null,
	);

	// `Esc to cancel` footer (alone or indented after edit footer) is rejected.
	for (const footer of [
		[' Esc to cancel · Tab to amend'],
		[
			'   ctrl+g to edit in Nvim · ~/.claude/plans/foo.md',
			'   Esc to cancel · Tab to amend',
		],
	]) {
		const escFooter = [
			'  ──────────────────────────────────────────',
			'   Claude has written up a plan and is ready to execute. Would you like to proceed?',
			'   ❯ 1. Yes, manually approve edits',
			...footer,
		].join('\n');
		expect(parseAgentScreen(escFooter, NOW, {styled: true}).permission).toBe(
			null,
		);
	}
});

// Captured from OpenCode 2.4.2 (opencode2): its input box, empty on the home
// screen (placeholder) and in a conversation, with a draft, while working, and
// replaced by a permission prompt.
test('OpenCode reads its boxed input: the grey placeholder and an empty box are empty, typed text is a draft', () => {
	expect(screen('opencode-placeholder').composer).toBe('');
	expect(screen('opencode-idle').composer).toBe('');
	expect(screen('opencode-working').composer).toBe('');
	expect(screen('opencode-draft').composer).toBe('half typed draft');
	expect(draftIn(screen('opencode-draft'))).toBe('half typed draft');
	expect(draftIn(screen('opencode-placeholder'))).toBe(null);
	// Scrolled to blank rows, the draft is off the screen but still there.
	expect(draftIn(screen('opencode-draft-scrolled-blank'))).toBe('…');
	expect(screen('opencode-idle').shellMode).toBe(false);
	expect(screen('opencode-shell')).toMatchObject({
		composer: '',
		shellMode: true,
	});
	// Under 44 columns the footer is the model's name alone.
	expect(screen('opencode-narrow').composer).toBe('');
	expect(screen('opencode-narrow-draft').composer).toBe('half typed draft');
	// Its sidebar's rows read as a draft, which `--force` sends over.
	expect(screen('opencode-sidebar').composer).not.toBeNull();
});

test("OpenCode's agent and model line and the user's past prompts are never read as its input", () => {
	const multiline = parseAgentScreen(
		[
			'  ┃',
			'  ┃  an earlier prompt',
			'  ┃',
			'     Build · Big Pickle · 2.0s',
			'  ┃',
			'  ┃  first line of a draft',
			'  ┃  second line of a draft',
			'  ┃',
			'  ┃  Build · Big Pickle OpenCode',
			'  ╹▀▀▀▀▀▀▀▀▀▀',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(multiline.composer).toBe(
		'first line of a draft\nsecond line of a draft',
	);
});

test('an OpenCode permission prompt hides the input box, so nothing reads as a draft', () => {
	expect(screen('opencode-permission').composer).toBe(null);
});

test('combined SGR dim and grey placeholder sequences from Rex vt format are not read as drafts', () => {
	const claudeDimInverse = parseAgentScreen(
		[
			'────────────────────',
			'❯\u00A0\u001B[2;7mT\u001B[27mry "edit types.ts"\u001B[0m',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(claudeDimInverse.composer).toBe('');

	const claudeResetDim = parseAgentScreen(
		[
			'────────────────────',
			'❯ \u001B[0;2;37mTry "edit types.ts"\u001B[0m',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(claudeResetDim.composer).toBe('');

	// 256-color green (38;5;2) carries parameter 2 as a color index, not dim.
	const greenDraft = parseAgentScreen(
		[
			'────────────────────',
			'❯ \u001B[38;5;2mreal draft\u001B[0m',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(greenDraft.composer).toBe('real draft');

	const agyCombinedGrey = parseAgentScreen(
		[
			'────────────────────',
			'> \u001B[7;38;5;246mType a message...\u001B[0m',
			'────────────────────',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(agyCombinedGrey.composer).toBe('');
});

test("Claude 2.1.340's question dialog is read from its Ask header, one question or several", () => {
	expect(screen('claude-ask-two').question).toMatchObject({
		tabs: ['Cold start', 'mise.toml'],
		question: 'Ship AOT with slower cold start?',
		options: [
			{number: 1, label: 'Yes', selected: true},
			{number: 2, label: 'No', selected: false},
		],
		textOption: {number: 3, text: '', open: false},
	});
	expect(screen('claude-ask-two-answered').question).toMatchObject({
		tabs: ['Cold start', 'mise.toml'],
		question: 'Drop mise.toml?',
	});
	expect(screen('claude-ask-one').question).toMatchObject({
		tabs: ['Size'],
		question: 'What size?',
		textOption: {number: 3, text: ''},
	});
});

test("Claude 2.1.340's review step lists the answers and has no free-text row", () => {
	expect(screen('claude-ask-two-review').question).toMatchObject({
		question: 'Cold start: Yes mise.toml: Drop',
		options: [
			{number: 1, label: 'Submit answers', selected: true},
			{number: 2, label: 'Cancel', selected: false},
		],
		textOption: null,
	});
});

test("Claude 2.1.340's free-text row shows what's typed in it, and multi-select rows their ticks", () => {
	expect(screen('claude-ask-one-typing').question!.textOption).toStrictEqual({
		number: 3,
		text: 'medium',
		open: true,
	});
	const multi = screen('claude-ask-multi-typed').question!;
	expect(multi.multiSelect).toBe(true);
	expect(multi.options.map(option => option.checked)).toStrictEqual([
		true,
		false,
		false,
	]);
	expect(multi.textOption).toStrictEqual({number: 4, text: 'kiwi', open: true});
});

// Captured from a real Claude Code 2.1.341 session.
const STALE_MATCH =
	'/code-review (important): when `acli jira workitem create` fails for real (bad --type, auth, validation), `find_recent_jira_issue` still adopts any issue you filed in the project in the last 10 minutes with the identical title. Fix it now?';

test("Claude 2.1.341's question dialog in plan mode is read under its Planning block", () => {
	expect(screen('claude-341-ask-plan').question).toMatchObject({
		tabs: ['Lookup JQL', 'Window'],
		question:
			'The hello-world script can be written in either Python or Bash. Both are available on this machine and need no extra dependencies. Which language should the script use?',
		options: [
			{number: 1, label: 'Python', selected: true},
			{number: 2, label: 'Bash', selected: false},
		],
		textOption: {number: 3, text: '', open: false},
	});
});

test("Claude 2.1.341's wrapped question is read without the dialog's left border", () => {
	expect(screen('claude-341-ask-one-80').question).toMatchObject({
		tabs: ['Stale match'],
		question: STALE_MATCH,
	});
	expect(screen('claude-341-ask-one-120').question!.question).toBe(STALE_MATCH);
	expect(screen('claude-341-ask-multi').question).toMatchObject({
		tabs: ['Reviewers', 'Effort'],
		question:
			'The STE-114 commit (03002f7e, shown in Hunk: provider-helpers.sh + its test) is ready for /bulk-review against upstream/main. Which reviewers should run?',
	});
});

test("an Ask line that is not the dialog's header doesn't hide or fake a dialog", () => {
	const askOne = agentScreenFixture('claude-ask-one');
	const described = askOne.replace('Large size', 'Ask · the team first');
	expect(described).not.toBe(askOne);
	expect(
		parseAgentScreen(described, NOW, {styled: true}).question,
	).toMatchObject({tabs: ['Size'], question: 'What size?'});

	// The dialog quoted in a reply, above an idle input box.
	const quoted = [
		'● Claude 2.1.341 draws it like this:',
		'  Ask · Size',
		'  What size?',
		'  ❯ 1. Small',
		'    2. Large',
		'  ↑/↓ to navigate · Enter to select · Esc to cancel',
		'',
		'────────────────────',
		'❯ ',
		'────────────────────',
	].join('\n');
	const idle = parseAgentScreen(quoted, NOW, {styled: true});
	expect(idle.question).toBe(null);
	expect(idle.composer).toBe('');
});

test("Claude 2.1.341's second tab, review step and free-text row", () => {
	expect(screen('claude-341-ask-tab2').question).toMatchObject({
		tabs: ['Reviewers', 'Effort'],
		question: 'Effort level for /code-review on this ~100-line change?',
		options: [
			{number: 1, label: 'medium', selected: true},
			{number: 2, label: 'high', selected: false},
			{number: 3, label: 'xhigh', selected: false},
		],
		multiSelect: false,
		textOption: {number: 4, text: '', open: false},
	});
	expect(screen('claude-341-ask-review').question).toMatchObject({
		tabs: ['Reviewers', 'Effort'],
		question: 'Reviewers: Claude Effort: medium',
		options: [
			{number: 1, label: 'Submit answers', selected: true},
			{number: 2, label: 'Cancel', selected: false},
		],
		textOption: null,
	});
	const multi = screen('claude-341-ask-multi').question!;
	expect(multi.multiSelect).toBe(true);
	expect(multi.options.map(option => option.checked)).toStrictEqual([
		false,
		false,
		false,
	]);
	expect(multi.textOption).toStrictEqual({number: 4, text: '', open: false});
	expect(
		screen('claude-341-ask-one-typing').question!.textOption,
	).toStrictEqual({number: 3, text: 'later', open: true});
});

test("Claude 2.1.341's ExitPlanMode dialog parses as plan_approval", () => {
	const parsed = screen('claude-341-plan-approval');
	expect(parsed.question).toBe(null);
	expect(parsed.permission).toMatchObject({
		kind: 'plan_approval',
		tool: 'Plan approval',
		question: 'Would you like to proceed?',
		options: [
			{
				number: 1,
				label:
					'Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session',
				kind: 'approve_always',
			},
			{number: 2, label: 'Yes, manually approve edits', kind: 'approve_once'},
			{number: 3, label: 'Tell Claude what to change', kind: 'other'},
		],
	});
	// The footer cuts the path short, so it can't be opened.
	expect(parsed.permission!.planPath).toBeUndefined();
});

test("Claude 2.1.341's question dialog is read in a pane too narrow for the full footer", () => {
	expect(screen('claude-341-ask-one-50').question).toMatchObject({
		tabs: ['Stale match'],
		question:
			'When the cached lookup returns a stale match for a ticket whose fields changed since the last sync, should the relay refresh it before answering or keep the cached copy?',
	});
	for (const name of ['claude-341-ask-multi-50', 'claude-341-ask-multi-60'])
		expect(screen(name).question).toMatchObject({
			tabs: ['Alpha', 'Beta', 'Gamma', 'Delta'],
			question: 'Pick one for Alpha?',
		});
	expect(screen('claude-341-ask-multi-tick-50').question).toMatchObject({
		tabs: ['Reviewers', 'Effort', 'Deploy'],
		question:
			'Which reviewers should look at the change before it merges, given that the relay code touches both the watcher and the sqlite store?',
	});
	expect(screen('claude-341-ask-review-50').question).toMatchObject({
		tabs: ['Reviewers', 'Effort', 'Deploy'],
	});
	expect(screen('claude-341-ask-plan-50').question).toMatchObject({
		tabs: ['Lookup JQL', 'Window'],
		question:
			'Should the contributing guide describe the lookup JQL used by the triage bot, including how stale matches are refreshed before answering?',
	});
});

test("a Claude question's tab bar is read whole when a narrow pane wraps it", () => {
	for (const name of [
		'claude-353-ask-wrapped-tick-50',
		'claude-353-ask-wrapped-review-50',
	])
		expect(screen(name).question?.tabs).toStrictEqual([
			'Init command',
			'Drag widths',
			'Held display',
			'Attach viewer',
		]);
	expect(screen('claude-353-ask-wrapped-tick-50').question?.question).toBe(
		'Keep the init command?',
	);
	expect(screen('claude-353-ask-wrapped-60').question).toMatchObject({
		tabs: ['Init command', 'Drag widths', 'Held display', 'Attach viewer'],
		question: 'Keep the init command?',
	});
	// Claude cuts a title too long for the pane short rather than wrap it.
	expect(screen('claude-353-ask-wrapped-long-40').question).toMatchObject({
		tabs: ['Initialization command …', 'Drag widths', 'Held display'],
		question: 'Keep the init command for partners?',
	});
});

// Live Claude Code 2.1.353 captures of one dialog of four questions, the
// third headed `Submit`, the first asked in two paragraphs.
const SUBMIT_TABS = ['Alpha', 'Beta', 'Submit', 'Delta'];

test('a Claude question dialog says which of its steps it shows', () => {
	for (const [name, step, question] of [
		[
			'claude-353-ask-submit-tab-80',
			0,
			'First paragraph here.\n\nSecond paragraph: pick alpha?',
		],
		['claude-353-ask-submit-tab-tab1-80', 1, 'Pick beta?'],
		['claude-353-ask-submit-tab-tab2-80', 2, 'Pick gamma?'],
		['claude-353-ask-submit-tab-tab3-80', 3, 'Pick delta?'],
		[
			'claude-353-ask-submit-tab-review-80',
			'review',
			'Alpha: Not answered Beta: Not answered Submit: Not answered Delta: Not answered',
		],
	] as const)
		expect(screen(name).question, name).toMatchObject({
			tabs: SUBMIT_TABS,
			step,
			question,
		});
	expect(screen('claude-353-ask-one-30').question?.step).toBe(0);
});

test('a question headed Submit is a tab, even where it ends a wrapped row of the bar', () => {
	expect(screen('claude-353-ask-submit-tab-review-33').question).toMatchObject({
		tabs: SUBMIT_TABS,
		step: 'review',
	});
});

test("Rex's combined SGR parameters still mark the shown tab", () => {
	const rex = agentScreenFixture('claude-353-ask-submit-tab-tab2-80').replace(
		'\u001B[1;7m',
		'\u001B[0;1;7m',
	);
	expect(parseAgentScreen(rex, NOW, {styled: true}).question?.step).toBe(2);
});

test('a capture without styles knows only the review step', () => {
	const plain = (name: string) =>
		parseAgentScreen(stripVTControlCharacters(agentScreenFixture(name)), NOW, {
			styled: false,
		}).question;
	expect(plain('claude-353-ask-submit-tab-tab2-80')?.step).toBe(null);
	expect(plain('claude-353-ask-submit-tab-review-80')?.step).toBe('review');
});

test("a question's paragraphs are read whole, with or without Claude's bar", () => {
	const barred = agentScreenFixture('claude-353-ask-submit-tab-80');
	const bare = barred.replaceAll(
		/^ {2}\u001B\[2m│ ?(?:\u001B\[0m)?|^ {2}│ ?/gm,
		'  ',
	);
	expect(bare).not.toBe(barred);
	expect(parseAgentScreen(bare, NOW, {styled: true}).question?.question).toBe(
		'First paragraph here.\n\nSecond paragraph: pick alpha?',
	);
});

test('a Claude question dialog is read below 35 columns', () => {
	expect(screen('claude-353-ask-submit-tab-tab2-30').question).toMatchObject({
		tabs: SUBMIT_TABS,
		step: 2,
		question: 'Pick gamma?',
	});
	expect(screen('claude-353-ask-submit-tab-30').question).toMatchObject({
		tabs: SUBMIT_TABS,
		step: 0,
		question: 'First paragraph here.\n\nSecond paragraph: pick alpha?',
	});
	expect(screen('claude-353-ask-first-30').question).toMatchObject({
		tabs: ['Init command', 'Drag widths', 'Held display', 'Attach viewer'],
		step: 0,
		question: 'Keep the init command?',
		options: [{label: 'Yes'}, {label: 'No'}, {label: 'Maybe'}],
	});
	// A long first title leaves `Ask` alone on the header's line.
	expect(screen('claude-353-ask-long-header-30').question).toMatchObject({
		tabs: ['Configuration reload be…', 'Ok', 'Viewer'],
		step: 0,
		question: 'Reload partners on config change?',
	});
	// A header too long for the pane goes on under it.
	expect(screen('claude-353-ask-one-wrapped-33').question).toMatchObject({
		tabs: ['Deployment strategy choice'],
		question:
			'We need to decide how to roll this out to production across all regions safely.\n\nWhich strategy?',
	});
	expect(screen('claude-353-ask-one-30').question).toMatchObject({
		tabs: ['Size'],
		question: 'Which size should the cache be?',
		textOption: {number: 4, text: '', open: false},
	});
});

test("a free-text row open below 35 columns is read under the footer's wrapped hints", () => {
	expect(screen('claude-353-ask-one-typing-30').question).toMatchObject({
		cursor: 4,
		textOption: {number: 4, text: 'a longer answer typed here', open: true},
	});
	// The shown tab, ticked, is a row of the bar of its own.
	expect(screen('claude-353-ask-typing-30').question).toMatchObject({
		tabs: ['Init command', 'Drag widths', 'Held display', 'Attach viewer'],
		step: 1,
		multiSelect: true,
		textOption: {
			number: 4,
			text: 'a longer typed answer that should wrap across lines',
			open: true,
		},
	});
});

test('a Claude question dialog is read below 30 columns', () => {
	const tabs = ['Submit', 'Configuration reload be…', 'Viewer', 'Submit'];
	// A title wider than the pane goes on at the bar's edge, with no pad.
	expect(screen('claude-353-ask-wrapped-title-25').question).toMatchObject({
		tabs,
		step: 2,
		question: 'Viewer?',
		multiSelect: true,
		textOption: {number: 3, text: '', open: false},
	});
	const plain = parseAgentScreen(
		stripVTControlCharacters(
			agentScreenFixture('claude-353-ask-wrapped-title-25'),
		),
		NOW,
		{styled: false},
	);
	expect(plain.question).toMatchObject({tabs, step: null});
	const ticked = agentScreenFixture('claude-353-ask-wrapped-title-25').replace(
		'be…',
		'be… ✔',
	);
	expect(
		parseAgentScreen(ticked, NOW, {styled: true}).question?.tabs,
	).toStrictEqual(tabs);
});

test('a free-text row open below 30 columns is read under a footer wrapped a word a line', () => {
	expect(screen('claude-353-ask-typing-25').question).toMatchObject({
		tabs: ['Alpha', 'Beta', 'Submit', 'Delta'],
		step: 1,
		textOption: {number: 4, text: 'hello typed answer here', open: true},
	});
	expect(screen('claude-353-ask-one-typing-25').question).toMatchObject({
		tabs: ['Deployment strategy choice'],
		cursor: 4,
		textOption: {
			number: 4,
			text: 'rolling deploy please with a long typed answer',
			open: true,
		},
	});
});

test("a multi-select's Next row, selected, is not typed text", () => {
	expect(screen('claude-353-ask-multi-next-80').question).toMatchObject({
		cursor: null,
		textOption: {number: 5, text: '', open: false},
	});
});

test("a question's option or typed line that reads like a footer is no footer", () => {
	const read = (name: string, from: string, to: string) => {
		const text = stripVTControlCharacters(agentScreenFixture(name));
		expect(text).toContain(from);
		return parseAgentScreen(text.replace(from, to), NOW, {styled: false})
			.question;
	};

	for (const hint of ['enter to adopt', 'esc to cancel', 'tab to amend']) {
		const question = read(
			'claude-341-ask-one-80',
			'       failure can adopt an older issue with the same title.',
			`       ${hint}`,
		);
		expect(question).toMatchObject({
			options: [
				{
					label: 'Keep as is',
					description: `Leave the 10-minute title match in place and accept that a real create ${hint}`,
				},
				{label: 'Snapshot before create'},
			],
			textOption: {number: 3, text: ''},
		});
	}

	expect(
		read('claude-353-ask-one-typing-25', '       long typed', '       enter to')
			?.textOption,
	).toStrictEqual({
		number: 4,
		text: 'rolling deploy please with a enter to answer',
		open: true,
	});
});

test("a permission prompt's footer cut by a narrow pane is no part of its last option", () => {
	for (const name of ['claude-353-bash-25', 'claude-353-create-28'])
		expect(screen(name).permission?.options.at(-1)).toMatchObject({
			number: 3,
			label: 'No',
			kind: 'deny',
		});
});

test('a description line that is only enter is no footer', () => {
	const described = stripVTControlCharacters(
		agentScreenFixture('claude-353-ask-one-typing-25'),
	).replace('       Gradual rollout', '       enter');
	const {question} = parseAgentScreen(described, NOW, {styled: false});
	expect(question?.options.map(option => option.label)).toStrictEqual([
		'Canary',
		'Blue-green',
		'Big bang',
	]);
	expect(question?.options[0]?.description).toMatch(/^enter /);
});

test('an Ask line in a plan keeps its approval a permission prompt', () => {
	const plan = agentScreenFixture('claude-341-plan-approval');
	const lines = plan.split('\n');
	const body = lines.findIndex(line =>
		/\S/.test(stripVTControlCharacters(line)),
	);
	const asked = [
		...lines.slice(0, body + 1),
		'',
		'Ask',
		'',
		...lines.slice(body + 1),
	].join('\n');
	const parsed = parseAgentScreen(asked, NOW, {styled: true});
	expect(parsed.question).toBe(null);
	expect(parsed.permission).toMatchObject({kind: 'plan_approval'});
});

test("Claude 2.1.341's ExitPlanMode footer that elides the middle of the path gives no planPath", () => {
	const parsed = screen('claude-341-plan-approval-elided');
	expect(parsed.permission).toMatchObject({kind: 'plan_approval'});
	expect(parsed.permission!.planPath).toBeUndefined();
});

test("Claude 2.1.341's free-text row is read under a narrow pane's short or wrapped footer", () => {
	for (const name of [
		'claude-341-ask-typing-72',
		'claude-341-ask-typing-50',
		'claude-341-ask-typing-40',
	])
		expect(screen(name).question?.textOption).toStrictEqual({
			number: 3,
			text: 'later',
			open: true,
		});
	// Vim's normal mode: the row keeps its text but isn't being typed into.
	for (const name of [
		'claude-341-ask-typing-normal-60',
		'claude-341-ask-typing-normal-46',
	])
		expect(screen(name).question?.textOption).toStrictEqual({
			number: 3,
			text: 'later',
			open: false,
		});
});

test("Claude 2.1.341's permission footer isn't read into the last option", () => {
	expect(screen('claude-341-permission-bash-80').permission).toMatchObject({
		tool: 'Bash command',
		options: [
			{number: 1, label: 'Yes'},
			{
				number: 2,
				label:
					'Yes, and always allow access to /private/tmp/project/repo from this project',
			},
			{
				number: 3,
				label:
					'Yes, and switch to auto mode · auto mode handles these prompts for you',
			},
			{number: 4, label: 'No', kind: 'deny'},
		],
	});
});

test('a typed free-text answer that wraps is read whole', () => {
	expect(
		screen('claude-341-ask-typing-long').question?.textOption,
	).toStrictEqual({
		number: 3,
		text: 'later than the rest of the team because the relay watcher needs a second pass over the sqlite store first',
		open: true,
	});
});

test("Claude 2.1.341's multi-select free-text row is read under a narrow pane's `ctrl+g` footer", () => {
	const typed =
		'later than the rest of the team because the relay watcher needs a second pass over the sqlite store first';
	for (const [name, open] of [
		['claude-341-ask-multi-typing-48', true],
		['claude-341-ask-multi-typing-normal-48', false],
	] as const)
		expect(screen(name).question).toMatchObject({
			tabs: ['Reviewers', 'Effort'],
			question: 'Which reviewers?',
			textOption: {number: 4, text: typed, open},
		});
});

test("Claude 2.1.341's permission question that a narrow pane wraps is read whole", () => {
	expect(screen('claude-341-permission-edit-40').permission).toMatchObject({
		tool: 'Edit file',
		question: 'Do you want to make this edit to README.md?',
		options: [
			{number: 1, label: 'Yes'},
			{
				number: 2,
				label:
					'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)',
			},
			{number: 3, label: 'No', kind: 'deny'},
		],
	});
});

test('a word Claude breaks across lines of a permission option is joined without a space', () => {
	expect(
		screen('claude-341-permission-bash-48').permission!.options[1]!.label,
	).toBe(
		'Yes, and always allow access to /private/tmp/claude-502/s/103782385355/scratchpad/qa1/repo from this project',
	);
	// The path fills its line exactly, but Claude moved it down whole: a word it
	// broke would have started on the line above.
	expect(
		screen('claude-341-permission-bash-112').permission!.options[1]!.label,
	).toBe(
		'Yes, and always allow access to /private/tmp/claude-502/s/103782385355/scratchpad/qa1/repo/qa-dir-alpha-with-a-medium-name/inner-folder-b from this project',
	);
});

test('a 2.1.341 tab the chef went back to reads its options without the tick on their pick', () => {
	for (const tab of ['tab0', 'tab1'])
		expect(
			screen(`claude-341-ask-revisit-${tab}`).question!.options,
		).toStrictEqual(
			screen(`claude-341-ask-revisit-${tab}-fresh`).question!.options,
		);
});

test('a word that ends at the edge of a permission line keeps its space, while one Claude broke is joined', () => {
	const accept =
		'Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)';
	expect(screen('claude-341-permission-edit-52').permission).toMatchObject({
		question:
			'Do you want to make this edit to settings-for-the-relay-watcher.md?',
		options: [{label: 'Yes'}, {label: accept}, {label: 'No'}],
	});
	expect(screen('claude-341-permission-write-40').permission).toMatchObject({
		question:
			'Do you want to create notes-written-by-the-qa-agent-for-testing.txt?',
		options: [{label: 'Yes'}, {label: accept}, {label: 'No'}],
	});
});

test("a Claude question that asks `Would you like to …?` is the chef's question, not a tool's permission", () => {
	const parsed = parseAgentScreen(
		[
			'────────────────────────────────────────────────────────────',
			'  Ask  Cache   Window   Submit',
			'',
			'  Would you like to keep the cached copy for tickets whose',
			'  fields changed since the last sync?',
			'  ❯ 1. Yes',
			'       Keep it',
			'    2. No',
			'       Refresh',
			'    3. Type something else',
			'',
			'  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel',
		].join('\n'),
		NOW,
		{styled: false},
	);
	expect(parsed.permission).toBe(null);
	expect(parsed.question).toMatchObject({
		tabs: ['Cache', 'Window'],
		question:
			'Would you like to keep the cached copy for tickets whose fields changed since the last sync?',
	});
});

test("ExitPlanMode's plan path leaves out a footer that wraps inside `esc to cancel`", () => {
	const capture = agentScreenFixture('claude-341-plan-approval').replace(
		/· …he-bash-command-mighty-walrus\.md · esc to cancel/,
		'· ~/.claude/plans/a.md · esc to\n   cancel',
	);
	expect(
		parseAgentScreen(capture, NOW, {styled: true}).permission?.planPath,
	).toBe('~/.claude/plans/a.md');
});

test("an agent's own `Ready to code?` in scrollback doesn't hide an older Claude's plan approval", () => {
	const parsed = parseAgentScreen(
		`Ready to code?\n\n${agentScreenFixture('claude-plan-approval')}`,
		NOW,
		{styled: true},
	);
	expect(parsed.permission?.kind).toBe('plan_approval');
});

test('a menu in the transcript that reads like a permission prompt is not one', () => {
	expect(screen('claude-357-reply-menu-draft')).toMatchObject({
		permission: null,
		composer: 'keep my draft',
	});
	expect(screen('claude-357-sent-menu')).toMatchObject({
		permission: null,
		composer: '',
	});
	expect(screen('claude-357-reply-menu-model-picker').permission).toBe(null);
});

test("a menu the chef is typing is not a permission prompt when a short pane ends at the input box's rule", () => {
	expect(screen('claude-357-draft-menu-short').permission).toBe(null);
});

test('a menu in a scrolled draft is still a draft when a short pane cuts off the rule under the input box', () => {
	expect(screen('claude-357-draft-menu-11')).toMatchObject({
		permission: null,
		composer: 'Do you want to keep it?\n1. Yes\n2. No',
	});
	expect(screen('claude-357-draft-menu-9')).toMatchObject({
		permission: null,
		composer: 'Do you want to keep it?\n1. Yes',
	});
	const withRule = [
		'────────',
		'❯ Ask:',
		'  ────────',
		'  Do you want to?',
		'  1. Yes',
	];
	expect(
		parseAgentScreen(withRule.join('\n'), NOW, {styled: true}).permission,
	).toBe(null);
});

test('a prompt with its command off the top of a short pane is cut off, and the count of hidden rows is in no option', () => {
	const labels = (name: string) =>
		screen(name).permission?.options.map(({number, label}) => [number, label]);

	expect(screen('claude-357-permission-box-hidden').permission).toMatchObject({
		tool: '',
		command: '',
		cutOff: true,
	});
	expect(labels('claude-357-permission-box-hidden')).toStrictEqual([
		[1, 'Yes'],
	]);
	expect(labels('claude-permission-write-long')?.at(-1)).toStrictEqual([
		3,
		'No',
	]);
});

test('an option is read past the arrow Claude puts on it when a short pane leaves out the ones next to it', () => {
	expect(screen('claude-357-permission-folded-above').permission).toMatchObject(
		{
			command: 'npm run lint',
			cutOff: true,
			options: [
				{number: 3, kind: 'approve_always', selected: false},
				{number: 4, label: 'No', kind: 'deny', selected: true},
			],
		},
	);
	expect(
		screen('claude-357-permission-folded-below').permission?.options,
	).toMatchObject([
		{number: 1, label: 'Yes, amend note', selected: true},
		{number: 2, kind: 'approve_always', selected: false},
	]);
});

test("the don't-ask-again rule takes text while the cursor is on its row, down to a pane that draws the rule in a column of its own", () => {
	for (const name of [
		'claude-357-rule-row',
		'claude-357-rule-row-24',
		'claude-357-rule-row-empty-40',
	])
		expect(screen(name).permission?.textField, name).toBe('allow_rule');
	expect(
		screen('claude-357-rule-row-left').permission?.textField,
	).toBeUndefined();
});

test('a menu in the transcript of Codex or OpenCode is not a permission prompt', () => {
	const menu = ['  Would you like to continue?', '', '  1. Yes', '  2. No', ''];
	const codex = [...menu, '› keep my draft', '', '  gpt-6 · ~/x'].join('\n');
	expect(parseAgentScreen(codex, NOW, {styled: true})).toMatchObject({
		permission: null,
		composer: 'keep my draft',
	});
	const opencode = `${menu.join('\n')}\n${agentScreenFixture('opencode-idle')}`;
	expect(parseAgentScreen(opencode, NOW, {styled: true})).toMatchObject({
		permission: null,
		composer: '',
	});
});

test("a permission prompt over a named session's rule is read, down to a pane that leaves the rule a few dashes", () => {
	for (const name of [
		'claude-357-permission-named-26',
		'claude-357-permission-named-24',
	])
		expect(screen(name).permission, name).toMatchObject({
			tool: 'Bash command',
			command: 'touch x.txt',
			question: 'Do you want to proceed?',
		});
});

test('a Codex approval worded unlike its command and patch prompts is still a permission', () => {
	const {permission} = parseAgentScreen(
		[
			'• Working on it',
			'',
			'  Would you like to grant these permissions?',
			'',
			'› 1. Yes, just this once (y)',
			'  2. No, and tell Codex what to do differently (esc)',
			'',
			'  Press enter to confirm or esc to cancel',
		].join('\n'),
		NOW,
		{styled: true},
	);
	expect(permission).toMatchObject({
		question: 'Would you like to grant these permissions?',
		cutOff: false,
	});
});

test('a Yes with a note after it approves only this call, and an open note is told apart from one the cursor left', () => {
	const read = (name: string) => {
		const {options, textField} = screen(name).permission!;
		return {first: options[0], textField};
	};

	expect(read('claude-357-amend-yes-empty')).toMatchObject({
		first: {
			label: 'Yes, and tell Claude what to do next',
			kind: 'approve_once',
		},
		textField: 'note',
	});
	expect(read('claude-357-amend-yes')).toMatchObject({
		first: {label: 'Yes, amend note', kind: 'approve_once'},
		textField: 'note',
	});
	expect(read('claude-357-amend-yes-left')).toMatchObject({
		first: {label: 'Yes, amend note', kind: 'approve_once'},
		textField: undefined,
	});
	expect(screen('claude-357-amend-no').permission).toMatchObject({
		textField: 'note',
		options: [{}, {}, {}, {label: 'No, use bun instead', kind: 'deny'}],
	});
});

test('an empty note is read in a pane too narrow for the space or comma before it', () => {
	for (const name of ['34', '23']) {
		const {permission} = screen(`claude-357-amend-yes-empty-${name}`);
		expect(permission?.textField, name).toBe('note');
		expect(permission?.options[0]?.kind, name).toBe('approve_once');
	}

	expect(screen('claude-357-amend-no-empty-34').permission?.textField).toBe(
		'note',
	);
});

test('a note on a file prompt is read where a narrow pane wraps the file name', () => {
	for (const name of [
		'claude-357-amend-create-23',
		'claude-357-amend-create-22',
	]) {
		const {permission} = screen(name);
		expect(permission?.tool, name).toBe('Create file');
		expect(permission?.textField, name).toBe('note');
		expect(permission?.options[0], name).toMatchObject({
			label: 'Yes, amend note',
			kind: 'approve_once',
		});
	}
});

test("a row Claude words like a note is not one: Fetch's No takes a digit, and a plugin's Yes installs it", () => {
	const onNo = agentScreenFixture('claude-357-permission-fetch')
		.replace('❯', ' ')
		.replace(/ {3}(?=\S*3\. )/, ' ❯ ');
	const fetch = parseAgentScreen(onNo, NOW, {styled: true}).permission;
	expect(fetch?.options[2]?.selected).toBe(true);
	expect(fetch?.textField).toBeUndefined();

	const plugin = parseAgentScreen(
		[
			'────────',
			' Plugin recommendation',
			'',
			' Would you like to install it?',
			' ❯ 1. Yes, install kotlin-lsp',
			'   2. No',
			'',
			' Esc to cancel',
		].join('\n'),
		NOW,
		{styled: true},
	).permission;
	expect(plugin?.options[0]?.kind).toBe('approve_always');
});
