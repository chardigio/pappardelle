// The one rule for typing into a space's agent, on every backend: prompts go
// in under a lock, never over a dialog that would take them as an answer, and
// never over a draft a person is writing. The runtime only types and reads.

import {
	char,
	ctrl,
	isNamed,
	isShiftTab,
	named,
	type AgentKey,
} from './agent-keys.ts';
import {
	draftIn,
	parseAgentScreen,
	type AgentScreen,
	type AgyComposerState,
} from './agent-screen.ts';
import type {
	AgentFacts,
	PressOutcome,
	SpaceRef,
	TerminalRuntime,
	Unavailable,
} from './backend-port.ts';
import {
	hasReadableComposer,
	isBackAtShell,
	isStaleClaudeBlock,
} from './agent-state.ts';
import {createLogger} from './logger.ts';
import {
	SendLockTimeout,
	withSendLock,
	type SendLockOptions,
} from './send-lock.ts';

const log = createLogger('agent-send');

/** What a submitted prompt came to, when the runtime could be reached. */
export type AgentSendResult =
	| 'sent'
	| 'draft'
	| 'prompt'
	| 'no-session'
	/** The agent ended and its pane is back at the shell, whatever its last frame shows. */
	| 'exited'
	| 'busy'
	/**
	 * The agent's input box isn't on screen, so what shows instead, such as
	 * Claude's `/model` picker, would take the keys.
	 */
	| 'no-composer'
	/** The text showed in the input box and was still there after two Enters. */
	| 'unsubmitted'
	/**
	 * The text was pasted but never seen in the input box, say because a dialog
	 * took its place, or a call after or during the paste failed. It may be in
	 * the box, so sending it again could deliver it twice.
	 */
	| 'unconfirmed'
	/** Nothing shows that the text went in. */
	| 'failed';

/** What a send came to: nothing was typed when the runtime was unavailable. */
export type SendResult = AgentSendResult | Unavailable;

/** A send's result as one word, for logs and a deferred job's reason. */
export type SendResultName = AgentSendResult | 'unavailable';

export function resultName(result: SendResult): SendResultName {
	return typeof result === 'string' ? result : result.kind;
}

/** Whether the text is in the agent or may be, so it must not be sent again. */
export function mayHaveGoneIn(
	result: SendResultName,
): result is 'sent' | 'unsubmitted' | 'unconfirmed' {
	return (
		result === 'sent' || result === 'unsubmitted' || result === 'unconfirmed'
	);
}

/** What a key press came to. `unsupported`: nothing was typed. */
export type KeyPressResult =
	| {kind: 'sent'}
	| {kind: 'prompt'}
	| {kind: 'no-session'}
	| {kind: 'exited'}
	| {kind: 'unsupported'; key: AgentKey}
	| {kind: 'failed'}
	| Unavailable;

// Claude Code, Codex and agy have no key that empties the whole composer, and
// C-u alone clears only from the cursor to the start of its line, so a draft
// left behind (say after an agent rejected a command) was submitted with the
// prompt. Each round empties one line wherever the cursor is: C-e and C-k pull
// the next line up, C-u clears it, and BSpace joins it to the line above. A
// round on an empty composer does nothing.
//
// The rounds go out in small presses. Claude Code reads a large chunk of input
// as a paste: C-k then becomes a newline before the prompt, and the prompt does
// not submit (STA-3087). 8 rounds in one write submitted and 16 failed, so 4
// rounds per press keeps a margin. Presses also can't pile up: Claude 2.1.357
// takes every key while at most 6 presses (96 bytes) wait for it, and from 7 on
// drops some, which left long drafts half cleared (pappardelle-r10m.5). So a
// box that can be read gets its next press once the last one shows in it, or
// after 0.25 s, and only one that can't gets a fixed number of rounds.
export const CLEAR_COMPOSER_ROUNDS = 200;
export const CLEAR_COMPOSER_ROUNDS_PER_CALL = 4;
const clearChunk = (keys: readonly AgentKey[]) =>
	Array.from({length: CLEAR_COMPOSER_ROUNDS_PER_CALL}, () => keys).flat();
const CLEAR_COMPOSER_CHUNK = clearChunk([
	ctrl('e'),
	ctrl('k'),
	ctrl('u'),
	named('BSpace'),
]);
// Agy binds ctrl+k to approve inline subagent banners, so clearing an agy
// composer must never send C-k.
const CLEAR_AGY_COMPOSER_CHUNK = clearChunk([
	ctrl('e'),
	ctrl('u'),
	named('BSpace'),
]);
const CLEAR_COMPOSER_CALLS =
	CLEAR_COMPOSER_ROUNDS / CLEAR_COMPOSER_ROUNDS_PER_CALL;

// A send reads the agent's screen every 50 ms. Clearing a draft takes Claude
// about 0.1 s for 4 lines, and a Codex session that has taken no prompt yet
// works through the clear keys at about 100 a second (pappardelle-hrdr), so a
// box has up to 12 s to read empty. A press that changed nothing in 0.25 s is
// repeated: rows that all read the same hide that some of them went. An agy box
// that stays the same for 2 s is in vim normal mode, which ignores the clear
// keys. A paste into an empty box showed within 100 ms; 3 s is margin. Then up
// to 2 s after each Enter for the text to leave. Even with the calls between
// reads, a send's hold on the send lock stays under the tmux runtime's lease.
const SCREEN_POLL_MS = 50;
const CLEARED_POLLS = 240;
const CLEAR_AGAIN_POLLS = 5;
// A multiple of the above, so the `i` goes in with a press.
const AGY_NORMAL_MODE_POLLS = 8 * CLEAR_AGAIN_POLLS;
const PASTE_SHOWN_POLLS = 60;
const PASTE_LEFT_POLLS = 10;
const ENTER_TAKEN_POLLS = 40;
// Claude's SessionStart hook, which a caller may have waited for, runs some
// 60 ms before its box is drawn; 2 s is margin for a loaded machine.
const COMPOSER_DRAWN_POLLS = 40;
// The bead's report was that the key after a lost Enter submitted the text.
const ENTER_ATTEMPTS = 2;

// Pause between an injected Escape and the key after it so agy's terminal
// parser finishes decoding bare Escape before reading the next sequence.
const AGY_KEY_SETTLE_MS = 80;

/** The agent of one space, and how a send waits between reads of it. */
type Agent = {
	runtime: TerminalRuntime;
	space: SpaceRef;
	sleep: (ms: number) => Promise<void>;
	now: () => Date;
};

type Look =
	| {kind: 'screen'; screen: AgentScreen}
	| {kind: 'no-session'}
	| Unavailable;

/** The agent's screen as it shows now, with no history above it. */
async function look({runtime, space, now}: Agent): Promise<Look> {
	const captured = await runtime.capture(space, 0);
	switch (captured.kind) {
		case 'screen': {
			return {
				kind: 'screen',
				screen: parseAgentScreen(captured.text, now(), {
					styled: captured.styled,
				}),
			};
		}

		case 'no-session':
		case 'unavailable': {
			return captured;
		}
	}
}

async function readScreen(agent: Agent): Promise<AgentScreen | null> {
	const seen = await look(agent);
	return seen.kind === 'screen' ? seen.screen : null;
}

/**
 * Read the agent's screen until `done` holds for it, at most `polls` times.
 * Counting reads rather than reading the clock keeps a test's instant sleep
 * from spinning.
 */
async function waitForScreen(
	agent: Agent,
	polls: number,
	done: (screen: AgentScreen) => boolean,
): Promise<AgentScreen | undefined> {
	for (let poll = 0; poll < polls; poll++) {
		if (poll > 0) await agent.sleep(SCREEN_POLL_MS);
		const screen = await readScreen(agent);
		if (screen && done(screen)) return screen;
	}

	return undefined;
}

async function pressed(
	{runtime, space}: Agent,
	keys: readonly AgentKey[],
): Promise<boolean> {
	const outcome = await runtime.press(space, keys);
	return outcome.kind === 'sent';
}

const clearKeys = ({agyComposer}: AgentScreen) =>
	agyComposer ? CLEAR_AGY_COMPOSER_CHUNK : CLEAR_COMPOSER_CHUNK;

/** `draft`: text a person typed showed up, which only a forced send clears. */
type ClearResult = 'cleared' | 'draft' | 'failed';

/** Clear an input box that can't be read, with a fixed number of presses. */
async function clearUnreadComposer(
	agent: Agent,
	before: AgentScreen,
): Promise<ClearResult> {
	for (let call = 0; call < CLEAR_COMPOSER_CALLS; call++) {
		if (!(await pressed(agent, clearKeys(before)))) return 'failed';
	}

	return 'cleared';
}

const emptied = (screen: AgentScreen) =>
	screen.composer === '' && !screen.shellMode;

/**
 * Clear an input box that can be read until it reads empty. In Claude and
 * OpenCode, that also leaves shell mode. A press waits for the last one to show
 * in the box, so they don't pile up in the agent, and none goes to a dialog that
 * takes the box's place.
 */
async function clearComposer(
	agent: Agent,
	before: AgentScreen,
	force: boolean,
): Promise<ClearResult> {
	const reading = ({shellMode, composer}: AgentScreen) =>
		`${shellMode ? '!' : ' '}${String(composer)}`;
	let previous = reading(before);
	let pressedAt: string | undefined;
	let unchanged = 0;
	for (let poll = 0; poll < CLEARED_POLLS; poll++) {
		if (poll > 0) await agent.sleep(SCREEN_POLL_MS);
		const screen = await readScreen(agent);
		if (typeof screen?.composer !== 'string' || showsPrompt(screen)) continue;
		if (emptied(screen)) {
			// Blank rows read as empty; one more press takes up to 4 of them.
			return !force || (await pressed(agent, clearKeys(before)))
				? 'cleared'
				: 'failed';
		}

		if (!force && draftIn(screen) !== null) return 'draft';
		const now = reading(screen);
		unchanged = now === previous ? unchanged + 1 : 0;
		previous = now;
		if (unchanged === 0) continue;
		if (now === pressedAt && unchanged % CLEAR_AGAIN_POLLS !== 0) continue;
		// Vim normal mode shows no label, so only a draft that survived the clear
		// keys gets the `i` that enters insert mode.
		if (
			before.agyComposer &&
			unchanged === AGY_NORMAL_MODE_POLLS &&
			!(await pressed(agent, [char('i')]))
		)
			return 'failed';
		if (!(await pressed(agent, clearKeys(before)))) return 'failed';
		pressedAt = now;
	}

	return 'failed';
}

/**
 * Paste `text` and press Enter. When the agent's input box can be read, a box
 * that needed clearing must read empty, out of shell mode, before the paste;
 * the pasted text must show there, the same over two reads, before Enter is
 * pressed; and it must leave after. If it stays, Enter is pressed once more.
 *
 * Enter is pressed again only when the read just before it shows the pasted
 * text still in the box, so a dialog the submit opened has had to appear
 * within one round trip to take that Enter.
 */
async function pasteAndSubmit(
	agent: Agent,
	paste: (text: string) => Promise<boolean>,
	{text, before, force}: {text: string; before: AgentScreen; force: boolean},
): Promise<'sent' | 'draft' | 'unsubmitted' | 'unconfirmed' | 'failed'> {
	const watched = typeof before.composer === 'string';
	if (before.composer !== '' || before.shellMode) {
		const cleared = await (watched
			? clearComposer(agent, before, force)
			: clearUnreadComposer(agent, before));
		if (cleared !== 'cleared') return cleared;
	}

	if (!(await paste(text))) {
		// Rex pastes a long text in pieces, and a call can time out after it typed.
		// The box was empty, so what it holds now is the text.
		const left =
			watched &&
			(await waitForScreen(agent, PASTE_LEFT_POLLS, ({composer}) =>
				Boolean(composer),
			));
		return left ? 'unconfirmed' : 'failed';
	}

	// The text went in, so from here on no outcome may read as if it hadn't.
	const enter = async () => pressed(agent, [named('Enter')]);
	if (!watched) return (await enter()) ? 'sent' : 'unconfirmed';
	// A long paste can be drawn over several reads.
	let previous: AgentScreen['composer'] = null;
	const shown = await waitForScreen(agent, PASTE_SHOWN_POLLS, ({composer}) => {
		const settled = Boolean(composer) && composer === previous;
		previous = composer;
		return settled;
	});
	// Unseen, the text may not be in the box at all, and Enter could land on
	// whatever took its place.
	if (!shown) return 'unconfirmed';
	let current: AgentScreen | null = shown;
	for (let attempt = 0; attempt < ENTER_ATTEMPTS; attempt++) {
		// A slash command opens agy's completion popup, which consumes Escape
		// before vim insert mode sees it (and Enter would select from the popup).
		if (current?.agyComposer?.completionMenu) {
			if (!(await pressed(agent, [named('Escape')]))) return 'unconfirmed';
			current =
				(await waitForScreen(
					agent,
					ENTER_TAKEN_POLLS,
					screen => !screen.agyComposer?.completionMenu,
				)) ?? (await readScreen(agent));
			if (current?.agyComposer?.vimInsert) {
				await agent.sleep(AGY_KEY_SETTLE_MS);
			}
		}

		// In agy's vim insert mode Enter adds a line; it submits from normal mode.
		if (current?.agyComposer?.vimInsert) {
			if (!(await pressed(agent, [named('Escape')]))) return 'unconfirmed';
			await waitForScreen(
				agent,
				ENTER_TAKEN_POLLS,
				screen => !screen.agyComposer?.vimInsert,
			);
		}

		if (!(await enter())) return 'unconfirmed';
		const taken = await waitForScreen(
			agent,
			ENTER_TAKEN_POLLS,
			({composer}) => composer !== shown.composer,
		);
		if (taken) return 'sent';
		current = await readScreen(agent);
	}

	return 'unsubmitted';
}

const showsPrompt = (screen: AgentScreen) =>
	Boolean(
		screen.permission ||
		screen.question ||
		screen.codexDialog ||
		screen.agyDialog,
	);

/**
 * Why the agent's screen stops a send. A permission prompt or question takes
 * the keys as an answer, which must go through `pappardelle answer` and its
 * policy. Text typed into the agent's input box would be cleared by the send;
 * only a styled screen can tell that text from the box's placeholder.
 */
function sendBlocker(
	screen: AgentScreen,
	force: boolean,
): 'draft' | 'prompt' | null {
	if (showsPrompt(screen)) return 'prompt';
	return draftIn(screen) !== null && !force ? 'draft' : null;
}

/**
 * For prompts the screen parser didn't recognise: when the agent reports
 * itself `blocked` (permission, question, auth), refuse sends and non-Escape
 * keys so an unparsed prompt is never answered by accident. Agy's non-modal
 * `Approve plan` artifact banner stays open to sends.
 *
 * An agent that has exited to the shell may have left its last frame, input
 * box and all, on screen; what would be typed there goes to the shell.
 *
 * `clear` hands on the facts it read, null when the agent's session is gone.
 */
async function reportsBlocked(
	{runtime, space}: Agent,
	screen: AgentScreen,
): Promise<
	| {kind: 'blocked'}
	| {kind: 'exited'}
	| {kind: 'clear'; facts: AgentFacts | null}
	| Unavailable
> {
	const lookup = await runtime.agentFacts(space);
	if (lookup.kind === 'unavailable') return lookup;
	if (lookup.kind !== 'agent') return {kind: 'clear', facts: null};
	const {facts} = lookup;
	const {reported, currentCommand} = facts;
	if (isBackAtShell(reported?.atShell, currentCommand)) return {kind: 'exited'};
	if (
		!reported?.authoritative ||
		reported.info.status !== 'blocked' ||
		isStaleClaudeBlock(reported.info, screen)
	)
		return {kind: 'clear', facts};
	// Agy modal prompts hide the `>` composer; an open composer without an inline
	// approval banner means `blocked` is either the non-modal artifact strip or
	// has not cleared yet after a deny.
	return screen.agyComposer && !screen.agyComposer.inlineApproval
		? {kind: 'clear', facts}
		: {kind: 'blocked'};
}

type SendRefusal = Exclude<SendResult, 'sent'>;

/** The screen a send may type into, or why it may not. */
async function checkSend(
	agent: Agent,
	force: boolean,
): Promise<
	{kind: 'open'; screen: AgentScreen} | {kind: 'refused'; result: SendRefusal}
> {
	const refused = (result: SendRefusal) => ({kind: 'refused', result}) as const;
	const seen = await look(agent);
	if (seen.kind === 'no-session') return refused('no-session');
	// Unread, the screen may hold a prompt the keys would answer.
	if (seen.kind === 'unavailable') return refused(seen);
	const {screen} = seen;
	const blocker = sendBlocker(screen, force);
	if (blocker === 'prompt') return refused('prompt');
	const blocked = await reportsBlocked(agent, screen);
	if (blocked.kind === 'exited') return refused('exited');
	if (blocked.kind === 'blocked') return refused('prompt');
	if (blocked.kind === 'unavailable') return refused(blocked);
	if (blocker) return refused(blocker);
	return screen.composer === null &&
		blocked.facts &&
		hasReadableComposer(blocked.facts)
		? refused('no-composer')
		: {kind: 'open', screen};
}

export type PromptOptions = {
	/** Send over a draft in the input box. Never over a prompt or another dialog. */
	force?: boolean;
	lock?: Omit<SendLockOptions, 'leaseMs'>;
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
};

/**
 * Submit `text` as a prompt to a space's agent. Backs `pappardelle send`,
 * which the sous-chef skill relays through, the rail's send keys and timers.
 */
export async function submitPrompt(
	runtime: TerminalRuntime,
	space: SpaceRef,
	text: string,
	options: PromptOptions = {},
): Promise<SendResult> {
	const agent: Agent = {
		runtime,
		space,
		sleep: options.sleep ?? Bun.sleep,
		now: options.now ?? (() => new Date()),
	};
	try {
		return await withSendLock(
			space,
			async () => {
				// Checked under the lock, so no other send changes the screen
				// between the check and the paste.
				const force = options.force ?? false;
				let check = await checkSend(agent, force);
				if (check.kind === 'refused' && check.result === 'no-composer') {
					await waitForScreen(
						agent,
						COMPOSER_DRAWN_POLLS,
						screen => screen.composer !== null || showsPrompt(screen),
					);
					check = await checkSend(agent, force);
				}

				return check.kind === 'open'
					? submit(agent, text, check.screen, force)
					: check.result;
			},
			{...options.lock, leaseMs: runtime.sendLeaseMs},
		);
	} catch (error) {
		if (error instanceof SendLockTimeout) return 'busy';
		log.error(`Send to ${space.key} failed`, error as Error);
		return 'failed';
	}
}

async function submit(
	agent: Agent,
	text: string,
	screen: AgentScreen,
	force: boolean,
): Promise<AgentSendResult> {
	const {runtime, space} = agent;
	const entry = runtime.textEntry;
	if (entry.mode === 'paste') {
		return pasteAndSubmit(
			agent,
			async pasted => {
				const outcome = await entry.paste(space, pasted);
				return outcome.kind === 'pasted';
			},
			{text, before: screen, force},
		);
	}

	const submitted = await runtime.submitText(space, text);
	switch (submitted.kind) {
		case 'sent':
		case 'prompt':
		case 'no-session': {
			return submitted.kind;
		}

		case 'failed':
		case 'unavailable': {
			log.warn(`Send to ${space.key} failed: ${submitted.reason}`);
			return 'failed';
		}
	}
}

/**
 * Adapt supervisor key presses for agy's vim insert mode and announcement
 * banner. In vim insert mode a single Escape only leaves insert mode while a
 * turn keeps running, and Shift-Tab is ignored until insert mode and the
 * `esc to dismiss` banner are cleared (only while idle, so Shift-Tab never
 * cancels a running turn).
 */
function adaptAgySupervisorKeys(
	keys: readonly AgentKey[],
	agy: AgyComposerState,
): {keys: AgentKey[]; settleAfterEscape: boolean} {
	const escape = named('Escape');
	if (
		keys.length === 1 &&
		isNamed(keys[0]!, 'Escape') &&
		agy.vimInsert &&
		agy.working
	) {
		return {keys: [escape, escape], settleAfterEscape: true};
	}

	const normalized = keys.map(key => (isShiftTab(key) ? named('BTab') : key));
	const firstShiftTab = normalized.findIndex(key => isNamed(key, 'BTab'));
	if (firstShiftTab === -1) return {keys: normalized, settleAfterEscape: false};

	let leadingEscapes = 0;
	for (let index = firstShiftTab - 1; index >= 0; index--) {
		if (isNamed(normalized[index]!, 'Escape')) leadingEscapes++;
		else break;
	}

	const neededEscapes = agy.working
		? 0
		: (agy.vimInsert ? 1 : 0) + (agy.announcementBanner ? 1 : 0);
	const extraEscapes = Math.max(0, neededEscapes - leadingEscapes);
	return {
		keys: [
			...normalized.slice(0, firstShiftTab),
			...Array.from({length: extraEscapes}, () => escape),
			...normalized.slice(firstShiftTab),
		],
		settleAfterEscape: extraEscapes > 0 || leadingEscapes > 0,
	};
}

const pressResult = (
	outcome: PressOutcome,
	space: SpaceRef,
): KeyPressResult => {
	switch (outcome.kind) {
		case 'sent':
		case 'no-session':
		case 'unsupported':
		case 'unavailable': {
			return outcome;
		}

		case 'failed': {
			log.warn(`Pressing keys in ${space.key} failed: ${outcome.reason}`);
			return {kind: 'failed'};
		}
	}
};

/**
 * Press `keys` in a space's agent, in order, each as its own write. Nothing
 * is cleared or submitted around them, so a keybinding reaches the agent
 * exactly as if the user pressed it.
 */
export async function pressAgentKeys(
	runtime: TerminalRuntime,
	space: SpaceRef,
	keys: readonly AgentKey[],
	options: {
		/** Set by `pappardelle answer`, which has already checked the prompt. */
		answering?: boolean;
		sleep?: (ms: number) => Promise<void>;
		now?: () => Date;
	} = {},
): Promise<KeyPressResult> {
	const unsupported = keys.find(key => !runtime.canPress(key));
	if (unsupported) return {kind: 'unsupported', key: unsupported};
	const agent: Agent = {
		runtime,
		space,
		sleep: options.sleep ?? Bun.sleep,
		now: options.now ?? (() => new Date()),
	};
	let typed: readonly AgentKey[] = keys;
	let settleAfterEscape = true;
	// A key such as 1 or Enter answers a prompt, which only `answer` may do
	// under its policy. Escape declines a Claude prompt, so it stays open to
	// anyone, but on a folder-trust dialog it can quit the agent.
	if (!options.answering) {
		const seen = await look(agent);
		if (seen.kind !== 'screen') return seen;
		const {screen} = seen;
		if (screen.codexDialog || screen.agyDialog === 'trust') {
			return {kind: 'prompt'};
		}

		const answers = keys.some(key => !isNamed(key, 'Escape'));
		if (answers) {
			if (showsPrompt(screen)) return {kind: 'prompt'};
			const blocked = await reportsBlocked(agent, screen);
			if (blocked.kind === 'exited') return {kind: 'exited'};
			if (blocked.kind === 'blocked') return {kind: 'prompt'};
			if (blocked.kind === 'unavailable') return blocked;
		}
		const adapted = screen.agyComposer
			? adaptAgySupervisorKeys(keys, screen.agyComposer)
			: {keys: [...keys], settleAfterEscape: false};
		typed = adapted.keys;
		settleAfterEscape = adapted.settleAfterEscape;
	}

	for (const [index, key] of typed.entries()) {
		if (settleAfterEscape && index > 0 && isNamed(typed[index - 1]!, 'Escape'))
			await agent.sleep(AGY_KEY_SETTLE_MS);
		const outcome = pressResult(await runtime.press(space, [key]), space);
		if (outcome.kind !== 'sent') return outcome;
	}

	return {kind: 'sent'};
}

/**
 * Type `text` into the agent with no Enter after it, for `answer --text` on a
 * question's free-text row. A runtime that can only submit cannot do this.
 */
export async function typeAnswerText(
	runtime: TerminalRuntime,
	space: SpaceRef,
	text: string,
): Promise<'sent' | 'no-session' | 'failed' | 'unsupported'> {
	const entry = runtime.textEntry;
	if (entry.mode === 'submit-only') return 'unsupported';
	const pasted = await entry.paste(space, text);
	switch (pasted.kind) {
		case 'pasted': {
			return 'sent';
		}

		case 'no-session': {
			return 'no-session';
		}

		case 'failed':
		case 'unavailable': {
			log.warn(`Typing into ${space.key} failed: ${pasted.reason}`);
			return 'failed';
		}
	}
}
