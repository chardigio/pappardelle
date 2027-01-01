// Tests for `pappardelle send` (pappardelle-tqq): resolving a space's agent
// session on the inner socket and submitting a prompt to it.
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {test, expect, beforeAll} from 'bun:test';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {fileTeardown, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {tmuxCommands} from '../test/helpers/tmux-command-list.ts';
import {agentScreenFixture} from '../test/helpers/agent-screens.ts';
import {
	agyBlockedSnapshot,
	snapshotOf,
} from '../test/helpers/program-status.ts';
import {testTmuxSpaces, type TestTmuxState} from '../test/helpers/state.ts';
import {terminalLabels, terminalName} from './herdr/terminals.ts';
import {resolveSpaceKey} from './issue-utils.ts';
import {sessionNamesFor} from './space-identity.ts';
import {sendViaTmux} from '../test/helpers/send-via-tmux.ts';
import {
	CLEAR_COMPOSER_ROUNDS,
	CLEAR_COMPOSER_ROUNDS_PER_CALL,
} from './agent-send.ts';
import type {SendTmuxRunner} from './tmux.ts';

const cleanup = fileTeardown();
let state: TestTmuxState;
beforeAll(async () => {
	state = await testTmuxSpaces('r', ['agc.17', 'STA-1'], cleanup);
});

const {sendToSpaceAgent, sendKeysToSpaceAgent} = sendViaTmux(
	() => state.spaces,
);

const lockDir = tempDir('pappa-send-test-', cleanup);

function makeRunner(options: {
	sessions?: string[];
	listFails?: boolean;
	failOn?: (args: readonly string[]) => boolean;
	/** The agent's screen, fixed or drawn from what the send has done so far. */
	screen?:
		| string
		| ((sent: {
				cleared: boolean;
				pasted: boolean;
				enters: number;
				escapes: number;
		  }) => string);
	captureFails?: boolean;
}): {
	runner: SendTmuxRunner;
	calls: string[][];
	inputs: Array<string | undefined>;
} {
	const calls: string[][] = [];
	const inputs: Array<string | undefined> = [];
	const runner: SendTmuxRunner = (args, input) => {
		if (args[0] === 'list-sessions') {
			if (options.listFails) {
				return {status: 1, stdout: ''};
			}

			return {status: 0, stdout: (options.sessions ?? []).join('\n') + '\n'};
		}

		if (args[0] === 'list-panes') {
			return {status: 1, stdout: ''};
		}

		if (args[0] === 'capture-pane') {
			const {screen = ''} = options;
			return {
				status: options.captureFails ? 1 : 0,
				stdout:
					typeof screen === 'string'
						? screen
						: screen({
								cleared: calls.some(call => call.includes('C-u')),
								pasted: calls.some(call => call[0] === 'paste-buffer'),
								enters: calls.filter(call => call.at(-1) === 'Enter').length,
								escapes: calls.filter(call => call.at(-1) === 'Escape').length,
							}),
			};
		}

		calls.push([...args]);
		inputs.push(input);
		return {status: options.failOn?.(args) ? 1 : 0, stdout: ''};
	};

	return {runner, calls, inputs};
}

type Screen = NonNullable<Parameters<typeof makeRunner>[0]['screen']>;

/** A runner whose agent pane runs `command`. */
function makeAgentRunner(command: string, screen: Screen) {
	const {runner, calls} = makeRunner({sessions: ['agent-r-STA-1'], screen});
	const listing = `agent-r-STA-1\t1\t\t%1\t42\t0\t1\t42.marker\t${command}\t/w\t0\n`;
	return {
		calls,
		runner: (async (args, input) =>
			args[0] === 'list-panes'
				? {status: 0, stdout: listing}
				: runner(args, input)) satisfies SendTmuxRunner,
	};
}

const sleep = async () => {};

/**
 * Codex with an empty input box that shows the pasted text and takes it out
 * on the `submitsOn`th Enter (never, for Infinity), drawing `after` then.
 */
function submitsOnEnter(
	submitsOn: number,
	after = agentScreenFixture('codex-sent'),
): (sent: {cleared: boolean; pasted: boolean; enters: number}) => string {
	return ({pasted, enters}) => {
		if (!pasted) return agentScreenFixture('codex-sent');
		return enters >= submitsOn ? after : agentScreenFixture('codex-draft');
	};
}

test('a send to STA-1 never reaches the agent of STA-12', async () => {
	const {runner, calls} = makeRunner({sessions: ['agent-r-STA-12']});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'no-session',
	);
	expect(calls).toStrictEqual([]);
});

test('sendToSpaceAgent targets the encoded session of a dotted key, leaves copy-mode before each write, empties the composer, pastes the text from stdin as a bracketed paste, then sends Enter as its own call', async () => {
	const text = `-it's "quoted" \`tick\` $HOME\nline two; rm -rf nope`;
	const {runner, calls, inputs} = makeRunner({
		sessions: ['agent-r-agc_17'],
	});

	const buffer = `pappardelle-send-${process.pid}`;

	expect(await sendToSpaceAgent('agc.17', text, {runner, lockDir})).toBe(
		'sent',
	);
	const leaveCopyMode = ['copy-mode', '-q', '-t', '=agent-r-agc_17:'];
	expect(calls).toStrictEqual([
		...Array.from(
			{length: CLEAR_COMPOSER_ROUNDS / CLEAR_COMPOSER_ROUNDS_PER_CALL},
			() => [
				leaveCopyMode,
				[
					'send-keys',
					'-t',
					'=agent-r-agc_17:',
					...Array.from({length: CLEAR_COMPOSER_ROUNDS_PER_CALL}, () => [
						'C-e',
						'C-k',
						'C-u',
						'BSpace',
					]).flat(),
				],
			],
		).flat(),
		['load-buffer', '-b', buffer, '-'],
		leaveCopyMode,
		['paste-buffer', '-p', '-d', '-r', '-b', buffer, '-t', '=agent-r-agc_17:'],
		leaveCopyMode,
		['send-keys', '-t', '=agent-r-agc_17:', 'Enter'],
	]);
	expect(inputs.filter(input => input !== undefined).length).toBe(1);
	expect(inputs[calls.findIndex(args => args[0] === 'load-buffer')]).toBe(text);
});

test('a send that clears the composer leaves copy-mode in the same tmux call as each write, so it makes no more calls than its writes', async () => {
	const {runner} = makeRunner({sessions: ['agent-r-STA-1']});
	const tmuxCalls: string[][] = [];
	expect(
		await sendToSpaceAgent('STA-1', '/context', {runner, lockDir, tmuxCalls}),
	).toBe('sent');
	const reads = new Set(['list-sessions', 'list-panes', 'display-message']);
	const writes = tmuxCalls.filter(args => !reads.has(args[0]!));
	// The clear, then load-buffer, paste-buffer and Enter.
	expect(writes).toHaveLength(
		CLEAR_COMPOSER_ROUNDS / CLEAR_COMPOSER_ROUNDS_PER_CALL + 3,
	);
	for (const args of writes.filter(args => args[0] !== 'load-buffer')) {
		expect(tmuxCommands(args)[0]).toStrictEqual([
			'copy-mode',
			'-q',
			'-t',
			'=agent-r-STA-1:',
		]);
	}
});

// STA-3087: Claude Code reads one large chunk of keys as a paste. In that paste
// C-k becomes a newline and the prompt then does not submit. 8 rounds (32 keys)
// in one call submitted and 16 rounds failed, so each call stays well under.
test('sendToSpaceAgent sends at most 16 clear keys in each send-keys call, so the agent does not read the clear as a paste', async () => {
	const {runner, calls} = makeRunner({sessions: ['agent-r-STA-1']});
	await sendToSpaceAgent('STA-1', '/context', {runner, lockDir});
	const clears = calls.filter(
		args => args[0] === 'send-keys' && args.at(-1) !== 'Enter',
	);
	expect(clears.length > 1).toBe(true);
	for (const args of clears) expect(args.length - 3 <= 16).toBe(true);
	expect(clears.reduce((sum, args) => sum + args.length - 3, 0)).toBe(
		CLEAR_COMPOSER_ROUNDS * 4,
	);
});

test('sendToSpaceAgent leaves a draft in the Codex composer alone unless forced', async () => {
	const draft = '\u001B[1m›\u001B[0m half a thought\n  gpt-6 · ~/repo\n';
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen(sent) {
			if (sent.pasted) return submitsOnEnter(1)(sent);
			return sent.cleared ? agentScreenFixture('codex-sent') : draft;
		},
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'draft',
	);
	expect(calls).toStrictEqual([]);
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner,
			lockDir,
			force: true,
			sleep,
		}),
	).toBe('sent');
});

test("sendToSpaceAgent leaves a command typed in Claude's shell mode alone unless forced", async () => {
	const draft = agentScreenFixture('claude-shell-draft');
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen(sent) {
			if (sent.pasted) return submitsOnEnter(1)(sent);
			return sent.cleared ? agentScreenFixture('codex-sent') : draft;
		},
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir})).toBe(
		'draft',
	);
	expect(calls).toStrictEqual([]);
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner,
			lockDir,
			force: true,
			sleep,
		}),
	).toBe('sent');
});

test('sendToSpaceAgent never types into a permission prompt, even forced', async () => {
	const prompt = [
		'────────',
		' Bash command',
		' git push',
		' Do you want to proceed?',
		' ❯ 1. Yes',
		'   2. No',
	].join('\n');
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: prompt,
	});
	for (const force of [false, true]) {
		expect(
			await sendToSpaceAgent('STA-1', '1', {
				runner,
				lockDir,
				force,
			}),
		).toBe('prompt');
	}

	expect(calls).toStrictEqual([]);
});

test('sendToSpaceAgent sends nothing when it cannot read the screen for a prompt', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		captureFails: true,
	});
	expect(await sendToSpaceAgent('STA-1', '1', {runner, lockDir})).toMatchObject(
		{kind: 'unavailable'},
	);
	expect(calls).toStrictEqual([]);
});

test('a dim placeholder in the Codex composer is not a draft', async () => {
	const placeholder =
		'\u001B[1m›\u001B[0m \u001B[2mAsk Codex to do anything\u001B[0m\n';
	const {runner} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: sent => (sent.pasted ? submitsOnEnter(1)(sent) : placeholder),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
});

const enters = (calls: string[][]) =>
	calls.filter(args => args.at(-1) === 'Enter').length;

// pappardelle-hrdr: a new Codex session takes the clear keys at about 100 a
// second and draws a paste only after them, seconds later.
test('a send clears the box only when it was not read empty', async () => {
	const clears = async (screen: string) => {
		const {runner, calls} = makeRunner({
			sessions: ['agent-r-STA-1'],
			screen: sent => (sent.pasted ? submitsOnEnter(1)(sent) : screen),
		});
		await sendToSpaceAgent('STA-1', 'hi', {
			runner,
			lockDir,
			sleep,
			force: true,
		});
		return calls.some(args => args.includes('C-u'));
	};

	expect(await clears(agentScreenFixture('codex-sent'))).toBe(false);
	expect(await clears(agentScreenFixture('codex-draft'))).toBe(true);
	expect(await clears('$ ')).toBe(true);
});

// A send reads the screen every 50 ms, so what each read costs in tmux calls
// is most of what a send costs.
test('a send reads the agent window in one tmux call each time', async () => {
	const {runner} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: submitsOnEnter(1),
	});
	const tmuxCalls: string[][] = [];
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep, tmuxCalls}),
	).toBe('sent');
	const reads = tmuxCalls.filter(args =>
		tmuxCommands(args).some(command => command[0] === 'capture-pane'),
	);
	expect(reads.length).toBeGreaterThan(1);
	for (const args of reads) {
		expect(tmuxCommands(args).map(command => command[0])).toStrictEqual([
			'display-message',
			'capture-pane',
		]);
	}

	const others = tmuxCalls.filter(args => !reads.includes(args));
	expect(others.map(args => tmuxCommands(args).at(-1)![0])).toStrictEqual([
		'list-panes',
		'load-buffer',
		'paste-buffer',
		'send-keys',
	]);
});

test('a send presses Enter once the agent shows the pasted text, and is sent when the box empties', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: submitsOnEnter(1),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(enters(calls)).toBe(1);
});

// pappardelle-hrdr: Codex has left a sent prompt in its box until the next key.
test('a forced send pastes only once the cleared box reads empty', async () => {
	const draft = '\u001B[1m›\u001B[0m half a thought\n  gpt-6 · ~/repo\n';
	let readsAfterClear = 0;
	let pastedEarly = false;
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen(sent) {
			if (!sent.cleared) return draft;
			if (sent.pasted) return submitsOnEnter(1)(sent);
			readsAfterClear++;
			return readsAfterClear <= 5 ? draft : agentScreenFixture('codex-sent');
		},
	});
	const result = await sendToSpaceAgent('STA-1', 'hi', {
		async runner(args, input) {
			if (args[0] === 'paste-buffer' && readsAfterClear <= 5)
				pastedEarly = true;
			return runner(args, input);
		},
		lockDir,
		sleep,
		force: true,
	});
	expect(result).toBe('sent');
	expect(pastedEarly).toBe(false);
	expect(enters(calls)).toBe(1);
});

/**
 * Claude with `draft` in a box that shows its last 10 rows. As Claude 2.1.357
 * does, it takes the first 6 presses that arrive between two draws and drops
 * the rest.
 */
function claudeWithDraft(draft: readonly string[]) {
	const rows = [...draft];
	let waiting = 0;
	const rule = '─'.repeat(40);
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen({pasted, enters}) {
			rows.length = Math.max(0, rows.length - 4 * Math.min(waiting, 6));
			waiting = 0;
			const typed = pasted && enters === 0 ? ['hi'] : rows;
			const above = typed.length - 10;
			return [
				above > 0 ? `─── ↑ ${above} more ${rule}` : rule,
				...typed
					.slice(-10)
					.map((row, i) => `${i === 0 && above <= 0 ? '❯' : ' '} ${row}`),
				...(typed.length === 0 ? ['❯ '] : []),
				rule,
			].join('\n');
		},
	});
	return {
		rows,
		calls,
		runner: ((args, input) => {
			if (args.includes('C-u')) waiting++;
			return runner(args, input);
		}) satisfies SendTmuxRunner,
	};
}

// pappardelle-r10m.5
test.each([
	['rows', (row: number) => `row ${row}`],
	['rows that read the same', () => 'again'],
])(
	'a forced send clears all of a long draft of %s, though Claude drops presses that pile up',
	async (_, rowText) => {
		const {runner, rows, calls} = claudeWithDraft(
			Array.from({length: 60}, (_, row) => rowText(row + 1)),
		);
		expect(
			await sendToSpaceAgent('STA-1', 'hi', {
				runner,
				lockDir,
				sleep,
				force: true,
			}),
		).toBe('sent');
		expect(rows).toStrictEqual([]);
		expect(enters(calls)).toBe(1);
	},
);

test('a forced send leaves none of the blank rows a draft began with', async () => {
	const {runner, rows} = claudeWithDraft(['', '', '', 'foo', 'bar']);
	expect(
		await sendToSpaceAgent('STA-1', '/compact', {
			runner,
			lockDir,
			sleep,
			force: true,
		}),
	).toBe('sent');
	expect(rows).toStrictEqual([]);
});

test('a paste that fails with text in the box is unconfirmed', async () => {
	const {runner} = makeRunner({
		sessions: ['agent-r-STA-1'],
		failOn: args => args[0] === 'paste-buffer',
		screen: ({pasted}) =>
			agentScreenFixture(pasted ? 'claude-357-draft-scrolled' : 'codex-sent'),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'unconfirmed',
	);
});

test('no clearing key goes to a dialog that replaces the box while a forced send clears it', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: ({cleared}) =>
			agentScreenFixture(
				cleared ? 'claude-357-model-picker' : 'claude-357-draft-scrolled',
			),
	});
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner,
			lockDir,
			sleep,
			force: true,
		}),
	).toBe('failed');
	expect(calls.filter(args => args.includes('C-u'))).toHaveLength(1);
	expect(calls.some(args => args[0] === 'paste-buffer')).toBe(false);
});

// The draft left by an unsubmitted send, sent again with --force.
test('a forced send of the same text as the draft is sent', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen(sent) {
			if (!sent.cleared || sent.pasted)
				return submitsOnEnter(1)({...sent, pasted: true});
			return agentScreenFixture('codex-sent');
		},
	});
	expect(
		await sendToSpaceAgent('STA-1', 'a draft I have not sent yet', {
			runner,
			lockDir,
			sleep,
			force: true,
		}),
	).toBe('sent');
	expect(enters(calls)).toBe(1);
});

// Clearing the box is what takes Claude out of shell mode; pasted into it, the
// prompt would run as a shell command.
test("a send clears Claude's empty shell-mode box, so the prompt is not run as a command", async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen(sent) {
			if (!sent.cleared) return agentScreenFixture('claude-shell-empty');
			return sent.pasted
				? submitsOnEnter(1)(sent)
				: agentScreenFixture('claude-placeholder');
		},
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(calls.some(args => args.includes('C-u'))).toBe(true);
});

test("a send leaves a command typed while it clears Claude's empty shell-mode box", async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: ({cleared}) =>
			agentScreenFixture(cleared ? 'claude-shell-draft' : 'claude-shell-empty'),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'draft',
	);
	expect(calls.filter(args => args.includes('C-u'))).toHaveLength(1);
});

test('a send presses Enter again when the first leaves the text in the box', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: submitsOnEnter(2),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(enters(calls)).toBe(2);
});

test('a send to agy in vim insert mode leaves insert mode before Enter, since Enter there adds a line', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen({pasted, enters, escapes}) {
			if (!pasted) return agentScreenFixture('agy-idle');
			if (escapes === 0) return agentScreenFixture('agy-draft');
			return enters === 0
				? agentScreenFixture('agy-draft-normal')
				: agentScreenFixture('agy-idle');
		},
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	const keys = calls.map(call => call.at(-1));
	expect(keys.indexOf('Escape')).toBeLessThan(keys.indexOf('Enter'));
	expect(enters(calls)).toBe(1);
});

test('a slash command sent to agy in vim insert mode dismisses the completion popup and leaves insert mode before Enter', async () => {
	const agySlashPopup = [
		'────────────────────',
		'\u001B[94m>\u001B[39m /sg:rebase-resolve-push',
		'────────────────────',
		'   No matches',
		'',
		'  ↑/↓ Navigate · enter Select · tab Complete',
		'-- INSERT -- esc to cancel    Gemini 4 Neon · medium',
	].join('\n');
	const agySlashInsert = [
		'────────────────────',
		'\u001B[94m>\u001B[39m /sg:rebase-resolve-push',
		'────────────────────',
		'-- INSERT --                  Gemini 4 Neon · medium',
	].join('\n');
	const agySlashNormal = [
		'────────────────────',
		'\u001B[94m>\u001B[39m /sg:rebase-resolve-push',
		'────────────────────',
		'                              Gemini 4 Neon · medium',
	].join('\n');

	// Track whether Enter arrived after both Escapes (normal mode); an Enter
	// sent while still in insert mode adds a newline and leaves the draft.
	let submitted = false;
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen({pasted, enters, escapes}) {
			if (!pasted) return agentScreenFixture('agy-idle');
			if (escapes === 0) return agySlashPopup;
			if (escapes === 1) return agySlashInsert;
			if (enters > 0) submitted = true;
			return submitted ? agentScreenFixture('agy-idle') : agySlashNormal;
		},
	});
	expect(
		await sendToSpaceAgent('STA-1', '/sg:rebase-resolve-push', {
			runner,
			lockDir,
			sleep,
		}),
	).toBe('sent');
	const keySequence = calls
		.filter(call => call.includes('send-keys'))
		.map(call => call.at(-1));
	expect(keySequence).toStrictEqual(['Escape', 'Escape', 'Enter']);
});

test('a slash command sent to agy outside vim insert mode dismisses the completion popup with one Escape before Enter', async () => {
	const agySlashPopupNormal = [
		'────────────────────',
		'\u001B[94m>\u001B[39m /clear',
		'────────────────────',
		'> /clear  Clear conversation and start a new one',
		'',
		'  ↑/↓ Navigate · enter Select · tab Complete',
		'esc to cancel                 Gemini 4 Neon · medium',
	].join('\n');
	const agySlashNormal = [
		'────────────────────',
		'\u001B[94m>\u001B[39m /clear',
		'────────────────────',
		'                              Gemini 4 Neon · medium',
	].join('\n');

	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen({pasted, enters, escapes}) {
			if (!pasted) return agentScreenFixture('agy-idle-factory');
			if (escapes === 0) return agySlashPopupNormal;
			return enters === 0
				? agySlashNormal
				: agentScreenFixture('agy-idle-factory');
		},
	});
	expect(
		await sendToSpaceAgent('STA-1', '/clear', {runner, lockDir, sleep}),
	).toBe('sent');
	const keySequence = calls
		.filter(call => call.includes('send-keys'))
		.map(call => call.at(-1));
	expect(keySequence).toStrictEqual(['Escape', 'Enter']);
});

// In a short pane a message is taller than the input box, so Claude scrolls it:
// its first line and the `❯` go, and the rule over the box counts the rows above.
// Read as no box at all, the message was pasted, got no Enter and was reported
// failed.
test('a message taller than the input box is submitted', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: ({pasted, enters}) =>
			agentScreenFixture(
				pasted && enters === 0
					? 'claude-358-message-scrolled-46'
					: 'claude-placeholder',
			),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(enters(calls)).toBe(1);
});

test('a message taller than the input box that no Enter submits is unsubmitted, and a retry types nothing', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: ({pasted}) =>
			agentScreenFixture(
				pasted ? 'claude-358-message-scrolled-46' : 'claude-placeholder',
			),
	});
	const send = async () =>
		sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep});
	expect(await send()).toBe('unsubmitted');
	expect(enters(calls)).toBe(2);
	const typed = calls.length;
	expect(await send()).toBe('draft');
	expect(calls).toHaveLength(typed);
});

test('a send whose text stays in the box after two Enters is unsubmitted', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: submitsOnEnter(Number.POSITIVE_INFINITY),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'unsubmitted',
	);
	expect(enters(calls)).toBe(2);
});

test('a send whose pasted text never shows in the box is unconfirmed, and gets no Enter', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: agentScreenFixture('codex-sent'),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'unconfirmed',
	);
	expect(enters(calls)).toBe(0);
});

test('a send presses nothing more when a dialog replaces the box before the paste shows', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: sent =>
			sent.pasted
				? agentScreenFixture('claude-permission-bash')
				: agentScreenFixture('claude-placeholder'),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'unconfirmed',
	);
	expect(enters(calls)).toBe(0);
});

test('a permission prompt that opens after the Enter means the text was sent, and gets no second Enter', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: submitsOnEnter(1, agentScreenFixture('claude-permission-bash')),
	});
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(enters(calls)).toBe(1);
});

test('an agent whose input box is not read gets the paste and one Enter, unwatched', async () => {
	let reads = 0;
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: '$ ',
	});
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			async runner(args, input) {
				if (args[0] === 'capture-pane') reads++;
				return runner(args, input);
			},
			lockDir,
			sleep,
		}),
	).toBe('sent');
	expect(enters(calls)).toBe(1);
	expect(reads).toBe(1);
});

// pappardelle-d3rp: Enter in Claude's /model picker saves a default model.
test("a send into a dialog Pappardelle doesn't recognise types nothing, even forced", async () => {
	const picker = agentScreenFixture('claude-357-model-picker');
	for (const [command, screen] of [
		['claude', picker],
		// macOS names the native install's process by its version.
		['2.1.357', picker],
		['claude', `› Message from @sous-chef: hi\n\n● Hello.\n\n${picker}`],
		['codex', agentScreenFixture('codex-179-status-after-turn')],
		// Enter in Codex's /rename makes the message the thread's name.
		['codex', agentScreenFixture('codex-179-rename')],
		// A permission prompt whose question a 24x12 pane cuts off.
		['claude', agentScreenFixture('claude-357-permission-cut-24x12')],
	] as const) {
		for (const force of [false, true]) {
			const {runner, calls} = makeAgentRunner(command, screen);
			expect(
				await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep, force}),
				command,
			).toBe('no-composer');
			expect(calls, command).toStrictEqual([]);
		}
	}
});

// pappardelle-r10m.4: the `❯` of a draft taller than its box is off the screen.
test('a send leaves a scrolled Claude draft alone', async () => {
	const {runner, calls} = makeAgentRunner(
		'claude',
		agentScreenFixture('claude-357-draft-scrolled'),
	);
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'draft',
	);
	expect(calls).toStrictEqual([]);
});

test('an agent that reports its app is known under any launcher', async () => {
	const {runner, calls} = makeAgentRunner('node', 'a dialog');
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner,
			lockDir,
			sleep,
			readSnapshot: async (key, pane) =>
				snapshotOf({repo: 'r', key, pane}, [
					{state: 'idle', id: '', app: 'codex'},
				]),
		}),
	).toBe('no-composer');
	expect(calls).toStrictEqual([]);
});

test('an agent whose input box Pappardelle cannot read still takes a send', async () => {
	const {runner, calls} = makeAgentRunner(
		'pi',
		agentScreenFixture('claude-357-model-picker'),
	);
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(enters(calls)).toBe(1);
});

/** Claude drawing nothing for its first reads, then `shown`. */
function startingClaude(shown: Exclude<Screen, string>) {
	let reads = 0;
	return makeAgentRunner('claude', sent => (reads++ < 3 ? '' : shown(sent)));
}

// Claude's SessionStart hook, which `space_open` waits for, runs before the
// box is drawn.
test('a send to an agent that is still drawing its input box waits for it', async () => {
	const {runner, calls} = startingClaude(submitsOnEnter(1));
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'sent',
	);
	expect(enters(calls)).toBe(1);
});

test('a prompt that opens while a send waits for the input box is not typed into', async () => {
	const {runner, calls} = startingClaude(() =>
		agentScreenFixture('claude-permission-bash'),
	);
	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep})).toBe(
		'prompt',
	);
	expect(calls).toStrictEqual([]);
});

test("Escape still reaches a dialog Pappardelle doesn't recognise", async () => {
	const {runner, calls} = makeAgentRunner(
		'claude',
		agentScreenFixture('claude-357-model-picker'),
	);
	expect(await sendKeysToSpaceAgent('STA-1', ['Escape'], {runner})).toBe(
		'sent',
	);
	expect(calls.at(-1)?.at(-1)).toBe('Escape');
});

test('sendToSpaceAgent stops before pasting or pressing Enter when load-buffer fails', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		failOn: args => args[0] === 'load-buffer',
	});

	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir})).toBe(
		'failed',
	);
	expect(calls.at(-1)?.[0]).toBe('load-buffer');
});

test('sendToSpaceAgent deletes the loaded buffer and never presses Enter when paste-buffer fails', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		failOn: args => args[0] === 'paste-buffer',
	});

	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir})).toBe(
		'failed',
	);
	expect(calls.slice(-2)).toStrictEqual([
		[
			'paste-buffer',
			'-p',
			'-d',
			'-r',
			'-b',
			`pappardelle-send-${process.pid}`,
			'-t',
			'=agent-r-STA-1:',
		],
		['delete-buffer', '-b', `pappardelle-send-${process.pid}`],
	]);
});

test('sendToSpaceAgent reports no-session and sends nothing when the space has no agent session', async () => {
	const {runner, calls} = makeRunner({
		sessions: ['companion-r-STA-1', 'agent-other-STA-1'],
	});

	expect(await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir})).toBe(
		'no-session',
	);
	expect(calls).toStrictEqual([]);
});

test('two sends to one session at once submit one whole prompt after the other', async () => {
	const calls: string[] = [];
	const runner: SendTmuxRunner = async (args, input) => {
		if (args[0] === 'list-sessions') {
			return {status: 0, stdout: 'agent-r-STA-1\n'};
		}

		await delay(5);
		calls.push(input ?? args.at(-1) ?? '');
		return {status: 0, stdout: ''};
	};

	await Promise.all([
		sendToSpaceAgent('STA-1', 'first', {runner, lockDir}),
		sendToSpaceAgent('STA-1', 'second', {runner, lockDir}),
	]);
	const prompts = calls.filter(call => call === 'first' || call === 'second');
	expect([...prompts].sort()).toStrictEqual(['first', 'second']);
	expect(calls.indexOf('Enter') < calls.indexOf(prompts[1]!)).toBe(true);
});

test('sendToSpaceAgent reports busy and sends nothing while another live sender holds the lock', async () => {
	const heldDir = mkdtempSync(path.join(tmpdir(), 'pappa-send-held-'));
	teardown(() => {
		rmSync(heldDir, {recursive: true, force: true});
	});
	mkdirSync(path.join(heldDir, 'r'));
	writeFileSync(path.join(heldDir, 'r', 'STA-1.lock'), `${process.pid}\n`);
	const calls: string[][] = [];
	const runner: SendTmuxRunner = async args => {
		calls.push([...args]);
		return {
			status: 0,
			stdout: args[0] === 'list-sessions' ? 'agent-r-STA-1\n' : '',
		};
	};
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner,
			lockDir: heldDir,
			lockTimeoutMs: 100,
		}),
	).toBe('busy');
	expect(calls).toStrictEqual([]);
});

test('resolveSpaceKey expands a bare number with the team prefix', () => {
	expect(resolveSpaceKey('696', 'sta', 'linear', [])).toBe('STA-696');
});

test('resolveSpaceKey uppercases a tracker key', () => {
	expect(resolveSpaceKey('sta-696', 'STA', 'linear', [])).toBe('STA-696');
});

test('resolveSpaceKey lowercases a beads key so it matches the space name', () => {
	expect(
		resolveSpaceKey('Sausage-Race-AGC.17', 'sausage-race', 'beads', [
			'sausage-race',
		]),
	).toBe('sausage-race-agc.17');
});

test('resolveSpaceKey reads @KEY, the way messages name a space, as the key', () => {
	expect(resolveSpaceKey('@sta-696', 'STA', 'linear', [])).toBe('STA-696');
	expect(resolveSpaceKey('@696', 'STA', 'linear', [])).toBe('STA-696');
	expect(resolveSpaceKey('@main', 'STA', 'linear', [])).toBe('main');
	expect(resolveSpaceKey('@sous-chef', 'STA', 'linear', [])).toBe('main');
});

test('resolveSpaceKey reads a Linear issue URL as its key', () => {
	expect(
		resolveSpaceKey(
			'https://linear.app/acme/issue/STA-696/slug',
			'STA',
			'linear',
			[],
		),
	).toBe('STA-696');
});

test('resolveSpaceKey keeps a key outside the tracker grammar as typed', () => {
	expect(resolveSpaceKey(' pappardelle-tqq ', 'STA', 'linear', [])).toBe(
		'pappardelle-tqq',
	);
});

/**
 * A composer with the readline keys Claude Code, Codex and agy share: C-e to
 * the line end, C-k to delete to the line end (joining the next line at its
 * end), C-u to delete to the line start, BSpace to delete back (joining the
 * line above at its start).
 */
function composer(lines: string[], row: number, col: number) {
	const text = lines.join('\n');
	let offset =
		lines.slice(0, row).reduce((sum, line) => sum + line.length + 1, 0) + col;
	let value = text;
	const lineStart = () => value.lastIndexOf('\n', offset - 1) + 1;
	const lineEnd = () => {
		const end = value.indexOf('\n', offset);
		return end === -1 ? value.length : end;
	};

	return {
		press(key: string) {
			switch (key) {
				case 'C-e': {
					offset = lineEnd();
					break;
				}

				case 'C-k': {
					const end = lineEnd() === offset ? offset + 1 : lineEnd();
					value = value.slice(0, offset) + value.slice(end);
					break;
				}

				case 'C-u': {
					const start = lineStart();
					value = value.slice(0, start) + value.slice(offset);
					offset = start;
					break;
				}

				case 'BSpace': {
					if (offset > 0) {
						value = value.slice(0, offset - 1) + value.slice(offset);
						offset--;
					}

					break;
				}

				default: {
					throw new Error(`The composer has no ${key} key`);
				}
			}
		},
		get value() {
			return value;
		},
	};
}

test('the keys sent before a prompt empty a multi-line draft wherever the cursor is', async () => {
	const {runner, calls} = makeRunner({sessions: ['agent-r-STA-1']});
	await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir});
	const clearKeys = calls
		.filter(args => args[0] === 'send-keys' && args.at(-1) !== 'Enter')
		.flatMap(args => args.slice(3));
	const draft = Array.from({length: 150}, (_, index) => `draft line ${index}`);
	for (const [row, col] of [
		[0, 0],
		[0, 4],
		[75, 3],
		[149, 13],
	] as const) {
		const box = composer(draft, row, col);
		for (const key of clearKeys) box.press(key);
		expect(box.value, `cursor at line ${row}, column ${col}`).toBe('');
	}
});

test('sendToSpaceAgent sends to the agent session stored for the space', async () => {
	await state.daos.spaceIdentities.record({
		repo: 'r',
		key: 'HAND-1',
		worktreePath: '/w/HAND-1',
		tmux: {
			socket: 'pappardelle_inner',
			agentSession: 'hand-named-agent',
			companionSession: 'hand-named-companion',
		},
	});
	const {runner, calls} = makeRunner({
		sessions: ['hand-named-agent', 'agent-r-HAND-1'],
	});
	expect(await sendToSpaceAgent('HAND-1', 'hi', {runner, lockDir})).toBe(
		'sent',
	);
	expect(calls.find(args => args[0] === 'paste-buffer')?.at(-1)).toBe(
		'=hand-named-agent:',
	);
	expect(calls.some(args => args.includes('=agent-r-HAND-1:'))).toBe(false);
});

test('sendToSpaceAgent leaves an agy draft alone unless forced, and never sends i in insert or factory mode', async () => {
	for (const name of ['agy-draft', 'agy-draft-normal', 'agy-draft-factory']) {
		const {runner, calls} = makeRunner({
			sessions: ['agent-r-STA-1'],
			screen: agentScreenFixture(name),
		});
		expect(
			await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep}),
		).toBe('draft');
		expect(calls).toStrictEqual([]);
	}

	const sentAgy = (enters: number) =>
		enters >= 1
			? agentScreenFixture('agy-idle')
			: agentScreenFixture('agy-draft');
	for (const name of ['agy-draft', 'agy-draft-factory']) {
		const {runner, calls} = makeRunner({
			sessions: ['agent-r-STA-1'],
			screen(sent) {
				if (sent.pasted) return sentAgy(sent.enters);
				return sent.cleared
					? agentScreenFixture('agy-idle')
					: agentScreenFixture(name);
			},
		});
		expect(
			await sendToSpaceAgent('STA-1', 'hi', {
				runner,
				lockDir,
				force: true,
				sleep,
			}),
		).toBe('sent');
		expect(
			calls.some(args => args[0] === 'send-keys' && args.at(-1) === 'i'),
		).toBe(false);
	}
});

test('forced send over an agy vim normal-mode draft enters insert mode once the first clear leaves it, then clears and submits', async () => {
	let enteredInsert = false;
	const {runner, calls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen(sent) {
			if (sent.pasted) {
				return sent.enters >= 1
					? agentScreenFixture('agy-idle')
					: agentScreenFixture('agy-draft');
			}

			if (enteredInsert) return agentScreenFixture('agy-idle');
			return agentScreenFixture('agy-draft-normal');
		},
	});
	const wrappedRunner: SendTmuxRunner = async (args, input) => {
		if (args[0] === 'send-keys' && args.at(-1) === 'i') {
			enteredInsert = true;
		}

		return runner(args, input);
	};

	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner: wrappedRunner,
			lockDir,
			force: true,
			sleep,
		}),
	).toBe('sent');
	expect(enteredInsert).toBe(true);
	const insertAt = calls.findIndex(
		args => args[0] === 'send-keys' && args.at(-1) === 'i',
	);
	expect(insertAt > 0).toBe(true);
	expect(calls.slice(insertAt + 1).some(args => args.includes('C-u'))).toBe(
		true,
	);
	// Clearing an agy composer must never send C-k (agy's subagent approve key).
	expect(calls.some(args => args.includes('C-k'))).toBe(false);
	expect(calls.at(-1)?.at(-1)).toBe('Enter');
});

test('sendKeysToSpaceAgent allows Escape on agy question and subagent manage views while refusing answer keys', async () => {
	for (const fixtureName of ['agy-question', 'agy-subagent-manage']) {
		const calls: string[][] = [];
		const runner = (args: readonly string[]) => {
			if (args[0] === 'list-sessions')
				return {status: 0, stdout: 'agent-r-STA-1\n'};
			if (args[0] === 'capture-pane')
				return {status: 0, stdout: agentScreenFixture(fixtureName)};
			calls.push([...args]);
			return {status: 0, stdout: ''};
		};

		expect(await sendKeysToSpaceAgent('STA-1', ['1'], {runner})).toBe('prompt');
		expect(await sendKeysToSpaceAgent('STA-1', ['Enter'], {runner})).toBe(
			'prompt',
		);
		expect(calls).toStrictEqual([]);
		expect(await sendKeysToSpaceAgent('STA-1', ['Escape'], {runner})).toBe(
			'sent',
		);
		expect(calls).toStrictEqual([
			['copy-mode', '-q', '-t', '=agent-r-STA-1:'],
			['send-keys', '-t', '=agent-r-STA-1:', 'Escape'],
		]);
	}
});

test('sendToSpaceAgent blocks on agy subagent manage view even with force', async () => {
	const {runner: sendRunner, calls: sendCalls} = makeRunner({
		sessions: ['agent-r-STA-1'],
		screen: agentScreenFixture('agy-subagent-manage'),
	});
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {runner: sendRunner, lockDir, sleep}),
	).toBe('prompt');
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner: sendRunner,
			lockDir,
			force: true,
			sleep,
		}),
	).toBe('prompt');
	expect(sendCalls).toStrictEqual([]);
});

test('sendToSpaceAgent blocks on agy trust dialog, /artifact review, /config, /model, permissions and OSC blocked prompts even with force', async () => {
	for (const name of [
		'agy-trust',
		'agy-plan-artifact-review',
		'agy-config',
		'agy-config-factory',
		'agy-model-picker',
		'agy-permission-shell',
		'agy-permission-edit',
		'agy-permission-read',
		'agy-permission-mcp',
		'agy-subagent-banner-1',
	] as const) {
		const {runner, calls} = makeRunner({
			sessions: ['agent-r-STA-1'],
			screen: agentScreenFixture(name),
		});
		expect(
			await sendToSpaceAgent('STA-1', 'hi', {runner, lockDir, sleep}),
			name,
		).toBe('prompt');
		expect(
			await sendToSpaceAgent('STA-1', 'hi', {
				runner,
				lockDir,
				force: true,
				sleep,
			}),
			name,
		).toBe('prompt');
		expect(calls, name).toStrictEqual([]);
	}

	const makeOscSendRunner = (screen: Screen) => makeAgentRunner('agy', screen);

	const blockedSnapshot = async (message: string, authoritative = true) =>
		agyBlockedSnapshot(message, {repo: 'r', authoritative});

	// Unparsed OSC-blocked prompt is refused even with force.
	const unparsed = makeOscSendRunner('unparsed custom agy prompt');
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner: unparsed.runner,
			lockDir,
			force: true,
			sleep,
			readSnapshot: async () => blockedSnapshot('Approve CustomTool'),
		}),
	).toBe('prompt');
	expect(unparsed.calls).toStrictEqual([]);

	// A non-authoritative snapshot does not falsely block a send.
	const stale = makeOscSendRunner(({pasted, enters}) => {
		if (!pasted) return agentScreenFixture('agy-idle');
		return enters >= 1
			? agentScreenFixture('agy-idle')
			: agentScreenFixture('agy-draft');
	});
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner: stale.runner,
			lockDir,
			sleep,
			readSnapshot: async () => blockedSnapshot('Approve CustomTool', false),
		}),
	).toBe('sent');

	// Non-modal `Approve plan` + artifactReview still allows send.
	const planBanner = makeOscSendRunner(({pasted, enters}) => {
		if (!pasted) return agentScreenFixture('agy-plan-approval');
		return enters >= 1
			? agentScreenFixture('agy-plan-approval')
			: agentScreenFixture('agy-draft');
	});
	expect(
		await sendToSpaceAgent('STA-1', 'refine step 2', {
			runner: planBanner.runner,
			lockDir,
			sleep,
			readSnapshot: async () => blockedSnapshot('Approve plan'),
		}),
	).toBe('sent');

	// Open agy composer with stale authoritative OSC blocked (e.g. right after
	// holdPrompt denies a modal prompt) still allows send.
	const afterDeny = makeOscSendRunner(({pasted, enters}) => {
		if (!pasted) return agentScreenFixture('agy-idle');
		return enters >= 1
			? agentScreenFixture('agy-idle')
			: agentScreenFixture('agy-draft');
	});
	expect(
		await sendToSpaceAgent('STA-1', 'Held for the chef (h1)', {
			runner: afterDeny.runner,
			lockDir,
			sleep,
			readSnapshot: async () => blockedSnapshot('Approve Bash'),
		}),
	).toBe('sent');

	// Unparsed inline approval banner above an open agy composer stays blocked.
	const inlineBanner = [
		' ┃ worker needs approval for CustomTool',
		' ┃ (unparsed body without bullet)',
		'────────────────────────────────────────',
		'\u001B[94m>\u001B[39m',
		'────────────────────────────────────────',
		'? for shortcuts    auto · Gemini 4 Hydrogen · medium',
	].join('\n');
	const unparsedInline = makeOscSendRunner(inlineBanner);
	expect(
		await sendToSpaceAgent('STA-1', 'hi', {
			runner: unparsedInline.runner,
			lockDir,
			sleep,
			readSnapshot: async () => blockedSnapshot('Approve CustomTool'),
		}),
	).toBe('prompt');
	expect(unparsedInline.calls).toStrictEqual([]);
});

test('pappardelle send under herdr reaches the core and runs no tmux', async () => {
	const root = tempDir('send-herdr-');
	const repo = path.join(root, 'project');
	const bin = path.join(root, 'bin');
	const tmuxRan = path.join(root, 'tmux-ran');
	mkdirSync(repo);
	mkdirSync(bin);
	execFileSync('git', ['init', '--quiet', repo]);
	writeFileSync(
		path.join(repo, '.pappardelle.yml'),
		'version: 1\nteam_prefix: STE\nissue_tracker:\n  provider: jira\n  base_url: https://example.invalid\nprofiles:\n  test:\n    display_name: Test\n    tracker_projects: [ste]\n',
	);
	writeFileSync(
		path.join(bin, 'tmux'),
		`#!/bin/sh\ntouch '${tmuxRan}'\nexit 1\n`,
		{
			mode: 0o755,
		},
	);
	const session = sessionNamesFor('STE-1', 'project').agent;
	const {sent, socket} = await terminalCore([
		{
			name: terminalName(session),
			cwd: repo,
			state: 'live',
			labels: terminalLabels(session, 'agent', 'project', 'STE-1'),
		},
	]);

	const child = spawn(
		process.execPath,
		[path.resolve(import.meta.dirname, 'cli.tsx'), 'send', 'STE-1', 'hello'],
		{
			cwd: repo,
			env: {
				...process.env,
				HOME: path.join(root, 'home'),
				PATH: `${bin}:${process.env['PATH']}`,
				PAPPARDELLE_BACKEND: 'herdr',
				HC_SOCKET: socket,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	);
	teardown(() => child.kill());
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	const [code] = (await once(child, 'close')) as [number];

	expect({code, stderr}).toEqual({code: 0, stderr: ''});
	expect(sent).toStrictEqual([{name: terminalName(session), text: 'hello'}]);
	expect(existsSync(tmuxRan)).toBe(false);
});

test('pappardelle send --keys refuses a name that is no key, before reaching any agent', async () => {
	const repo = tempDir('send-keys-name-');
	execFileSync('git', ['init', '--quiet', repo]);
	writeFileSync(
		path.join(repo, '.pappardelle.yml'),
		'version: 1\nteam_prefix: STE\nissue_tracker:\n  provider: jira\n  base_url: https://example.invalid\nprofiles:\n  test:\n    display_name: Test\n    tracker_projects: [ste]\n',
	);
	const child = spawn(
		process.execPath,
		[
			path.resolve(import.meta.dirname, 'cli.tsx'),
			'send',
			'STE-1',
			'--keys',
			'Esc',
		],
		{cwd: repo, stdio: ['ignore', 'pipe', 'pipe']},
	);
	teardown(() => child.kill());
	let stderr = '';
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	const [code] = (await once(child, 'close')) as [number];

	expect(code).toBe(2);
	expect(stderr).toMatch(/Unknown key "Esc"; valid keys: Enter, Escape/);
});
